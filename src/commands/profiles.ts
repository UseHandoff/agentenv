import { findOnPath } from '../bin.ts';
import { envFor } from '../env.ts';
import { AgentenvError, EXIT } from '../errors.ts';
import { keychainDeleteCommands } from '../keychain.ts';
import { SYSTEM } from '../paths.ts';
import { copyClaudeSetup, createProfile, linkProfile, systemFolders } from '../profiles.ts';
import { shimsDir } from '../rehash.ts';
import { describeSource, resolveProfile } from '../resolve.ts';
import { listProfiles, removeProfile, renameProfile } from '../setup.ts';
import type { Setup } from '../setup-model.ts';
import { describeSignIn, neutralDir, toolSignIn } from '../status.ts';
import { realRoot } from '../store.ts';
import { isToolId, TOOL_IDS, TOOLS, type ToolId } from '../tools.ts';
import { load, note, parse, printWarnings, regenerate, shq, table, usage, warn, type Ctx } from './context.ts';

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
  const before = Object.hasOwn((await load(ctx)).setup.profiles, name);
  const change = await createProfile(name, {
    root: ctx.root,
    env: ctx.env,
    ...(values.label !== undefined ? { label: values.label } : {}),
    ...(tools ? { tools } : {}),
  });
  printWarnings(ctx, change.warnings);
  const p = change.setup.profiles[name];

  const copyFrom = values['copy-from'];
  if (copyFrom !== undefined) {
    const claude = p?.tools.claude;
    let from: string | undefined;
    if (copyFrom === SYSTEM) from = systemFolders(ctx.env).claude;
    else from = change.setup.profiles[copyFrom]?.tools.claude?.dir;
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

  await regenerate(ctx, change.setup);
  ctx.out(`${before ? 'Updated' : 'Created'} profile "${name}"${p?.label ? ` (label: ${p.label})` : ''}:`);
  for (const line of table(
    TOOL_IDS.filter((id) => p?.tools[id]).map((id) => {
      const tf = p?.tools[id];
      return [
        `  ${TOOLS[id].bin}`,
        tf?.dir ?? '',
        change.created.includes(tf?.dir ?? '') ? '(new)' : tf?.kind === 'link' ? '(linked)' : '',
      ];
    }),
  ))
    ctx.out(line);
  if (!before) {
    ctx.out('');
    ctx.out(`Next: in a project folder, run "agentenv local ${name}"; then sign in with "agentenv login claude".`);
  }
  return 0;
}

export async function cmdLink(ctx: Ctx, args: string[]): Promise<number> {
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
  const change = await linkProfile(name, dirs, {
    root: ctx.root,
    env: ctx.env,
    ...(values.label !== undefined ? { label: values.label } : {}),
  });
  printWarnings(ctx, change.warnings);
  await regenerate(ctx, change.setup);
  ctx.out(
    `Linked into profile "${name}". The folders stay where they are: agentenv moved, copied and wrote nothing in them.`,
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
      const plan = await envFor(name, id, { base: ctx.env, root: ctx.root, setup: change.setup });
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
  const res = await removeProfile(name, { root: ctx.root, env: ctx.env });
  await regenerate(ctx, res.setup);
  ctx.out(`Removed profile "${name}". Nothing of yours was deleted.`);
  if (res.wasGlobal) ctx.out('It was the global profile; the global profile is now "system" (your normal setup).');
  if (res.removedRules.length) ctx.out(`Folder rules removed: ${res.removedRules.join(', ')}`);
  if (res.removedApprovals.length) {
    ctx.out(`Approvals removed for: ${res.removedApprovals.join(', ')}`);
    ctx.out('The .agentenv files there still name it and are now ignored (with a warning) until you change them.');
  }
  const linked = TOOL_IDS.filter((id) => res.removed.tools[id]?.kind === 'link').map(
    (id) => res.removed.tools[id]?.dir,
  );
  if (linked.length) {
    ctx.out('Links taken out (the folders they point at are yours and stay as they are):');
    for (const d of linked) ctx.out(`  ${d}`);
  }
  const inUse = new Set(
    Object.values(res.setup.profiles).flatMap((e) => TOOL_IDS.map((id) => e.tools[id]?.dir).filter(Boolean)),
  );
  const deletable = res.kept.filter((d) => !inUse.has(d));
  if (deletable.length) {
    ctx.out('');
    ctx.out("Its own folders stay on disk (with their sign-ins), held in agentenv's folder. To delete them yourself:");
    for (const dir of deletable) ctx.out(`  rm -rf ${shq(dir)}`);
    const claude = deletable.find((d) => d.endsWith(`/${TOOLS.claude.folder}`));
    if (claude && process.platform === 'darwin') {
      ctx.out("Claude Code never deletes its Keychain entries. To delete this profile's yourself:");
      for (const c of keychainDeleteCommands(claude, ctx.env.USER)) ctx.out(`  ${c}`);
    }
  }
  return 0;
}

/**
 * Renames a profile. Folders never move: the new name links to them and the old name keeps working (unless
 * --no-alias). Every approved `.agentenv` that names the old profile and holds nothing else (the files
 * `agentenv local` writes) is rewritten with the new name; other ones are listed with the command to fix them.
 */
export async function cmdRename(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse(ctx, args, { 'no-alias': { type: 'boolean' } }, 2);
  const [from, to] = positionals;
  if (!from || !to) throw usage('give the old and the new name', ctx.command);
  const res = await renameProfile(from, to, {
    root: ctx.root,
    env: ctx.env,
    ...(values['no-alias'] ? { alias: false } : {}),
  });
  await regenerate(ctx, res.setup);
  ctx.out(`Renamed profile "${from}" to "${to}". Its folders stay where they are.`);
  if (!values['no-alias']) ctx.out(`"${from}" keeps working as another name for "${to}".`);
  for (const f of res.rewritten) ctx.out(`  updated ${f}`);
  if (res.left.length) {
    ctx.out(`These .agentenv files have more than the name in them, so they still say "${from}". Update each one:`);
    for (const d of res.left) ctx.out(`  cd ${shq(d)} && agentenv local ${to}`);
  }
  return 0;
}

export function profilesJson(setup: Setup): unknown[] {
  return listProfiles(setup).map((e) => ({
    name: e.name,
    ...(e.aliasOf !== undefined && { aliasOf: e.aliasOf }),
    ...(e.label !== undefined && { label: e.label }),
    tools: e.tools,
    ...(e.console && { console: e.console }),
    keepEnv: e.keepEnv,
  }));
}

export async function cmdProfiles(ctx: Ctx, args: string[]): Promise<number> {
  const { values } = parse(ctx, args, {
    json: { type: 'boolean' },
    bare: { type: 'boolean' },
    'skip-aliases': { type: 'boolean' },
  });
  const { setup } = await load(ctx);
  const skipAliases = values['skip-aliases'] === true;
  const list = listProfiles(setup, { skipAliases });
  if (values.bare) {
    for (const e of list) ctx.out(e.name);
    return 0;
  }
  const res = await resolveProfile(ctx.cwd, { env: ctx.env, root: ctx.root, setup });
  if (values.json) {
    ctx.out(
      JSON.stringify({ current: res.profile, global: setup.global ?? SYSTEM, profiles: profilesJson(setup) }, null, 2),
    );
    return 0;
  }
  const origin = ` (${describeSource(res.source)})`;
  const rows: string[][] = [];
  rows.push([
    res.profile === SYSTEM ? '*' : ' ',
    SYSTEM,
    '',
    '',
    `your normal setup${res.profile === SYSTEM ? origin : ''}`,
  ]);
  for (const e of list) {
    const mark = e.name === res.profile ? '*' : ' ';
    const here = e.name === res.profile ? origin : '';
    if (e.aliasOf !== undefined) {
      rows.push([mark, `${e.name} -> ${e.aliasOf}`, '', '', `another name for "${e.aliasOf}"${here}`]);
      continue;
    }
    const tools = TOOL_IDS.filter((id) => e.tools[id]);
    if (!tools.length) rows.push([mark, e.name, e.label ? `(${e.label})` : '', '-', `no tools${here}`]);
    tools.forEach((id, i) => {
      const tf = e.tools[id];
      const kind = tf?.broken ? `broken: ${tf.broken}` : tf?.kind === 'link' ? 'linked' : '';
      const last = [tf?.dir ?? '', kind].filter(Boolean).join('  ') + (i === 0 ? here : '');
      rows.push(
        i === 0
          ? [mark, e.name, e.label ? `(${e.label})` : '', TOOLS[id].bin, last]
          : ['', '', '', TOOLS[id].bin, last],
      );
    });
  }
  for (const line of table(rows)) ctx.out(line);
  return 0;
}

export function assertKnown(setup: Setup, name: string): void {
  if (name !== SYSTEM && !Object.hasOwn(setup.profiles, name)) {
    throw new AgentenvError('unknown-profile', `unknown profile "${name}"`, {
      exitCode: EXIT.unknownProfile,
      hint: 'see: agentenv profiles',
    });
  }
}
