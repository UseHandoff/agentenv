import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import { findOnPath, isExecutableFile } from '../bin.ts';
import { envFor } from '../env.ts';
import { AgentenvError, EXIT } from '../errors.ts';
import { isValidName, SYSTEM } from '../paths.ts';
import { shimsDir, shimTarget } from '../rehash.ts';
import { describeSource, HAND_SET, isHandSet, resolveProfile, type Resolution } from '../resolve.ts';
import { checkRunnable, replaceProcess } from '../run.ts';
import { entryFor, type Setup } from '../setup-model.ts';
import { realRoot } from '../store.ts';
import { isToolId, toolForBin, TOOLS, type ToolId } from '../tools.ts';
import { debug, load, note, printWarnings, usage, type Ctx } from './context.ts';

async function skipDirs(ctx: Ctx): Promise<string[]> {
  return [shimsDir(ctx.root), shimsDir(await realRoot(ctx.root))];
}

/** The binary to run for a tool: the one its shim runs, else the first on PATH outside the shims. */
export async function toolBinary(ctx: Ctx, id: ToolId): Promise<string | undefined> {
  return (
    (await shimTarget(ctx.root, id)) ?? (await findOnPath(TOOLS[id].bin, ctx.env, { skipDirs: await skipDirs(ctx) }))
  );
}

/** Picks the profile: --profile wins (like AGENTENV_PROFILE, and a tool it has no folder for stops), then the usual order. */
async function pick(
  ctx: Ctx,
  setup: Setup,
  profile: string | undefined,
  tool: ToolId | undefined,
): Promise<Resolution> {
  if (profile !== undefined) {
    if (!isValidName(profile)) throw usage(`invalid profile name "${profile}"`, ctx.command);
    if (
      tool &&
      profile !== SYSTEM &&
      Object.hasOwn(setup.profiles, profile) &&
      entryFor(setup, profile) &&
      !entryFor(setup, profile)?.tools[tool]
    )
      throw new AgentenvError('tool-not-in-profile', `profile "${profile}" has no ${TOOLS[tool].bin} folder`, {
        exitCode: EXIT.toolNotInProfile,
        hint: `run: agentenv add ${profile} --tools ${tool}, or: agentenv link ${profile} --${tool} <folder>`,
      });
    return resolveProfile(ctx.cwd, { env: { ...ctx.env, AGENTENV_PROFILE: profile }, root: ctx.root, setup });
  }
  const res = await resolveProfile(ctx.cwd, { env: ctx.env, root: ctx.root, setup, ...(tool ? { tool } : {}) });
  for (const p of res.passedOver ?? [])
    debug(
      ctx,
      `${describeSource(p.source)}: "${p.profile}", which has no ${tool ? TOOLS[tool].bin : ''} folder; going on`,
    );
  debug(ctx, `${describeSource(res.source)}: "${res.profile}"`);
  return res;
}

function checkResolution(ctx: Ctx, res: Resolution): void {
  // An unknown profile is the error below; don't print it twice.
  printWarnings(
    ctx,
    res.warnings.filter((w) => w.code !== 'unknown-profile'),
  );
  if (!res.known) {
    throw new AgentenvError('unknown-profile', `unknown profile "${res.profile}" (${describeSource(res.source)})`, {
      exitCode: EXIT.unknownProfile,
      hint: 'see: agentenv profiles',
    });
  }
  if (res.blocked) {
    throw new AgentenvError('blocked', 'not starting: the label-mismatch setting is "block"', {
      exitCode: EXIT.blocked,
      hint: 'set AGENTENV_ALLOW_MISMATCH=1 to start anyway',
    });
  }
}

/** The folders hooks come from: AGENTENV_HOOK_PATH, `<root>/agentenv.d`, then each plugin's `etc/agentenv.d`. */
export async function hookDirs(ctx: Ctx): Promise<string[]> {
  const out: string[] = [];
  for (const d of (ctx.env.AGENTENV_HOOK_PATH ?? '').split(':')) if (d && path.isAbsolute(d)) out.push(d);
  out.push(path.join(ctx.root, 'agentenv.d'));
  const plugins = path.join(ctx.root, 'plugins');
  for (const p of (await fs.readdir(plugins).catch(() => [] as string[])).sort())
    out.push(path.join(plugins, p, 'etc', 'agentenv.d'));
  return out;
}

/** The hook scripts for a command (`exec`, `rehash`), in order: executable files in `<dir>/<command>/`. */
export async function hookScripts(ctx: Ctx, command: string): Promise<string[]> {
  const out: string[] = [];
  for (const d of await hookDirs(ctx)) {
    const dir = path.join(d, command);
    for (const f of (await fs.readdir(dir).catch(() => [] as string[])).sort()) {
      if (f.startsWith('.')) continue;
      const file = path.join(dir, f);
      if (await isExecutableFile(file)) out.push(file);
    }
  }
  return out;
}

/**
 * Runs each hook for `command` (never sources it): it gets AGENTENV_ROOT, AGENTENV_PROFILE, AGENTENV_COMMAND and
 * AGENTENV_COMMAND_PATH, and can stop the command with a non-zero exit, but can't change its variables.
 */
export async function runHooks(ctx: Ctx, command: string, vars: Record<string, string>): Promise<void> {
  for (const file of await hookScripts(ctx, command)) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(ctx.env)) if (v !== undefined) env[k] = v;
    Object.assign(env, { AGENTENV_ROOT: ctx.root }, vars);
    const code = await new Promise<number>((resolve) => {
      const child = spawn(file, [], { stdio: ['ignore', 'inherit', 'inherit'], env, cwd: ctx.physicalCwd });
      child.on('error', () => resolve(126));
      child.on('exit', (c, sig) => resolve(sig ? 128 : (c ?? 1)));
    });
    if (code !== 0)
      throw new AgentenvError('hook-stopped', `the ${command} hook ${file} stopped it (exit ${code})`, {
        exitCode: code,
      });
  }
}

/** `agentenv exec [--profile N] [--] <cmd> [args…]` */
export async function cmdExec(ctx: Ctx, args: string[]): Promise<number> {
  let profile: string | undefined;
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') {
      i++;
      break;
    }
    if (a === '--profile' || a === '-p') {
      profile = args[++i];
      if (profile === undefined) throw usage('--profile needs a profile name', ctx.command);
    } else if (a.startsWith('--profile=')) {
      profile = a.slice('--profile='.length);
    } else if (a.startsWith('-')) {
      throw usage(`unknown option ${a} for "exec" (put "--" before the command if it starts with "-")`, ctx.command);
    } else {
      break;
    }
  }
  const command = args[i];
  const rest = args.slice(i + 1);
  if (command === undefined || command === '') throw usage('give the command to run', ctx.command);

  const { setup } = await load(ctx);
  let file: string | undefined;
  if (command.includes('/') || (process.platform === 'win32' && command.includes('\\'))) {
    file = path.resolve(ctx.physicalCwd, command);
  } else {
    const known = toolForBin(command);
    file = known
      ? await toolBinary(ctx, known.id)
      : await findOnPath(command, ctx.env, { skipDirs: await skipDirs(ctx) });
    if (!file) {
      throw new AgentenvError('not-found', `${command}: command not found on PATH (outside the agentenv shims)`, {
        exitCode: EXIT.notFound,
      });
    }
  }
  const binName = (f: string) => path.basename(f).replace(/\.(exe|cmd|bat)$/i, '');
  const tool = (toolForBin(binName(command)) ?? toolForBin(binName(file)))?.id;
  const res = await pick(ctx, setup, profile, tool);
  const roots = [ctx.root, await realRoot(ctx.root)];
  let env: Record<string, string>;
  if (res.source.kind === 'hand-set') {
    // Like the shims: a hand-set folder variable is used as-is.
    env = Object.fromEntries(Object.entries(ctx.env).filter((e): e is [string, string] => e[1] !== undefined));
  } else {
    checkResolution(ctx, res);
    let tools: ToolId[];
    if (tool) tools = [tool];
    else if (res.profile === SYSTEM) tools = [];
    else {
      const e = entryFor(setup, res.profile);
      tools = (Object.keys(e?.tools ?? {}) as ToolId[]).filter(
        (id) =>
          res.source.kind === 'env' || !setup.settings.respectHandSetEnv || !isHandSet(setup, id, ctx.env, { roots }),
      );
    }
    const plan = await envFor(res.profile, tools, { base: ctx.env, root: ctx.root, setup });
    printWarnings(ctx, plan.warnings);
    env = plan.env;
    if (res.passedOver?.length) env.AGENTENV_PROFILE = res.passedOver[0]?.profile ?? res.profile;
  }
  await checkRunnable(file);
  await runHooks(ctx, 'exec', {
    AGENTENV_PROFILE: res.profile,
    AGENTENV_COMMAND: command,
    AGENTENV_COMMAND_PATH: file,
  });
  return replaceProcess(file, rest, env);
}

/** `agentenv login <tool> [--profile N]`: the tool's own sign-in, inside the profile. */
export async function cmdLogin(ctx: Ctx, args: string[]): Promise<number> {
  let profile: string | undefined;
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--profile' || a === '-p') profile = args[++i];
    else if (a.startsWith('--profile=')) profile = a.slice('--profile='.length);
    else if (a.startsWith('-')) throw usage(`unknown option ${a} for "login"`, ctx.command);
    else positionals.push(a);
  }
  const id = positionals[0];
  if (!id || !isToolId(id) || positionals.length > 1) throw usage('give the tool: claude or codex', ctx.command);
  const t = TOOLS[id];
  const { setup } = await load(ctx);
  const res = await pick(ctx, setup, profile, id);
  if (res.source.kind === 'hand-set') {
    throw new AgentenvError('hand-set', `${t.homeVar} is set by hand in this environment`, {
      hint: `unset it, or pick a profile: agentenv login ${id} --profile <name>`,
    });
  }
  checkResolution(ctx, res);
  if (res.profile === SYSTEM || res.profile === HAND_SET) {
    throw new AgentenvError('login-system', 'agentenv only signs in inside a profile, not your normal setup', {
      hint: `run "${t.bin} ${t.login?.args.join(' ') ?? ''}" yourself, or pick a profile: agentenv login ${id} --profile <name>`,
    });
  }
  const real = await toolBinary(ctx, id);
  if (!real)
    throw new AgentenvError('not-found', `${t.bin} is not installed (not found on PATH)`, { exitCode: EXIT.notFound });
  const plan = await envFor(res.profile, id, { base: ctx.env, root: ctx.root, setup });
  printWarnings(ctx, plan.warnings);
  const label = entryFor(setup, res.profile)?.label;
  ctx.err(
    `agentenv: signing in to ${t.name} for profile "${res.profile}"${label ? ` (${label})` : ''}, folder ${plan.set[t.homeVar] ?? ''}`,
  );
  note(
    ctx,
    'tip: the browser page decides which account you approve; check the account it shows (or use a private window)',
  );
  await checkRunnable(real);
  return replaceProcess(real, t.login?.args ?? [], plan.env);
}
