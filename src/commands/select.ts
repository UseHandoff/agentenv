import fs from 'node:fs/promises';
import path from 'node:path';

import { own, profileNames, realRoot, type Config } from '../config.js';
import { AgentenvError, EXIT } from '../errors.js';
import { sameFolderKeys } from '../folders.js';
import { lstatOrUndefined, readTextOrUndefined, realpathOrSelf, writeFileAtomic } from '../fsutil.js';
import { ancestors, assertLabel, assertShellSafePath, homeFrom, isInside, SYSTEM, toolFolderReason } from '../paths.js';
import { PIN_FILE, readPin } from '../pin.js';
import { describeSource, isHandSet, resolveProfile } from '../resolve.js';
import { sanitize } from '../text.js';
import { TOOL_IDS, TOOLS } from '../tools.js';
import { commit, load, parse, printWarnings, shq, staleNote, usage, type Ctx } from './context.js';
import { assertKnown } from './profiles.js';

/** The spellings of a folder to record: the real path, plus $PWD's when it differs. */
async function spellings(ctx: Ctx, dir: string): Promise<string[]> {
  const abs = path.resolve(ctx.physicalCwd, dir);
  const real = await realpathOrSelf(abs);
  const out = new Set([real, abs]);
  if (path.resolve(ctx.physicalCwd, dir) === ctx.physicalCwd) out.add(ctx.cwd);
  for (const s of out) assertShellSafePath(s, 'the folder');
  return [...out];
}

/** Removes every key of `map` that names the same folder as `dirs` (other spellings included). */
async function dropSameFolder(map: Record<string, string>, dirs: readonly string[]): Promise<boolean> {
  const keys = await sameFolderKeys(map, dirs);
  for (const k of keys) delete map[k];
  return keys.length > 0;
}

/** Why `local` must not write a pin file in `dir`, if it must not. */
async function protectedFolder(ctx: Ctx, config: Config, dir: string): Promise<string | undefined> {
  const real = await realpathOrSelf(dir);
  const home = homeFrom(ctx.env);
  const reason = toolFolderReason(dir, home) ?? toolFolderReason(real, await realpathOrSelf(home));
  if (reason) return reason;
  if (isInside(dir, ctx.root) || isInside(real, await realRoot(ctx.root))) return "it is inside agentenv's own folder";
  for (const [name, p] of Object.entries(config.profiles)) {
    for (const id of TOOL_IDS) {
      const tc = p.tools[id];
      if (tc && (isInside(dir, tc.dir) || isInside(real, await realpathOrSelf(tc.dir))))
        return `it is inside profile "${name}"'s ${TOOLS[id].bin} folder`;
    }
  }
  return undefined;
}

export async function cmdGlobal(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse(ctx, args, { unset: { type: 'boolean' } }, 1);
  const { config } = await load(ctx);
  const name = values.unset ? SYSTEM : positionals[0];
  if (name === undefined) {
    ctx.out(config.global ?? SYSTEM);
    return 0;
  }
  assertKnown(profileNames(config), name);
  if (name === SYSTEM) delete config.global;
  else config.global = name;
  await commit(ctx, config);
  ctx.out(name === SYSTEM ? 'Global default: system (your normal setup).' : `Global default: ${name}.`);
  return 0;
}

async function gitHint(ctx: Ctx, dir: string, name: string): Promise<void> {
  for (const d of ancestors(dir)) {
    const git = await lstatOrUndefined(path.join(d, '.git'));
    if (!git) continue;
    const exclude = git.isDirectory() ? path.join(d, '.git', 'info', 'exclude') : '.git/info/exclude of this repo';
    ctx.out(`To keep it out of git without touching .gitignore, add ".agentenv" to ${exclude}`);
    ctx.out(
      `Trust is tied to this folder's path: a git worktree, a copy or a fresh clone elsewhere is not trusted and uses the default instead. For a tree of repos, use a folder rule on the parent: cd ${shq(path.dirname(d))} && agentenv local --no-file ${name}`,
    );
    return;
  }
}

export async function cmdLocal(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse(ctx, args, { 'no-file': { type: 'boolean' }, unset: { type: 'boolean' } }, 1);
  const { config } = await load(ctx);
  const here = await spellings(ctx, '.');
  const file = path.join(ctx.physicalCwd, PIN_FILE);

  if (values.unset) {
    const pin = await readPin(ctx.physicalCwd);
    const trustedHere = await sameFolderKeys(config.trusted, here);
    let removedFile = false;
    if (!values['no-file'] && pin.kind === 'ok' && trustedHere.some((d) => own(config.trusted, d) === pin.name)) {
      await fs.rm(file);
      removedFile = true;
    }
    let changed = removedFile;
    if (await dropSameFolder(config.rules, here)) changed = true;
    if (!values['no-file'] && (await dropSameFolder(config.trusted, here))) changed = true;
    if (!changed) {
      ctx.out('No local setting here.');
      return 0;
    }
    await commit(ctx, config);
    ctx.out(removedFile ? `Removed ${file} and its trust entry.` : 'Removed the local setting for this folder.');
    if (!removedFile && pin.kind === 'ok' && !values['no-file'])
      ctx.out(`${file} was left in place (it wasn't one you trusted).`);
    return 0;
  }

  const name = positionals[0];
  if (name === undefined) {
    const rule = (await sameFolderKeys(config.rules, here))[0];
    if (rule !== undefined) {
      ctx.out(`${own(config.rules, rule)} (folder rule for ${rule})`);
      return 0;
    }
    const res = await resolveProfile(ctx.cwd, { env: { ...ctx.env, AGENTENV_PROFILE: '' }, root: ctx.root, config });
    printWarnings(
      ctx,
      res.warnings.filter((w) => w.code !== 'label-mismatch'),
    );
    if (res.source.kind === 'pin' || res.source.kind === 'rule') {
      ctx.out(`${res.profile} (${describeSource(res.source)})`);
      return 0;
    }
    ctx.err('agentenv: no local profile set here or in a parent folder');
    return 1;
  }

  assertKnown(profileNames(config), name);
  if (values['no-file']) {
    await dropSameFolder(config.rules, here);
    for (const d of here) config.rules[d] = name;
    await commit(ctx, config);
    ctx.out(`Folder rule: ${ctx.cwd} and below use "${name}" (no file written).`);
    return 0;
  }
  const reason = await protectedFolder(ctx, config, ctx.physicalCwd);
  if (reason) {
    throw new AgentenvError('protected-folder', `not writing ${file}: ${reason}`, {
      exitCode: EXIT.usage,
      hint: `agentenv never writes there; to pin it anyway, use: agentenv local --no-file ${name}`,
    });
  }
  const st = await lstatOrUndefined(file);
  if (st?.isDirectory()) {
    const isRoot = (await realpathOrSelf(file)) === (await realpathOrSelf(ctx.root));
    throw new AgentenvError(
      'pin-is-dir',
      isRoot
        ? `${file} is agentenv's own folder, so this folder can't hold a pin file`
        : `${file} is a folder (another tool uses those)`,
      {
        exitCode: EXIT.usage,
        hint: `use: agentenv local --no-file ${name}${isRoot ? `, or: agentenv global ${name}` : ''}`,
      },
    );
  }
  if (st && !st.isFile()) {
    throw new AgentenvError('pin-not-file', `${file} exists and is not a regular file; not touching it`, {
      exitCode: EXIT.usage,
    });
  }
  await writeFileAtomic(file, `${name}\n`, 0o644);
  await dropSameFolder(config.trusted, here);
  for (const d of here) config.trusted[d] = name;
  await commit(ctx, config);
  ctx.out(`Wrote ${file} ("${name}") and trusted it.`);
  await gitHint(ctx, ctx.physicalCwd, name);
  return 0;
}

export async function cmdTrust(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse(ctx, args, { unset: { type: 'boolean' } }, 1);
  const dir = path.resolve(ctx.physicalCwd, positionals[0] ?? '.');
  const { config } = await load(ctx);
  const names = await spellings(ctx, dir);
  if (values.unset) {
    const had = await dropSameFolder(config.trusted, names);
    if (had) await commit(ctx, config);
    ctx.out(had ? `No longer trusted: ${path.join(dir, PIN_FILE)}` : 'It was not trusted.');
    return 0;
  }
  const pin = await readPin(dir);
  if (pin.kind === 'none') throw usage(`no ${PIN_FILE} file in ${dir}`, ctx.command);
  if (pin.kind === 'dir') throw usage(`${path.join(dir, PIN_FILE)} is a folder, not an agentenv file`, ctx.command);
  if (pin.kind === 'invalid') {
    throw new AgentenvError('bad-pin', `${pin.file}: ${pin.reason}`, { exitCode: EXIT.usage });
  }
  const text = (await readTextOrUndefined(pin.file)) ?? '';
  ctx.out(`${pin.file}:`);
  for (const line of text.replace(/\n$/, '').split('\n').slice(0, 20)) ctx.out(`  | ${sanitize(line)}`);
  assertKnown(profileNames(config), pin.name);
  await dropSameFolder(config.trusted, names);
  for (const d of names) config.trusted[d] = pin.name;
  await commit(ctx, config);
  ctx.out(`Trusted: ${dir} and below use "${pin.name}".`);
  return 0;
}

export async function cmdLabel(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse(ctx, args, { unset: { type: 'boolean' } }, 2);
  const { config } = await load(ctx);
  const [dirArg, label] = positionals;
  if (dirArg === undefined) {
    const entries = Object.entries(config.labels).sort();
    if (!entries.length) ctx.out('No folder labels. Example: agentenv label ~/Code/work work');
    for (const [d, l] of entries) ctx.out(`${l}  ${d}`);
    return 0;
  }
  const dir = path.resolve(ctx.physicalCwd, dirArg);
  const names = await spellings(ctx, dir);
  if (values.unset) {
    await dropSameFolder(config.labels, names);
    await commit(ctx, config);
    ctx.out(`Removed the label on ${dir}.`);
    return 0;
  }
  if (label === undefined) throw usage('give a label, or --unset', ctx.command);
  assertLabel(label);
  const st = await fs.stat(dir).catch(() => undefined);
  if (!st?.isDirectory()) throw usage(`${dir} is not a folder`, ctx.command);
  await dropSameFolder(config.labels, names);
  for (const d of names) config.labels[d] = label;
  await commit(ctx, config);
  ctx.out(`Marked ${dir} and below as ${label}.`);
  const mismatched = profileNames(config).filter((n) => {
    const l = config.profiles[n]?.label;
    return l !== undefined && l !== label;
  });
  if (mismatched.length) ctx.out(`Using ${mismatched.map((n) => `"${n}"`).join(', ')} there will print a warning.`);
  return 0;
}

/**
 * `agentenv shell` without the hook: prints the line to eval. POSIX syntax by default (it also
 * works in fish for setting); --fish prints fish syntax. $SHELL is your login shell, not
 * necessarily the one running, so it isn't used to guess.
 */
export async function cmdShell(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse(ctx, args, { unset: { type: 'boolean' }, fish: { type: 'boolean' } }, 1);
  const fish = values.fish === true;
  if (values.unset) {
    ctx.out(fish ? 'set -e AGENTENV_PROFILE' : 'unset AGENTENV_PROFILE');
    hookNote(ctx, 'agentenv shell --unset', fish);
    return 0;
  }
  const name = positionals[0];
  if (name === undefined) {
    const v = ctx.env.AGENTENV_PROFILE;
    if (v) {
      ctx.out(v);
      return 0;
    }
    ctx.err('agentenv: no shell profile set (use: agentenv shell <name>)');
    return 1;
  }
  const { config } = await load(ctx);
  assertKnown(profileNames(config), name);
  ctx.out(fish ? `set -gx AGENTENV_PROFILE ${name}` : `export AGENTENV_PROFILE=${name}`);
  hookNote(ctx, `agentenv shell ${name}`, fish);
  return 0;
}

function hookNote(ctx: Ctx, cmd: string, fish: boolean): void {
  ctx.err(
    `agentenv: "${cmd}" changes this shell only when the hook is loaded (see: agentenv init). Without it, run: ${
      fish ? `eval (${cmd} --fish)` : `eval "$(${cmd})"`
    }`,
  );
}

export async function cmdCurrent(ctx: Ctx, args: string[]): Promise<number> {
  parse(ctx, args, {});
  const { config, exists } = await load(ctx);
  const res = await resolveProfile(ctx.cwd, { env: ctx.env, root: ctx.root, config });
  printWarnings(ctx, res.warnings);
  await staleNote(ctx, config, exists);
  ctx.out(`${res.profile} (${describeSource(res.source)})`);
  const roots = [ctx.root, await realRoot(ctx.root)];
  if (res.source.kind !== 'env' || res.profile === SYSTEM) {
    for (const id of TOOL_IDS) {
      if (config.settings.respectHandSetEnv && isHandSet(config, id, ctx.env, { roots })) {
        const v = TOOLS[id].homeVar;
        ctx.out(`${TOOLS[id].bin}: uses the hand-set ${v}=${ctx.env[v] ?? ''} instead`);
      }
    }
  }
  return res.known ? 0 : EXIT.unknownProfile;
}
