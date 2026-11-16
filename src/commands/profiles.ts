import fs from 'node:fs/promises';
import path from 'node:path';

import { findOnPath } from '../bin.js';
import { own, profileNames, profileOf, realRoot } from '../config.js';
import { envFor } from '../env.js';
import { AgentenvError, EXIT } from '../errors.js';
import { sameFolderKeys } from '../folders.js';
import { readTextOrUndefined, realpathOrSelf, writeFileAtomic } from '../fsutil.js';
import { keychainDeleteCommands } from '../keychain.js';
import { isInside, SYSTEM } from '../paths.js';
import { PIN_FILE, readPin } from '../pin.js';
import {
  adoptProfile,
  copyClaudeSetup,
  createProfile,
  removeProfile,
  renameProfile,
  systemFolders,
} from '../profiles.js';
import { shimsDir } from '../rehash.js';
import { resolveProfile } from '../resolve.js';
import { describeSignIn, neutralDir, toolSignIn } from '../status.js';
import { isToolId, TOOL_IDS, TOOLS, type ToolId } from '../tools.js';
import { commit, load, note, parse, printWarnings, regenerate, shq, table, usage, warn, type Ctx } from './context.js';

function parseTools(ctx: Ctx, value: string | undefined): ToolId[] | undefined {
  if (value === undefined) return undefined;
  const ids = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const id of ids)
    if (!isToolId(id)) throw usage(`unknown tool "${id}" (known: ${TOOL_IDS.join(', ')})`, ctx.command);
  if (!ids.length) throw usage('--tools needs at least one tool', ctx.command);
  return ids as ToolId[];
}

export async function cmdAdd(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse(
    ctx,
    args,
    { label: { type: 'string' }, tools: { type: 'string' }, 'copy-from': { type: 'string' } },
    1,
  );
  const name = positionals[0];
  if (!name) throw usage('give the new profile a name', ctx.command);
  const tools = parseTools(ctx, values.tools);
  const before = profileOf((await load(ctx)).config, name);
  const change = await createProfile(name, {
    root: ctx.root,
    env: ctx.env,
    ...(values.label !== undefined ? { label: values.label } : {}),
    ...(tools ? { tools } : {}),
  });
  printWarnings(ctx, change.warnings);

  const copyFrom = values['copy-from'];
  if (copyFrom !== undefined) {
    const claude = change.profile.tools.claude;
    let from: string | undefined;
    if (copyFrom === SYSTEM) from = systemFolders(ctx.env).claude;
    else from = profileOf(change.config, copyFrom)?.tools.claude?.dir;
    if (!from)
      throw usage(`--copy-from: "${copyFrom}" has no Claude folder (use "system" or a profile name)`, ctx.command);
    if (!claude || !change.created.includes(claude.dir)) {
      warn(ctx, '--copy-from only copies into a Claude folder this command just created; nothing copied');
    } else {
      const r = await copyClaudeSetup(from, claude.dir);
      printWarnings(ctx, r.warnings);
      ctx.out(r.copied.length ? `Copied from ${from}: ${r.copied.join(', ')}` : `Nothing to copy from ${from}`);
    }
  }

  await regenerate(ctx, change.config);
  const p = change.profile;
  ctx.out(`${before ? 'Updated' : 'Created'} profile "${name}"${p.label ? ` (label: ${p.label})` : ''}:`);
  for (const line of table(
    TOOL_IDS.filter((id) => p.tools[id]).map((id) => [
      `  ${TOOLS[id].bin}`,
      p.tools[id]?.dir ?? '',
      change.created.includes(p.tools[id]?.dir ?? '') ? '(new)' : '',
    ]),
  ))
    ctx.out(line);
  if (!before) {
    ctx.out('');
    ctx.out(`Next: in a project folder, run "agentenv local ${name}"; then sign in with "agentenv login claude".`);
  }
  return 0;
}

export async function cmdAdopt(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse(
    ctx,
    args,
    {
      claude: { type: 'string' },
      codex: { type: 'string' },
      label: { type: 'string' },
      check: { type: 'boolean' },
    },
    1,
  );
  const name = positionals[0];
  if (!name) throw usage('give the profile a name', ctx.command);
  const dirs: Partial<Record<ToolId, string>> = {};
  if (values.claude !== undefined) dirs.claude = values.claude;
  if (values.codex !== undefined) dirs.codex = values.codex;
  const change = await adoptProfile(name, dirs, {
    root: ctx.root,
    env: ctx.env,
    ...(values.label !== undefined ? { label: values.label } : {}),
  });
  printWarnings(ctx, change.warnings);
  await regenerate(ctx, change.config);
  ctx.out(
    `Adopted profile "${name}". Its folders are registered in place: agentenv moved, copied and wrote nothing in them.`,
  );
  for (const id of Object.keys(dirs) as ToolId[]) ctx.out(`  ${TOOLS[id].bin}  ${dirs[id]}`);
  if (values.check) {
    note(
      ctx,
      "--check runs each tool's own status command on these folders; like any run, the tool may update files there (Claude Code writes .claude.json)",
    );
    const rr = await realRoot(ctx.root);
    for (const id of Object.keys(dirs) as ToolId[]) {
      const real = await findOnPath(TOOLS[id].bin, ctx.env, { skipDirs: [shimsDir(ctx.root), shimsDir(rr)] });
      if (!real) {
        ctx.out(`  ${TOOLS[id].bin}: not installed`);
        continue;
      }
      const plan = await envFor(name, id, {
        base: ctx.env,
        root: ctx.root,
        config: change.config,
        createMissing: false,
      });
      ctx.out(
        `  ${TOOLS[id].bin}: ${describeSignIn(await toolSignIn(TOOLS[id], real, plan.env, await neutralDir(ctx.root)))}`,
      );
    }
  }
  return 0;
}

export async function cmdRemove(ctx: Ctx, args: string[]): Promise<number> {
  const { positionals } = parse(ctx, args, {}, 1);
  const name = positionals[0];
  if (!name) throw usage('give the profile to remove', ctx.command);
  const { config } = await load(ctx);
  const rr = await realRoot(ctx.root);
  const res = removeProfile(config, name);
  await commit(ctx, res.config);
  ctx.out(`Removed profile "${name}" from ${path.join(ctx.root, 'config.json')}. Nothing was deleted.`);
  if (res.wasGlobal) ctx.out('It was the global default; the default is now "system" (your normal setup).');
  if (res.rulesRemoved.length) ctx.out(`Folder rules removed: ${res.rulesRemoved.join(', ')}`);
  if (res.trustRemoved.length) {
    ctx.out(`Trust removed for: ${res.trustRemoved.map((d) => path.join(d, PIN_FILE)).join(', ')}`);
    ctx.out('Those .agentenv files still name it and are now ignored (with a warning) until you change them.');
  }
  const tools = TOOL_IDS.filter((id) => res.profile.tools[id]);
  if (!tools.length) return 0;

  // Folders still used by another profile, and adopted folders (yours), get no delete command.
  const inUse = new Set<string>();
  for (const p of Object.values(res.config.profiles))
    for (const id of TOOL_IDS) {
      const d = p.tools[id]?.dir;
      if (d) inUse.add(await realpathOrSelf(d));
    }
  const deletable: Array<[ToolId, string]> = [];
  const kept: string[] = [];
  for (const id of tools) {
    const dir = res.profile.tools[id]?.dir ?? '';
    const created = isInside(dir, path.join(rr, 'profiles'));
    if (!created) kept.push(`  ${TOOLS[id].bin}  ${dir}  (adopted: agentenv didn't create this folder; it is yours)`);
    else if (inUse.has(await realpathOrSelf(dir))) kept.push(`  ${TOOLS[id].bin}  ${dir}  (another profile uses it)`);
    else deletable.push([id, dir]);
  }
  ctx.out('');
  if (kept.length) {
    ctx.out('Left as they are, and nothing to delete:');
    for (const k of kept) ctx.out(k);
  }
  if (deletable.length) {
    ctx.out('Folders agentenv created for it are still on disk (with their logins). To delete them yourself:');
    for (const [, dir] of deletable) ctx.out(`  rm -rf ${shq(dir)}`);
    const claude = deletable.find(([id]) => id === 'claude')?.[1];
    if (claude && process.platform === 'darwin') {
      ctx.out("Claude Code never deletes its Keychain entries. To delete this profile's yourself:");
      for (const c of keychainDeleteCommands(claude, ctx.env.USER)) ctx.out(`  ${c}`);
    }
  }
  return 0;
}

/**
 * Renames a profile. Folders stay where they are. Every trusted `.agentenv` that names the old
 * profile and holds nothing else (the files `agentenv local` writes) is rewritten with the new
 * name; other ones are listed with the command to fix them.
 */
export async function cmdRename(ctx: Ctx, args: string[]): Promise<number> {
  const { positionals } = parse(ctx, args, {}, 2);
  const [from, to] = positionals;
  if (!from || !to) throw usage('give the old and the new name', ctx.command);
  const { config } = await load(ctx);
  const res = renameProfile(config, from, to, { realRoot: await realRoot(ctx.root) });
  const rewritten = new Map<string, string>();
  const left: string[] = [];
  for (const d of res.pinFolders) {
    const pin = await readPin(d);
    if (pin.kind !== 'ok' || pin.name !== from) continue; // the trust entry is stale anyway
    const real = await realpathOrSelf(pin.file);
    if (!rewritten.has(real)) {
      const text = await readTextOrUndefined(pin.file);
      if (text === undefined || text.trim() !== from) {
        left.push(d);
        continue;
      }
      const st = await fs.stat(pin.file);
      await writeFileAtomic(pin.file, `${to}\n`, st.mode & 0o777);
      rewritten.set(real, pin.file);
    }
    for (const k of await sameFolderKeys(res.config.trusted, [d]))
      if (own(res.config.trusted, k) === from) res.config.trusted[k] = to;
  }
  await commit(ctx, res.config);
  ctx.out(`Renamed profile "${from}" to "${to}". Its folders stay where they are.`);
  for (const f of rewritten.values()) ctx.out(`  updated ${f}`);
  if (left.length) {
    ctx.out(`These .agentenv files have more than the name in them, so they still say "${from}". Update each one:`);
    for (const d of left) ctx.out(`  cd ${shq(d)} && agentenv local ${to}`);
  }
  return 0;
}

export async function cmdList(ctx: Ctx, args: string[]): Promise<number> {
  const { values } = parse(ctx, args, { json: { type: 'boolean' } });
  const { config } = await load(ctx);
  const current = (await resolveProfile(ctx.cwd, { env: ctx.env, root: ctx.root, config })).profile;
  const rr = await realRoot(ctx.root);
  if (values.json) {
    ctx.out(JSON.stringify({ current, global: config.global ?? SYSTEM, profiles: config.profiles }, null, 2));
    return 0;
  }
  const rows: string[][] = [];
  for (const name of profileNames(config)) {
    const p = config.profiles[name];
    if (!p) continue;
    const tools = TOOL_IDS.filter((id) => p.tools[id]);
    const mark = name === current ? '*' : ' ';
    if (!tools.length) rows.push([mark, name, p.label ? `(${p.label})` : '', '-', 'no tools']);
    tools.forEach((id, i) => {
      const dir = p.tools[id]?.dir ?? '';
      const adopted = isInside(dir, path.join(rr, 'profiles')) ? '' : 'adopted';
      rows.push(
        i === 0
          ? [mark, name, p.label ? `(${p.label})` : '', TOOLS[id].bin, dir, adopted]
          : ['', '', '', TOOLS[id].bin, dir, adopted],
      );
    });
  }
  rows.push([current === SYSTEM ? '*' : ' ', SYSTEM, '', '', 'your normal setup']);
  for (const line of table(rows)) ctx.out(line);
  if (config.global) ctx.out(`(global default: ${config.global})`);
  return 0;
}

export function assertKnown(names: string[], name: string): void {
  if (name !== SYSTEM && !names.includes(name)) {
    throw new AgentenvError('unknown-profile', `unknown profile "${name}"`, {
      exitCode: EXIT.unknownProfile,
      hint: 'see: agentenv list',
    });
  }
}
