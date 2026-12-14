/**
 * Commands about commands, like rbenv's: `help`, `commands`, `completions`, `hooks`, and plugins (`agentenv-<name>`
 * from `<root>/plugins/<plugin>/bin`, then PATH; built-in commands always win).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import { isExecutableFile, pathEntries } from '../bin.ts';
import { isProjectFolder } from '../folders.ts';
import { readTextOrUndefined, realpathOrSelf } from '../fsutil.ts';
import { homeFrom, isInside } from '../paths.ts';
import { listProfiles } from '../setup.ts';
import { readLayout } from '../store.ts';
import { TOOL_IDS } from '../tools.ts';
import { parse, SUMMARY, usage, USAGE, type Ctx } from './context.ts';
import { hookScripts } from './run.ts';

/** Built-in command names (aliases resolved by the caller). */
export function builtins(): string[] {
  return Object.keys(USAGE).sort();
}

/** Shell-changing built-ins: the hook's `agentenv` function handles them. */
const SH_BUILTINS = ['shell'];

/** Every plugin command found, name -> file: `<root>/plugins/<p>/bin` first, then PATH (absolute entries, and none inside the project folder you are in). */
export async function plugins(ctx: Ctx): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const dirs: string[] = [];
  const pdir = path.join(ctx.root, 'plugins');
  for (const p of (await fs.readdir(pdir).catch(() => [] as string[])).sort()) dirs.push(path.join(pdir, p, 'bin'));
  const cwdReal = await realpathOrSelf(ctx.physicalCwd);
  const here = { key: ctx.physicalCwd, spellings: [ctx.physicalCwd, cwdReal], ci: false };
  const home = homeFrom(ctx.env);
  const inProject = isProjectFolder(here, home) && isProjectFolder(here, await realpathOrSelf(home));
  for (const d of pathEntries(ctx.env.PATH)) {
    if (inProject && (isInside(d, ctx.physicalCwd) || isInside(await realpathOrSelf(d), cwdReal))) continue;
    dirs.push(d);
  }
  for (const d of dirs) {
    for (const f of (await fs.readdir(d).catch(() => [] as string[])).sort()) {
      const m = /^agentenv-([a-z0-9][a-z0-9._-]*)$/.exec(f);
      if (!m?.[1] || out.has(m[1])) continue;
      const file = path.join(d, f);
      if (await isExecutableFile(file)) out.set(m[1], file);
    }
  }
  return out;
}

/** A plugin's `# Summary:` and `# Usage:` comments, and whether it says "Provide agentenv completions". */
async function pluginInfo(file: string): Promise<{ summary?: string; usage?: string; completes: boolean }> {
  const text = ((await readTextOrUndefined(file).catch(() => undefined)) ?? '').slice(0, 16_384);
  const summary = /^#\s*Summary:\s*(.+)$/m.exec(text)?.[1]?.trim();
  const use = /^#\s*Usage:\s*(.+)$/m.exec(text)?.[1]?.trim();
  return {
    ...(summary && { summary }),
    ...(use && { usage: use }),
    completes: /Provide agentenv completions/.test(text),
  };
}

/** Runs a plugin with AGENTENV_ROOT (and AGENTENV_DIR, the folder you're in) and waits for it. */
export async function runPlugin(ctx: Ctx, file: string, args: readonly string[], o: { capture?: boolean } = {}) {
  const env = { ...ctx.env, AGENTENV_ROOT: ctx.root, AGENTENV_DIR: ctx.env.AGENTENV_DIR || ctx.cwd };
  return new Promise<{ code: number; stdout: string }>((resolve) => {
    const child = spawn(file, [...args], {
      stdio: ['inherit', o.capture ? 'pipe' : 'inherit', 'inherit'],
      env,
      cwd: ctx.physicalCwd,
    });
    let stdout = '';
    child.stdout?.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.on('error', () => resolve({ code: 126, stdout }));
    child.on('exit', (c, sig) => resolve({ code: sig ? 128 : (c ?? 1), stdout }));
  });
}

export async function cmdHelp(ctx: Ctx, args: string[]): Promise<number> {
  const { values, positionals } = parse(ctx, args, { usage: { type: 'boolean' } }, 1);
  const topic = positionals[0];
  if (topic === undefined) return -1; // the caller prints the overview
  const name = ALIASES[topic] ?? topic;
  if (Object.hasOwn(USAGE, name)) {
    ctx.out(`usage: ${USAGE[name] ?? ''}`);
    if (!values.usage && SUMMARY[name]) ctx.out(`\n${SUMMARY[name]}`);
    return 0;
  }
  const file = (await plugins(ctx)).get(name);
  if (file) {
    const info = await pluginInfo(file);
    ctx.out(`usage: ${info.usage ?? `agentenv ${name}`}`);
    if (!values.usage && info.summary) ctx.out(`\n${info.summary}`);
    return 0;
  }
  throw usage(`no such command "${topic}"`, 'help');
}

export async function cmdCommands(ctx: Ctx, args: string[]): Promise<number> {
  const { values } = parse(ctx, args, { sh: { type: 'boolean' }, 'no-sh': { type: 'boolean' } });
  const found = await plugins(ctx);
  const names = new Set<string>();
  for (const b of builtins()) names.add(b);
  for (const p of found.keys()) if (!p.startsWith('sh-')) names.add(p);
  const sh = new Set([...SH_BUILTINS, ...[...found.keys()].filter((p) => p.startsWith('sh-')).map((p) => p.slice(3))]);
  for (const n of [...names, ...sh].filter((n, i, a) => a.indexOf(n) === i).sort()) {
    if (values.sh && !sh.has(n)) continue;
    if (values['no-sh'] && sh.has(n)) continue;
    ctx.out(n);
  }
  return 0;
}

const PROFILE_ARG = new Set(['global', 'local', 'shell', 'remove', 'rename', 'prefix', 'exec', 'profile-file-write']);
const TOOL_ARG = new Set(['which', 'whence', 'explain', 'login']);

export async function cmdCompletions(ctx: Ctx, args: string[]): Promise<number> {
  const command = args[0];
  if (command === undefined) throw usage('give the command', ctx.command);
  const name = ALIASES[command] ?? command;
  ctx.out('--help');
  if (PROFILE_ARG.has(name)) {
    const setup = await readLayout(ctx.root).catch(() => undefined);
    if (name !== 'rename' && name !== 'remove') ctx.out('system');
    for (const e of setup ? listProfiles(setup) : []) ctx.out(e.name);
  }
  if (TOOL_ARG.has(name)) for (const id of TOOL_IDS) ctx.out(id);
  if (name === 'help' || name === 'hooks' || name === 'completions') for (const b of builtins()) ctx.out(b);
  if (!Object.hasOwn(USAGE, name)) {
    const file = (await plugins(ctx)).get(name);
    if (file && (await pluginInfo(file)).completes) {
      const r = await runPlugin(ctx, file, ['--complete', ...args.slice(1)], { capture: true });
      for (const l of r.stdout.split('\n')) if (l) ctx.out(l);
    }
  }
  return 0;
}

export async function cmdHooks(ctx: Ctx, args: string[]): Promise<number> {
  const { positionals } = parse(ctx, args, {}, 1);
  const command = positionals[0];
  if (command === undefined) throw usage('give the command (exec or rehash)', ctx.command);
  for (const f of await hookScripts(ctx, command)) ctx.out(f);
  return 0;
}

/** rbenv and pyenv habits: other names for some commands. */
export const ALIASES: Readonly<Record<string, string>> = {
  version: 'current',
  versions: 'profiles',
  list: 'profiles',
  adopt: 'link',
  'version-name': 'profile-name',
  'version-origin': 'profile-origin',
  'version-file': 'profile-file',
  'version-file-read': 'profile-file-read',
  'version-file-write': 'profile-file-write',
};
