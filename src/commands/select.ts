import fs from 'node:fs/promises';
import path from 'node:path';

import { AgentenvError, EXIT } from '../errors.ts';
import { sameFolderKeys } from '../folders.ts';
import { lstatOrUndefined, readTextOrUndefined, realpathOrSelf, writeFileAtomic } from '../fsutil.ts';
import { pinFolder } from '../local.ts';
import { ancestors, assertLabel, assertShellSafePath, SYSTEM } from '../paths.ts';
import { parsePin, PIN_FILE, readPin } from '../pin.ts';
import { describeSource, isHandSet, resolveProfile, speaksFor, startDir, type Resolution } from '../resolve.ts';
import { assertKnown, type Setup } from '../setup-model.ts';
import { realRoot } from '../store.ts';
import { sanitize } from '../text.ts';
import { TOOL_IDS, TOOLS } from '../tools.ts';
import { commit, debug, load, parse, printWarnings, regenerate, shq, staleNote, usage, type Ctx } from './context.ts';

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

export async function cmdGlobal(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse(ctx, args, { unset: { type: 'boolean' } }, 1);
  const name = values.unset ? SYSTEM : positionals[0];
  if (name === undefined) {
    ctx.out((await load(ctx)).setup.global ?? SYSTEM);
    return 0;
  }
  await commit(ctx, (s) => {
    assertKnown(s, name);
    if (name === SYSTEM) delete s.global;
    else s.global = name;
    return Promise.resolve();
  });
  ctx.out(name === SYSTEM ? 'Global profile: system (your normal setup).' : `Global profile: ${name}.`);
  return 0;
}

async function gitHint(ctx: Ctx, dir: string, name: string): Promise<void> {
  for (const d of ancestors(dir)) {
    const git = await lstatOrUndefined(path.join(d, '.git'));
    if (!git) continue;
    const exclude = git.isDirectory() ? path.join(d, '.git', 'info', 'exclude') : '.git/info/exclude of this repo';
    ctx.out(`To keep it out of git without touching .gitignore, add ".agentenv" to ${exclude}`);
    ctx.out(
      `The approval is tied to this folder's path: a git worktree, a copy or a fresh clone elsewhere isn't approved and uses the default instead (approve it there with: agentenv trust). For a tree of repos, use a folder rule on the parent: cd ${shq(path.dirname(d))} && agentenv local --no-file ${name}`,
    );
    return;
  }
}

export async function cmdLocal(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse(ctx, args, { 'no-file': { type: 'boolean' }, unset: { type: 'boolean' } }, 1);
  const here = await spellings(ctx, '.');
  const file = path.join(ctx.physicalCwd, PIN_FILE);

  if (values.unset) {
    const pin = await readPin(ctx.physicalCwd);
    const { setup } = await load(ctx);
    const approvedHere = await sameFolderKeys(setup.trusted, here);
    const fileGoes = !values['no-file'] && pin.kind === 'ok' && approvedHere.some((d) => setup.trusted[d] === pin.name);
    const ruleHere = (await sameFolderKeys(setup.rules, here)).length > 0;
    if (!fileGoes && !ruleHere && !(approvedHere.length && !values['no-file'])) {
      ctx.out('No local setting here.');
      return 0;
    }
    await commit(ctx, async (s) => {
      if (fileGoes) await fs.rm(file);
      await dropSameFolder(s.rules, here);
      if (!values['no-file']) await dropSameFolder(s.trusted, here);
    });
    ctx.out(fileGoes ? `Removed ${file} and its approval.` : 'Removed the local setting for this folder.');
    if (!fileGoes && pin.kind === 'ok' && !values['no-file'])
      ctx.out(`${file} was left in place (it wasn't one you approved).`);
    return 0;
  }

  const name = positionals[0];
  if (name === undefined) {
    const { setup } = await load(ctx);
    const rule = (await sameFolderKeys(setup.rules, here))[0];
    if (rule !== undefined) {
      ctx.out(`${setup.rules[rule]} (folder rule for ${rule})`);
      return 0;
    }
    const res = await resolveProfile(ctx.cwd, { env: { ...ctx.env, AGENTENV_PROFILE: '' }, root: ctx.root, setup });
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

  if (values['no-file']) {
    await commit(ctx, async (s) => {
      assertKnown(s, name);
      await dropSameFolder(s.rules, here);
      for (const d of here) s.rules[d] = name;
    });
    ctx.out(`Folder rule: ${ctx.cwd} and below use "${name}" (no file written).`);
    return 0;
  }
  const pinned = await pinFolder(ctx.physicalCwd, name, {
    root: ctx.root,
    env: ctx.env,
    rehash: false,
    spellings: here,
  });
  await regenerate(ctx);
  ctx.out(`Wrote ${pinned.file} ("${name}") and approved it.`);
  await gitHint(ctx, ctx.physicalCwd, name);
  return 0;
}

export async function cmdTrust(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse(ctx, args, { unset: { type: 'boolean' } }, 1);
  const dir = path.resolve(ctx.physicalCwd, positionals[0] ?? '.');
  const names = await spellings(ctx, dir);
  if (values.unset) {
    const { value: had } = await commit(ctx, (s) => dropSameFolder(s.trusted, names));
    ctx.out(had ? `No longer approved: ${path.join(dir, PIN_FILE)}` : 'It was not approved.');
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
  await commit(ctx, async (s) => {
    assertKnown(s, pin.name);
    await dropSameFolder(s.trusted, names);
    for (const d of names) s.trusted[d] = pin.name;
  });
  ctx.out(`Approved: ${dir} and below use "${pin.name}".`);
  return 0;
}

export async function cmdLabel(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse(ctx, args, { unset: { type: 'boolean' } }, 2);
  const [dirArg, label] = positionals;
  if (dirArg === undefined) {
    const { setup } = await load(ctx);
    const entries = Object.entries(setup.labels).sort();
    if (!entries.length) ctx.out('No folder labels. Example: agentenv label ~/Code/work work');
    for (const [d, l] of entries) ctx.out(`${l}  ${d}`);
    return 0;
  }
  const dir = path.resolve(ctx.physicalCwd, dirArg);
  const names = await spellings(ctx, dir);
  if (values.unset) {
    await commit(ctx, (s) => dropSameFolder(s.labels, names));
    ctx.out(`Removed the label on ${dir}.`);
    return 0;
  }
  if (label === undefined) throw usage('give a label, or --unset', ctx.command);
  assertLabel(label);
  const st = await fs.stat(dir).catch(() => undefined);
  if (!st?.isDirectory()) throw usage(`${dir} is not a folder`, ctx.command);
  const { setup } = await commit(ctx, async (s) => {
    await dropSameFolder(s.labels, names);
    for (const d of names) s.labels[d] = label;
  });
  ctx.out(`Marked ${dir} and below as ${label}.`);
  const mismatched = Object.values(setup.profiles)
    .filter((e) => e.label !== undefined && e.label !== label)
    .map((e) => e.name);
  if (mismatched.length) ctx.out(`Using ${mismatched.map((n) => `"${n}"`).join(', ')} there will print a warning.`);
  return 0;
}

/**
 * `agentenv shell` without the hook: prints the line to eval. POSIX syntax by default; --fish prints fish syntax.
 * `shell -` goes back to the profile before (AGENTENV_PROFILE_OLD).
 */
export async function cmdShell(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse(ctx, args, { unset: { type: 'boolean' }, fish: { type: 'boolean' } }, 1);
  const fish = values.fish === true;
  const cur = ctx.env.AGENTENV_PROFILE ?? '';
  const setOld = fish ? `set -gx AGENTENV_PROFILE_OLD ${shq(cur)}` : `export AGENTENV_PROFILE_OLD=${shq(cur)}`;
  if (values.unset) {
    ctx.out(setOld);
    ctx.out(fish ? 'set -e AGENTENV_PROFILE' : 'unset AGENTENV_PROFILE');
    hookNote(ctx, 'agentenv shell --unset', fish);
    return 0;
  }
  const name = positionals[0];
  if (name === undefined) {
    if (cur) {
      ctx.out(cur);
      return 0;
    }
    ctx.err('agentenv: no shell profile set (use: agentenv shell <name>)');
    return 1;
  }
  if (name === '-') {
    const old = ctx.env.AGENTENV_PROFILE_OLD;
    if (old === undefined) {
      ctx.err('agentenv: no previous shell profile to go back to');
      return 1;
    }
    ctx.out(setOld);
    if (old === '') ctx.out(fish ? 'set -e AGENTENV_PROFILE' : 'unset AGENTENV_PROFILE');
    else ctx.out(fish ? `set -gx AGENTENV_PROFILE ${old}` : `export AGENTENV_PROFILE=${old}`);
    hookNote(ctx, 'agentenv shell -', fish);
    return 0;
  }
  assertKnown((await load(ctx)).setup, name);
  ctx.out(setOld);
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

/** The decision here, with its debug lines. */
async function here(ctx: Ctx): Promise<{ res: Resolution; setup: Setup }> {
  const { setup, exists } = await load(ctx);
  const res = await resolveProfile(ctx.cwd, { env: ctx.env, root: ctx.root, setup });
  debug(ctx, `${describeSource(res.source)}: "${res.profile}"`);
  printWarnings(ctx, res.warnings);
  await staleNote(ctx, setup, exists);
  return { res, setup };
}

export async function cmdCurrent(ctx: Ctx, args: string[]): Promise<number> {
  parse(ctx, args, {});
  const { res, setup } = await here(ctx);
  ctx.out(`${res.profile} (${describeSource(res.source)})`);
  const roots = [ctx.root, await realRoot(ctx.root)];
  if (res.source.kind !== 'env' || res.profile === SYSTEM) {
    for (const id of TOOL_IDS) {
      if (setup.settings.respectHandSetEnv && isHandSet(setup, id, ctx.env, { roots })) {
        const v = TOOLS[id].homeVar;
        ctx.out(`${TOOLS[id].bin}: uses the hand-set ${v}=${ctx.env[v] ?? ''} instead`);
        continue;
      }
      // A profile that has a folder for the tool decides it: the same answer as `res`.
      if (speaksFor(setup, res.profile, id)) continue;
      const forTool = await resolveProfile(ctx.cwd, { env: ctx.env, root: ctx.root, setup, tool: id });
      if (forTool.profile !== res.profile)
        ctx.err(
          `agentenv: ${TOOLS[id].bin} uses "${forTool.profile}" here (${describeSource(forTool.source)}): "${res.profile}" has no ${TOOLS[id].bin} folder`,
        );
    }
  }
  return res.known ? 0 : EXIT.unknownProfile;
}

/** rbenv's version-name: the profile here, name only; an unknown one stops (exit 64) with where it was set. */
export async function cmdProfileName(ctx: Ctx, args: string[]): Promise<number> {
  parse(ctx, args, {});
  const { res } = await here(ctx);
  if (!res.known) {
    ctx.err(`agentenv: profile "${res.profile}" is not set up (${describeSource(res.source)})`);
    return EXIT.unknownProfile;
  }
  ctx.out(res.profile);
  return 0;
}

/** rbenv's version-origin: what set the profile here. */
export async function cmdProfileOrigin(ctx: Ctx, args: string[]): Promise<number> {
  parse(ctx, args, {});
  const { res } = await here(ctx);
  const s = res.source;
  ctx.out(
    s.kind === 'env'
      ? 'AGENTENV_PROFILE environment variable'
      : s.kind === 'pin'
        ? s.file
        : s.kind === 'rule'
          ? `folder rule for ${s.folder}`
          : s.kind === 'global'
            ? (s.file ?? path.join(ctx.root, 'profile'))
            : s.kind === 'hand-set'
              ? `${s.variable} environment variable`
              : path.join(ctx.root, 'profile'),
  );
  return 0;
}

/** rbenv's version-file: the nearest .agentenv walking up (an approved one or not), else the global profile file. */
export async function cmdProfileFile(ctx: Ctx, args: string[]): Promise<number> {
  const { positionals } = parse(ctx, args, {}, 1);
  const start =
    positionals[0] !== undefined ? path.resolve(ctx.physicalCwd, positionals[0]) : await startDir(ctx.cwd, ctx.env);
  for (const d of ancestors(start)) {
    const pin = await readPin(d);
    if (pin.kind === 'ok' || pin.kind === 'invalid') {
      ctx.out(path.join(d, PIN_FILE));
      return 0;
    }
  }
  if (positionals[0] !== undefined) return 1;
  ctx.out(path.join(ctx.root, 'profile'));
  return 0;
}

/** rbenv's version-file-read: the profile name a file holds. */
export async function cmdProfileFileRead(ctx: Ctx, args: string[]): Promise<number> {
  const { positionals } = parse(ctx, args, {}, 1);
  const f = positionals[0];
  if (!f) throw usage('give the file', ctx.command);
  const text = await readTextOrUndefined(path.resolve(ctx.physicalCwd, f));
  if (text === undefined) return 1;
  const parsed = parsePin(text);
  if ('error' in parsed) {
    ctx.err(`agentenv: ${f}: ${parsed.error}`);
    return 1;
  }
  ctx.out(parsed.name);
  return 0;
}

/**
 * rbenv's version-file-write: writes a file naming a profile (refuses an unknown one). It isn't approved: for a
 * folder's own `.agentenv`, use `agentenv local`.
 */
export async function cmdProfileFileWrite(ctx: Ctx, args: string[]): Promise<number> {
  const { positionals } = parse(ctx, args, {}, 2);
  const [f, name] = positionals;
  if (!f || !name) throw usage('give the file and the profile', ctx.command);
  assertKnown((await load(ctx)).setup, name);
  const file = path.resolve(ctx.physicalCwd, f);
  const st = await lstatOrUndefined(file);
  if (st && !st.isFile()) throw usage(`${file} is not a regular file`, ctx.command);
  await writeFileAtomic(file, `${name}\n`, st ? st.mode & 0o777 : 0o644);
  if (path.basename(file) === PIN_FILE)
    ctx.err(`agentenv: ${file} isn't approved yet; to approve it: agentenv trust ${shq(path.dirname(file))}`);
  return 0;
}
