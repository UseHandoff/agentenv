import path from 'node:path';

import { AgentenvError, EXIT } from '../errors.ts';
import { migrate } from '../migrate.ts';
import { homeFrom } from '../paths.ts';
import { isHandSet } from '../resolve.ts';
import { hookText, shellModel, SHELLS, shimsDir, shPlugins, type Shell } from '../rehash.ts';
import {
  BLOCK_END,
  BLOCK_START,
  initShell,
  loadLine,
  pathLine,
  removeShellInit,
  shellOf,
  startupFileFor,
  tildePath,
} from '../shell-init.ts';
import { ensureRoot, ensureStub } from '../store.ts';
import { allCredentialVars, FLAGGED_ENV, TOOL_IDS, TOOLS } from '../tools.ts';
import { load, note, parse, regenerate, shq, table, usage, type Ctx } from './context.ts';
import { runHooks } from './run.ts';

/** The shell an `init` call means: its argument, else $SHELL. */
function shellArg(ctx: Ctx, arg: string | undefined): Shell | undefined {
  if (arg === undefined) return shellOf(ctx.env.SHELL ?? '');
  const s = shellOf(arg);
  if (!s) throw usage(`agentenv has no hook for "${arg}" (zsh, bash or fish)`, ctx.command);
  return s;
}

/**
 * `agentenv init [<shell>]`: sets up the root, the shims and the hook files, then adds the marked block that loads the
 * hook to your shell's startup file (`--print`: only says the line; `--remove`: takes the block out; `-`: prints the
 * hook for eval, like `rbenv init -`).
 */
export async function cmdInit(ctx: Ctx, args: string[]): Promise<number> {
  const dash = args[0] === '-';
  const { values, positionals } = parse(
    ctx,
    dash ? args.slice(1) : args,
    { remove: { type: 'boolean' }, print: { type: 'boolean' }, 'no-rehash': { type: 'boolean' } },
    1,
  );
  const shell = shellArg(ctx, positionals[0]);
  const home = homeFrom(ctx.env);
  const startup = async (s: Shell) => tildePath(await startupFileFor(s, home, ctx.env), home);
  if (values.remove) {
    if (!shell) throw usage('give the shell (zsh, bash or fish): $SHELL is not one of them', ctx.command);
    const r = await removeShellInit({ home, shell, env: ctx.env });
    if (r.changed) ctx.out(`Took agentenv's block out of ${r.file ?? ''}.`);
    else if (r.stuck === undefined) ctx.out(`There was no agentenv block in ${r.file ?? ''}.`);
    if (r.stuck === undefined) return 0;
    ctx.err(
      `agentenv: ${r.stuck}, so agentenv's block is still in it. Delete the lines from "${BLOCK_START}" to "${BLOCK_END}" yourself.`,
    );
    return 1;
  }
  await ensureRoot(ctx.root);
  const { setup, exists } = await load(ctx);
  await ensureStub(ctx.root);
  if (dash) {
    if (!shell) throw usage('give the shell (zsh, bash or fish): $SHELL is not one of them', ctx.command);
    if (!values['no-rehash']) await regenerate(ctx);
    const model = await shellModel(ctx.root, setup, ctx.env);
    ctx.out(hookText(model, shell, await shPlugins(ctx.root), { forEval: true }).trimEnd());
    return 0;
  }
  const r = await regenerate(ctx, { refresh: true });
  ctx.out(`agentenv is set up in ${ctx.root}${exists ? ' (it already was; files regenerated)' : ''}.`);
  if (r.unsupported) {
    ctx.out('');
    ctx.out(`Note: ${r.unsupported}.`);
    return 0;
  }
  const missing = r.shims.filter((s) => !s.real).map((s) => TOOLS[s.tool].bin);
  ctx.out(`Shims: ${r.shims.map((s) => TOOLS[s.tool].bin).join(', ')} (in ${shimsDir(ctx.root)})`);
  if (missing.length)
    ctx.out(
      `Not installed yet: ${missing.join(', ')}. Its shim stops with a clear error until you install it; then run: agentenv rehash`,
    );
  ctx.out('');
  if (shell && !values.print) {
    const res = await initShell({ home, shell, root: ctx.root, env: ctx.env });
    const file = res.file ?? (await startupFileFor(shell, home, ctx.env));
    if (res.changed) ctx.out(`Added agentenv's block to ${file}; open a new terminal window to use it.`);
    else if (res.already === 'block') ctx.out(`${file} already loads agentenv (its block is there).`);
    else if (res.already === 'own-line') ctx.out(`${file} already loads agentenv's hook its own way; nothing added.`);
    else {
      ctx.out(`Couldn't write ${file}. Add this line at its end yourself, then open a new terminal window:`);
      ctx.out(`  ${res.fallback ?? loadLine(shell, ctx.root, home)}`);
    }
    if (res.changed || res.already === 'block') ctx.out('To take it out again: agentenv init --remove');
    if (shell === 'fish') ctx.out('(The fish hook is experimental.)');
  } else if (shell) {
    ctx.out(
      `Add this line at the end of ${await startup(shell)}, after anything that changes PATH, then open a new terminal:`,
    );
    ctx.out(`  ${loadLine(shell, ctx.root, home)}`);
    if (shell === 'bash' && process.platform === 'darwin')
      ctx.out("  (macOS terminals start bash as a login shell, which doesn't read ~/.bashrc.)");
    ctx.out('Or let agentenv add it: agentenv init');
  } else {
    ctx.out('Add one line at the end of your shell startup file, after anything that changes PATH:');
    for (const line of table(
      await Promise.all(
        SHELLS.map(async (s) => [
          `  ${s}${s === 'fish' ? ' (experimental)' : ''}`,
          await startup(s),
          loadLine(s, ctx.root, home),
        ]),
      ),
    ))
      ctx.out(line);
    ctx.out(`Or, shims only (no "agentenv shell"): ${pathLine(ctx.root, home)}`);
    ctx.out('Or let agentenv add it for your shell: agentenv init zsh (or bash, fish)');
  }

  const handSet = TOOL_IDS.filter((id) => isHandSet(setup, id, ctx.env));
  if (handSet.length) {
    ctx.out('');
    ctx.out('You already point tools at their own folders:');
    for (const id of handSet) ctx.out(`  ${TOOLS[id].homeVar}=${ctx.env[TOOLS[id].homeVar] ?? ''}`);
    const flags = handSet.map((id) => `--${id} ${shq(ctx.env[TOOLS[id].homeVar] ?? '')}`).join(' ');
    ctx.out(`To keep using those logins through agentenv, link them in place: agentenv link <name> ${flags}`);
  }
  const creds = allCredentialVars().filter((n) => ctx.env[n] !== undefined);
  if (creds.length) {
    ctx.out('');
    ctx.out(`Set in this shell: ${creds.join(', ')}.`);
    ctx.out('Shims and "agentenv exec" remove these for profiles that sign in with an account (the default), so they');
    ctx.out(
      'cannot override that sign-in. Your normal setup ("system") keeps them. See the README to let one through.',
    );
  }
  const flagged = TOOL_IDS.flatMap((id) => FLAGGED_ENV[id].filter((n) => ctx.env[n] !== undefined));
  if (flagged.length) {
    ctx.out(
      `Also set: ${flagged.join(', ')}. agentenv keeps these, but they send requests (and the sign-in) elsewhere.`,
    );
  }
  if (!Object.keys(setup.profiles).length) {
    ctx.out('');
    ctx.out('Next: agentenv add work --label work');
  }
  return 0;
}

export async function cmdRehash(ctx: Ctx, args: string[]): Promise<number> {
  parse(ctx, args, {});
  const { exists } = await load(ctx);
  if (!exists) note(ctx, `nothing set up yet in ${ctx.root}; run: agentenv init`);
  const r = await regenerate(ctx, { refresh: true });
  if (r.unsupported) {
    ctx.out(`${r.unsupported}.`);
    return 0;
  }
  for (const s of r.shims) {
    const bin = TOOLS[s.tool].bin;
    if (s.real) {
      const was = s.previous !== undefined ? ` (was ${s.previous})` : '';
      ctx.out(`${bin}: ${s.file} -> ${s.real}${s.kept ? ' (not on PATH now; kept the previous one)' : was}`);
    } else {
      ctx.out(`${bin}: not installed (not on PATH outside ${path.dirname(s.file)}); its shim stops with a clear error`);
    }
  }
  ctx.out(`hooks: ${r.hooks.join(', ')}`);
  await runHooks(ctx, 'rehash', { AGENTENV_COMMAND: 'rehash' });
  return 0;
}

/** `agentenv migrate [--dry-run]`: moves an old config.json setup to folders (or shows the plan). */
export async function cmdMigrate(ctx: Ctx, args: string[]): Promise<number> {
  const { values } = parse(ctx, args, { 'dry-run': { type: 'boolean' } });
  const dry = values['dry-run'] === true;
  const r = await migrate({ root: ctx.root, env: ctx.env, dryRun: dry });
  if (!r.migrated && !r.stopped && r.steps.length === 0) {
    ctx.out('Nothing to move: this setup already keeps its profiles as folders (or there is none yet).');
    return 0;
  }
  ctx.out(dry ? 'The plan (nothing is changed):' : r.migrated ? 'Moved your setup to folders:' : 'Not moved:');
  for (const s of r.steps) ctx.out(`  ${s}`);
  if (r.keptInBackup.length)
    ctx.out(`Kept only in the backup (this agentenv doesn't know them): ${r.keptInBackup.join(', ')}`);
  if (r.backup) ctx.out(`Backup of the old file: ${r.backup}`);
  if (r.stopped) {
    throw new AgentenvError('migration-stopped', `stopped, nothing changed: ${r.stopped}`, { exitCode: EXIT.usage });
  }
  if (r.migrated) {
    await regenerate(ctx);
    ctx.out('An older agentenv now refuses this folder (it says "made by a newer agentenv") until it is updated.');
  }
  return 0;
}
