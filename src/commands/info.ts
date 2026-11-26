import fs from 'node:fs/promises';
import path from 'node:path';

import { EXIT } from '../errors.ts';
import { doctor, type Area, type Check } from '../doctor.ts';
import { envFor, planEnv } from '../env.ts';
import { errorMessage } from '../fsutil.ts';
import { keychainNames } from '../keychain.ts';
import { SYSTEM } from '../paths.ts';
import { systemFolders } from '../profiles.ts';
import { shimsDir } from '../rehash.ts';
import { describeSource, resolveProfile } from '../resolve.ts';
import { listProfiles, toolFolder } from '../setup.ts';
import { entryFor } from '../setup-model.ts';
import { profilePath, realRoot } from '../store.ts';
import { describeSignIn, neutralDir, toolSignIn, type SignInStatus } from '../status.ts';
import { isToolId, TOOL_IDS, TOOLS, type ToolId } from '../tools.ts';
import { load, note, parse, staleNote, table, usage, type Ctx } from './context.ts';
import { assertKnown } from './profiles.ts';
import { toolBinary } from './run.ts';

/** `agentenv which [tool]`: like `rbenv which`, the path of the binary that `claude` (or codex) runs. */
export async function cmdWhich(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse(
    ctx,
    args,
    { path: { type: 'boolean' }, verbose: { type: 'boolean', short: 'v' } },
    1,
  );
  if (values.verbose) return cmdExplain({ ...ctx, command: 'explain' }, positionals);
  const only = positionals[0];
  if (only !== undefined && !isToolId(only))
    throw usage(`unknown tool "${only}" (known: ${TOOL_IDS.join(', ')})`, ctx.command);
  const ids: ToolId[] = only ? [only] : [...TOOL_IDS];
  let status = 0;
  const { setup } = await load(ctx);
  for (const id of ids) {
    const real = await toolBinary(ctx, id);
    if (real) ctx.out(ids.length > 1 ? `${TOOLS[id].bin} ${real}` : real);
    else {
      ctx.err(`agentenv: ${TOOLS[id].bin} is not installed (not found on PATH outside the shims)`);
      status = EXIT.notFound;
    }
    const have = listProfiles(setup)
      .filter((e) => entryFor(setup, e.name)?.tools[id])
      .map((e) => e.name);
    if (!real && have.length) ctx.err(`agentenv: profiles with a ${TOOLS[id].bin} folder: ${have.join(', ')}`);
  }
  return status;
}

/** `agentenv whence [--path] <tool>`: the profiles that have a folder for the tool (with --path: those folders). */
export async function cmdWhence(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse(ctx, args, { path: { type: 'boolean' } }, 1);
  const id = positionals[0];
  if (id === undefined || !isToolId(id)) throw usage(`give the tool (known: ${TOOL_IDS.join(', ')})`, ctx.command);
  const { setup } = await load(ctx);
  let any = false;
  for (const e of listProfiles(setup)) {
    const tf = toolFolder(setup, e.name, id);
    if (!tf) continue;
    any = true;
    ctx.out(values.path ? tf.dir : e.name);
  }
  return any ? 0 : 1;
}

/** `agentenv prefix [<name>] [--tool T]`: a profile's folder, or the exact folder a tool gets in it. */
export async function cmdPrefix(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse(ctx, args, { tool: { type: 'string' } }, 1);
  const tool = values.tool;
  if (tool !== undefined && !isToolId(tool))
    throw usage(`unknown tool "${tool}" (known: ${TOOL_IDS.join(', ')})`, ctx.command);
  const { setup } = await load(ctx);
  const name =
    positionals[0] ??
    (await resolveProfile(ctx.cwd, { env: ctx.env, root: ctx.root, setup, ...(tool ? { tool } : {}) })).profile;
  if (name === SYSTEM) {
    const sys = systemFolders(ctx.env);
    if (tool) ctx.out(sys[tool]);
    else for (const id of TOOL_IDS) ctx.out(sys[id]);
    note(ctx, 'system is your normal setup: the tools use their own folders');
    return 0;
  }
  assertKnown(setup, name);
  if (!tool) {
    ctx.out(profilePath(ctx.root, name));
    return 0;
  }
  const tf = toolFolder(setup, name, tool);
  if (!tf) {
    ctx.err(`agentenv: profile "${name}" has no ${TOOLS[tool].bin} folder`);
    return EXIT.toolNotInProfile;
  }
  if (tf.broken) {
    ctx.err(`agentenv: profile "${name}"'s ${TOOLS[tool].bin} folder can't be used: ${tf.broken}`);
    return EXIT.missingFolder;
  }
  ctx.out(tf.dir);
  return 0;
}

/** `agentenv root`: agentenv's own folder. */
export function cmdRoot(ctx: Ctx, args: string[]): Promise<number> {
  parse(ctx, args, {});
  ctx.out(ctx.root);
  return Promise.resolve(0);
}

/** `agentenv shims [--short]`: the shims. */
export async function cmdShims(ctx: Ctx, args: string[]): Promise<number> {
  const { values } = parse(ctx, args, { short: { type: 'boolean' } });
  const dir = shimsDir(ctx.root);
  for (const f of (await fs.readdir(dir).catch(() => [] as string[])).sort()) {
    if (f.startsWith('.')) continue;
    ctx.out(values.short ? f : path.join(dir, f));
  }
  return 0;
}

/** `agentenv explain [tool]`: binary, profile and why, variables set and removed, Keychain names. */
export async function cmdExplain(ctx: Ctx, args: string[]): Promise<number> {
  const { positionals } = parse(ctx, args, {}, 1);
  const only = positionals[0];
  if (only !== undefined && !isToolId(only))
    throw usage(`unknown tool "${only}" (known: ${TOOL_IDS.join(', ')})`, ctx.command);
  const ids: ToolId[] = only ? [only] : [...TOOL_IDS];
  const { setup, exists } = await load(ctx);
  const rr = await realRoot(ctx.root);
  await staleNote(ctx, setup, exists);
  let status = 0;
  for (const id of ids) {
    const t = TOOLS[id];
    const real = await toolBinary(ctx, id);
    const res = await resolveProfile(ctx.cwd, { env: ctx.env, root: ctx.root, setup, tool: id });
    const rows: string[][] = [];
    rows.push(['  binary', real ?? 'not installed (not found on PATH outside the shims)']);
    rows.push(['  profile', `${res.profile} (${describeSource(res.source)})`]);
    if (res.label || res.folderLabel)
      rows.push([
        '  labels',
        `profile: ${res.label ?? '-'}, folder: ${res.folderLabel ?? '-'}${res.labelFolder ? ` (${res.labelFolder})` : ''}`,
      ]);
    if (res.source.kind === 'hand-set') {
      rows.push(['  uses', `${t.homeVar}=${ctx.env[t.homeVar] ?? ''} as-is; nothing is set or removed`]);
      const kc = keychainNames(ctx.env[t.homeVar], ctx.env.USER);
      if (t.keychain) rows.push(['  keychain', `${kc.services.join(', ')} (account ${kc.account})`]);
    } else if (res.known) {
      try {
        const plan = planEnv(setup, res.profile, id, ctx.env, { root: rr });
        const tf = res.profile === SYSTEM ? undefined : toolFolder(setup, res.profile, id);
        if (tf?.kind === 'link') rows.push(['  linked', tf.dir]);
        for (const p of res.passedOver ?? [])
          rows.push(['  passed', `"${p.profile}" (${describeSource(p.source)}) has no ${t.bin} folder`]);
        const set = Object.entries(plan.set);
        set.forEach(([k, v], i) => rows.push([i === 0 ? '  sets' : '', `${k}=${v}`]));
        const present = plan.unset.filter((n) => ctx.env[n] !== undefined);
        rows.push([
          '  removes',
          plan.unset.length
            ? `${plural(plan.unset.length, 'variable')} if set${present.length ? `; set now: ${present.join(', ')}` : '; none set now'}`
            : 'nothing',
        ]);
        if (plan.kept.length) rows.push(['  keeps', plan.kept.join(', ')]);
        if (t.keychain) {
          const dir = res.profile === SYSTEM ? undefined : plan.set[t.homeVar];
          const kc = keychainNames(dir, ctx.env.USER);
          rows.push(['  keychain', `${kc.services.join(', ')} (account ${kc.account}; macOS, computed, never read)`]);
        }
      } catch (e) {
        rows.push(['  error', errorMessage(e)]);
        status = 1;
      }
    } else {
      status = 1;
    }
    const flagged = t.flaggedEnv.filter((n) => ctx.env[n] !== undefined);
    if (flagged.length)
      rows.push(['  note', `${flagged.join(', ')} set: requests (and this profile's sign-in) go where they say`]);
    for (const w of res.warnings) rows.push(['  warning', w.message]);
    ctx.out(t.bin);
    for (const line of table(rows)) ctx.out(line);
  }
  return status;
}

export async function cmdStatus(ctx: Ctx, args: string[]): Promise<number> {
  const { values } = parse(ctx, args, { system: { type: 'boolean' }, json: { type: 'boolean' } });
  const { setup } = await load(ctx);
  if (values.system)
    note(
      ctx,
      '--system runs claude and codex on your normal setup; like any run, they may update files in ~/.claude, ~/.claude.json and ~/.codex',
    );
  const reals: Partial<Record<ToolId, string>> = {};
  for (const id of TOOL_IDS) {
    const r = await toolBinary(ctx, id);
    if (r) reals[id] = r;
  }
  const jobs: Array<{ profile: string; tool: ToolId; run: () => Promise<SignInStatus | string> }> = [];
  const names = listProfiles(setup, { skipAliases: true }).map((e) => e.name);
  if (values.system) names.push(SYSTEM);
  for (const name of names) {
    const ids = name === SYSTEM ? [...TOOL_IDS] : TOOL_IDS.filter((id) => setup.profiles[name]?.tools[id]);
    for (const id of ids) {
      jobs.push({
        profile: name,
        tool: id,
        run: async () => {
          const real = reals[id];
          if (!real) return 'not installed';
          try {
            const plan = await envFor(name, id, { base: ctx.env, root: ctx.root, setup });
            return await toolSignIn(TOOLS[id], real, plan.env, await neutralDir(ctx.root));
          } catch (e) {
            return errorMessage(e);
          }
        },
      });
    }
  }
  const results = await Promise.all(jobs.map(async (j) => ({ ...j, result: await j.run() })));
  if (values.json) {
    ctx.out(
      JSON.stringify(
        results.map(({ profile, tool, result }) => ({
          profile,
          tool,
          ...(typeof result === 'string' ? { state: 'error', detail: result } : result),
        })),
        null,
        2,
      ),
    );
    return 0;
  }
  if (!results.length) {
    ctx.out('No profiles yet. Add one: agentenv add work --label work');
    return 0;
  }
  const rows: string[][] = [];
  let last = '';
  for (const r of results) {
    rows.push([
      r.profile === last ? '' : r.profile,
      TOOLS[r.tool].bin,
      typeof r.result === 'string' ? r.result : describeSignIn(r.result),
    ]);
    last = r.profile;
  }
  for (const line of table(rows)) ctx.out(line);
  ctx.out("(each tool's own status command ran on each profile folder; it may update files there, as any run does)");
  if (!values.system) ctx.out('(your normal setup is not checked; add --system to check it too)');
  return 0;
}

const AREAS: Area[] = ['install', 'environment', 'profiles', 'shared logins', 'versions', 'folders'];

export async function cmdDoctor(ctx: Ctx, args: string[]): Promise<number> {
  const { values } = parse(ctx, args, { json: { type: 'boolean' }, 'no-versions': { type: 'boolean' } });
  const report = await doctor({
    root: ctx.root,
    env: ctx.env,
    cwd: ctx.cwd,
    versions: values['no-versions'] !== true,
    ...(ctx.self ? { self: ctx.self } : {}),
  });
  if (values.json) {
    ctx.out(JSON.stringify(report, null, 2));
    return report.exitCode;
  }
  const label: Record<Check['level'], string> = { ok: 'ok', info: 'note', warn: 'WARN', problem: 'PROBLEM' };
  for (const area of AREAS) {
    const checks = report.checks.filter((c) => c.area === area);
    if (!checks.length) continue;
    ctx.out(area[0]?.toUpperCase() + area.slice(1));
    for (const c of checks) {
      ctx.out(`  ${label[c.level].padEnd(7)}  ${c.message}`);
      if (c.fix) ctx.out(`  ${''.padEnd(7)}  fix: ${c.fix}`);
    }
  }
  const counts = (l: Check['level']) => report.checks.filter((c) => c.level === l).length;
  ctx.out('');
  ctx.out(
    `${plural(counts('problem'), 'problem')}, ${plural(counts('warn'), 'warning')}. Credential values are never shown. Setup: ${ctx.root}`,
  );
  return report.exitCode;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}
