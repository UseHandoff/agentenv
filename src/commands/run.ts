import path from 'node:path';

import { findOnPath } from '../bin.js';
import { profileOf, realRoot, type Config } from '../config.js';
import { envFor } from '../env.js';
import { AgentenvError, EXIT } from '../errors.js';
import { isValidName, SYSTEM } from '../paths.js';
import { shimsDir, shimTarget } from '../rehash.js';
import { HAND_SET, isHandSet, resolveProfile, type Resolution } from '../resolve.js';
import { checkRunnable, replaceProcess } from '../run.js';
import { isToolId, toolForBin, TOOLS, type ToolId } from '../tools.js';
import { load, note, printWarnings, usage, type Ctx } from './context.js';

async function skipDirs(ctx: Ctx): Promise<string[]> {
  return [shimsDir(ctx.root), shimsDir(await realRoot(ctx.root))];
}

/** The binary to run for a tool: the one its shim runs, else the first on PATH outside the shims. */
export async function toolBinary(ctx: Ctx, id: ToolId): Promise<string | undefined> {
  return (
    (await shimTarget(ctx.root, id)) ?? (await findOnPath(TOOLS[id].bin, ctx.env, { skipDirs: await skipDirs(ctx) }))
  );
}

/** Picks the profile: --profile wins (like AGENTENV_PROFILE), then the usual order. */
async function pick(
  ctx: Ctx,
  config: Config,
  profile: string | undefined,
  tool: ToolId | undefined,
): Promise<Resolution> {
  if (profile !== undefined) {
    if (!isValidName(profile)) throw usage(`invalid profile name "${profile}"`, ctx.command);
    return resolveProfile(ctx.cwd, { env: { ...ctx.env, AGENTENV_PROFILE: profile }, root: ctx.root, config });
  }
  return resolveProfile(ctx.cwd, { env: ctx.env, root: ctx.root, config, ...(tool ? { tool } : {}) });
}

function checkResolution(ctx: Ctx, res: Resolution): void {
  // An unknown profile is the error below; don't print it twice.
  printWarnings(
    ctx,
    res.warnings.filter((w) => w.code !== 'unknown-profile'),
  );
  if (!res.known) {
    throw new AgentenvError('unknown-profile', `unknown profile "${res.profile}"`, {
      exitCode: EXIT.unknownProfile,
      hint: 'see: agentenv list',
    });
  }
  if (res.blocked) {
    throw new AgentenvError('blocked', 'not starting: settings.labelMismatch is "block"', {
      exitCode: EXIT.blocked,
      hint: 'set AGENTENV_ALLOW_MISMATCH=1 to start anyway',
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

  const { config } = await load(ctx);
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
  const res = await pick(ctx, config, profile, tool);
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
      const p = profileOf(config, res.profile);
      tools = (Object.keys(p?.tools ?? {}) as ToolId[]).filter(
        (id) =>
          res.source.kind === 'env' || !config.settings.respectHandSetEnv || !isHandSet(config, id, ctx.env, { roots }),
      );
    }
    const plan = await envFor(res.profile, tools, { base: ctx.env, root: ctx.root, config, createMissing: false });
    printWarnings(ctx, plan.warnings);
    env = plan.env;
  }
  await checkRunnable(file);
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
  const { config } = await load(ctx);
  const res = await pick(ctx, config, profile, id);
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
  const plan = await envFor(res.profile, id, { base: ctx.env, root: ctx.root, config, createMissing: false });
  printWarnings(ctx, plan.warnings);
  const p = profileOf(config, res.profile);
  ctx.err(
    `agentenv: signing in to ${t.name} for profile "${res.profile}"${p?.label ? ` (${p.label})` : ''}, folder ${plan.set[t.homeVar] ?? ''}`,
  );
  note(
    ctx,
    'tip: the browser page decides which account you approve; check the account it shows (or use a private window)',
  );
  await checkRunnable(real);
  return replaceProcess(real, t.login?.args ?? [], plan.env);
}
