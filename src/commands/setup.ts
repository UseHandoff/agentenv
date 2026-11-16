import path from 'node:path';

import { emptyConfig, ensureRoot, realRoot, saveConfig } from '../config.js';
import { homeFrom, isInside } from '../paths.js';
import { isHandSet } from '../resolve.js';
import { hookFile, shimsDir, type Shell } from '../rehash.js';
import { allCredentialVars, FLAGGED_ENV, TOOL_IDS, TOOLS } from '../tools.js';
import type { Env } from '../types.js';
import { load, note, parse, regenerate, shq, table, type Ctx } from './context.js';

/** The shell you log in with ($SHELL), if agentenv has a hook for it. */
export function loginShell(env: Env): Shell | undefined {
  const name = path.basename(env.SHELL ?? '');
  return name === 'zsh' || name === 'bash' || name === 'fish' ? name : undefined;
}

/** The startup file to put the hook line in. macOS terminals start bash as a login shell. */
export function startupFile(shell: Shell): string {
  if (shell === 'zsh') return '~/.zshrc';
  if (shell === 'fish') return '~/.config/fish/config.fish';
  return process.platform === 'darwin' ? '~/.bash_profile' : '~/.bashrc';
}

/** `p` written as "$HOME/…" when it is under your home folder (so the line works in shared dotfiles). */
export function homePath(p: string, env: Env): string {
  const home = homeFrom(env);
  const rel = path.relative(home, p);
  if (rel !== '' && isInside(p, home) && /^[A-Za-z0-9._/-]+$/.test(rel)) return `"$HOME/${rel}"`;
  return shq(p);
}

export function sourceLine(root: string, shell: Shell, env: Env): string {
  return `source ${homePath(hookFile(root, shell), env)}`;
}

export async function cmdInit(ctx: Ctx, args: string[]): Promise<number> {
  parse(ctx, args, {});
  await ensureRoot(ctx.root);
  const loaded = await load(ctx);
  const exists = loaded.exists;
  let config = loaded.config;
  if (!exists) {
    config = emptyConfig();
    await saveConfig(ctx.root, config);
  }
  const r = await regenerate(ctx, config, { refresh: true });
  ctx.out(`agentenv is set up in ${ctx.root}${exists ? ' (it already was; files regenerated)' : ''}.`);
  if (r.unsupported) {
    ctx.out('');
    ctx.out(`Note: ${r.unsupported}.`);
    return 0;
  }
  const found = r.shims.filter((s) => s.real).map((s) => TOOLS[s.tool].bin);
  const missing = r.shims.filter((s) => !s.real).map((s) => TOOLS[s.tool].bin);
  ctx.out(`Shims: ${r.shims.map((s) => TOOLS[s.tool].bin).join(', ')} (in ${shimsDir(ctx.root)})`);
  if (missing.length)
    ctx.out(
      `Not installed yet: ${missing.join(', ')}. Its shim stops with a clear error until you install it; then run: agentenv rehash`,
    );
  else if (!found.length) ctx.out('No tools found on PATH.');
  ctx.out('');
  const shell = loginShell(ctx.env);
  if (shell) {
    ctx.out(
      `Add this line at the end of ${startupFile(shell)}, after anything that changes PATH, then open a new terminal:`,
    );
    ctx.out(`  ${sourceLine(ctx.root, shell, ctx.env)}`);
    if (shell === 'bash' && process.platform === 'darwin')
      ctx.out('  (macOS terminals start bash as a login shell, which reads ~/.bash_profile, not ~/.bashrc.)');
    if (shell === 'fish') ctx.out('  (The fish hook is experimental: it has not run in CI yet.)');
  } else {
    ctx.out('Add one line at the end of your shell startup file, after anything that changes PATH:');
    for (const line of table(
      (['zsh', 'bash', 'fish'] as const).map((s) => [
        `  ${s}${s === 'fish' ? ' (experimental)' : ''}`,
        startupFile(s),
        sourceLine(ctx.root, s, ctx.env),
      ]),
    ))
      ctx.out(line);
  }
  const shims = homePath(shimsDir(ctx.root), ctx.env);
  const pathLine = shims.startsWith('"') ? `${shims.slice(0, -1)}:$PATH"` : `${shims}:"$PATH"`;
  ctx.out(`Or, shims only (no "agentenv shell"): export PATH=${pathLine}`);
  ctx.out('agentenv never edits these files for you. To undo, remove the line.');

  const roots = [ctx.root, await realRoot(ctx.root)];
  const handSet = TOOL_IDS.filter((id) => isHandSet(config, id, ctx.env, { roots }));
  if (handSet.length) {
    ctx.out('');
    ctx.out('You already point tools at their own folders:');
    for (const id of handSet) ctx.out(`  ${TOOLS[id].homeVar}=${ctx.env[TOOLS[id].homeVar] ?? ''}`);
    const flags = handSet.map((id) => `--${id} ${shq(ctx.env[TOOLS[id].homeVar] ?? '')}`).join(' ');
    ctx.out(`To keep using those logins through agentenv, register them in place: agentenv adopt <name> ${flags}`);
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
  ctx.out('');
  ctx.out('Next: agentenv add work --label work');
  return 0;
}

export async function cmdRehash(ctx: Ctx, args: string[]): Promise<number> {
  parse(ctx, args, {});
  const { config, exists } = await load(ctx);
  if (!exists) note(ctx, `no config yet in ${ctx.root}; run: agentenv init`);
  const r = await regenerate(ctx, config, { refresh: true });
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
  return 0;
}
