/**
 * `agentenv init`: the one marked block agentenv adds to your login shell's startup file, so new terminal windows load
 * its hook (shims and the `agentenv` command first on PATH). Like rbenv's `init`, with a way back:
 *
 *   # >>> agentenv init >>>
 *   # Added by `agentenv init`. Remove it with: agentenv init --remove
 *   [ -f "$HOME/.agentenv/shell/agentenv.zsh" ] && . "$HOME/.agentenv/shell/agentenv.zsh"
 *   # <<< agentenv init <<<
 *
 * It's idempotent (a file that has the block gets its contents replaced in place when they differ; a file that loads
 * the hook its own way gets nothing), no other line changes, the file is written atomically with its mode kept (a
 * symlinked file at its target), and `removeShellInit` takes out the block and nothing else (a file that had no final
 * newline before `init` keeps the one `init` added). A file that can't be written (read-only, someone else's, a link
 * to a file that isn't there) is left alone, and the line to add is given back instead.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import { lstatOrUndefined, readTextOrUndefined, realpathOrSelf, statOrUndefined, writeFileAtomic } from './fsutil.ts';
import { isInside } from './paths.ts';
import { rootFrom } from './store.ts';
import type { Env } from './types.ts';

export type InitShell = 'zsh' | 'bash' | 'fish';

export const BLOCK_START = '# >>> agentenv init >>>';
export const BLOCK_END = '# <<< agentenv init <<<';

/** The shell a `$SHELL` value (a path or a name) means, if agentenv has a hook for it. */
export function shellOf(shell: string): InitShell | undefined {
  const name = path.basename(shell.trim());
  return name === 'zsh' || name === 'bash' || name === 'fish' ? name : undefined;
}

/** The files a bash login shell looks for, in its order (it reads only the first one). */
const BASH_LOGIN_FILES = ['.bash_profile', '.bash_login', '.profile'] as const;

/** The startup file `init` uses for a shell. */
export async function startupFileFor(
  shell: InitShell,
  home: string,
  env: Env = {},
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  if (shell === 'zsh') return path.join(env.ZDOTDIR || home, '.zshrc');
  if (shell === 'fish') return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'fish', 'config.fish');
  if (platform !== 'darwin') return path.join(home, '.bashrc');
  // macOS terminals start bash as a login shell: it reads the first of these, and never ~/.bashrc.
  for (const f of BASH_LOGIN_FILES) if (await lstatOrUndefined(path.join(home, f))) return path.join(home, f);
  return path.join(home, '.bash_profile');
}

/** `p` written for a startup file: "$HOME/…" when it is under your home folder, else single-quoted. */
export function homeSpelled(p: string, home: string): string {
  const rel = path.relative(home, p);
  if (rel !== '' && isInside(p, home) && /^[A-Za-z0-9._/-]+$/.test(rel)) return `"$HOME/${rel}"`;
  return `'${p.replaceAll("'", `'\\''`)}'`;
}

/** `p` as people write it: "~/…" when it is under your home folder. For messages, never for a file. */
export function tildePath(p: string, home: string): string {
  return p !== home && isInside(p, home) ? path.join('~', path.relative(home, p)) : p;
}

/** The line that puts the shims and the command on PATH without the hook (sh syntax). */
export function pathLine(root: string, home: string): string {
  const [shims, bin] = ['shims', 'bin'].map((d) => homeSpelled(path.join(root, d), home)) as [string, string];
  return shims.startsWith('"') && bin.startsWith('"')
    ? `export PATH=${shims.slice(0, -1)}:${bin.slice(1, -1)}:$PATH"`
    : `export PATH=${shims}:${bin}:"$PATH"`;
}

/** The line that loads the hook, in the shell's own syntax. */
export function loadLine(shell: InitShell, root: string, home: string): string {
  const file = homeSpelled(path.join(root, 'shell', `agentenv.${shell}`), home);
  return shell === 'fish' ? `test -f ${file}; and source ${file}` : `[ -f ${file} ] && . ${file}`;
}

/** The whole marked block, with a trailing newline. */
export function blockText(shell: InitShell, root: string, home: string): string {
  return (
    [
      BLOCK_START,
      '# Added by `agentenv init`. Remove it with: agentenv init --remove',
      loadLine(shell, root, home),
      BLOCK_END,
    ].join('\n') + '\n'
  );
}

/** A line that already loads agentenv's hook (the README's `source …`, `agentenv init -`), in a file without the block. */
function ownLine(text: string): boolean {
  return text
    .split('\n')
    .map((l) => l.trim())
    .some(
      (l) =>
        !l.startsWith('#') && (/shell\/agentenv\.(zsh|bash|fish)\b/.test(l) || /\bagentenv init -(\s|["')]|$)/.test(l)),
    );
}

/**
 * A startup file's bytes, one character each, so every byte agentenv doesn't change is written back as it was whatever
 * the file's encoding. Undefined: there is no file. Throws when it can't be read.
 */
async function readStartup(file: string): Promise<string | undefined> {
  return (await statOrUndefined(file)) ? fs.readFile(file, 'latin1') : undefined;
}

/**
 * Where the block is: the index of its first character and just past its end line (with its newline), or null. From the
 * last start line before an end line, so a start line that lost its end never takes your own lines with it.
 */
function findBlock(text: string): { start: number; end: number } | null {
  const lines = text.split('\n');
  let pos = 0;
  let start = -1;
  for (const line of lines) {
    const next = pos + line.length + 1;
    if (line.trim() === BLOCK_START) start = pos;
    else if (start >= 0 && line.trim() === BLOCK_END) return { start, end: Math.min(next, text.length) };
    pos = next;
  }
  return null;
}

/** Writes what readStartup read (changed). */
async function writeKeepingMode(file: string, text: string): Promise<void> {
  const target = await realpathOrSelf(file);
  const st = await statOrUndefined(target);
  await writeFileAtomic(target, Buffer.from(text, 'latin1'), st ? st.mode & 0o777 : 0o644);
}

/** Why the startup file shouldn't be written, if it shouldn't (someone else's file, a read-only one). */
async function unwritable(file: string): Promise<string | undefined> {
  // A link to a file that isn't there (a dotfiles folder not mounted right now): writing would replace your link.
  const l = await lstatOrUndefined(file);
  if (l?.isSymbolicLink() && !(await statOrUndefined(file))) return `${file} links to a file that isn't there`;
  const target = await realpathOrSelf(file);
  const st = await statOrUndefined(target);
  if (st) {
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid) return `${file} belongs to another user`;
    if (!st.isFile()) return `${file} is not a regular file`;
  }
  let at = st ? target : path.dirname(target);
  while (!st && !(await lstatOrUndefined(at)) && path.dirname(at) !== at) at = path.dirname(at);
  try {
    await fs.access(at, fs.constants.W_OK);
  } catch {
    return `${file} can't be written`;
  }
  return undefined;
}

/**
 * agentenv's `init`: adds (or refreshes) the marked block in the login shell's startup file. `already`: the file has
 * the block as it should be, or loads the hook its own way (`own-line`). `fallback`: nothing was written (another
 * shell, or a file that can't be written); the line to add yourself.
 */
export async function initShell(o: {
  home: string;
  shell: string;
  root?: string;
  env?: Env;
}): Promise<{ file: string | null; changed: boolean; already?: 'block' | 'own-line'; fallback?: string }> {
  const env = o.env ?? {};
  const root = rootFrom({ ...(o.root && { root: o.root }), env: { ...env, HOME: o.home } });
  const sh = shellOf(o.shell);
  if (!sh) return { file: null, changed: false, fallback: pathLine(root, o.home) };
  const file = await startupFileFor(sh, o.home, env);
  const block = Buffer.from(blockText(sh, root, o.home)).toString('latin1');
  const fallback = loadLine(sh, root, o.home);
  let text: string;
  try {
    text = (await readStartup(file)) ?? '';
  } catch {
    return { file, changed: false, fallback }; // never write over what can't be read
  }
  const found = findBlock(text);
  let next: string;
  if (found) {
    if (text.slice(found.start, found.end).replace(/\n?$/, '\n') === block)
      return { file, changed: false, already: 'block' };
    next = text.slice(0, found.start) + block + text.slice(found.end);
  } else if (ownLine(text)) {
    return { file, changed: false, already: 'own-line' };
  } else {
    next = text === '' ? block : `${text}${text.endsWith('\n') ? '' : '\n'}\n${block}`;
  }
  const why = await unwritable(file);
  if (why) return { file, changed: false, fallback };
  try {
    await fs.mkdir(path.dirname(await realpathOrSelf(file)), { recursive: true });
    await writeKeepingMode(file, next);
  } catch {
    return { file, changed: false, fallback };
  }
  return { file, changed: true };
}

/**
 * `agentenv init --remove`: takes the marked block out (and the blank line `init` put before it), nothing else. With
 * ZDOTDIR set, a block left in ~/.zshrc (written before ZDOTDIR was known) is found and taken out too, and so is one in
 * any of bash's startup files (which one `init` uses depends on the ones there were). `stuck`: why a block is still
 * there (a file that can't be written).
 */
export async function removeShellInit(o: {
  home: string;
  shell: string;
  env?: Env;
}): Promise<{ file: string | null; changed: boolean; stuck?: string }> {
  const sh = shellOf(o.shell);
  if (!sh) return { file: null, changed: false };
  const env = o.env ?? {};
  const first = await startupFileFor(sh, o.home, env);
  const places = new Set([first]);
  for (const f of sh === 'zsh' ? ['.zshrc'] : sh === 'bash' ? [...BASH_LOGIN_FILES, '.bashrc'] : [])
    places.add(path.join(o.home, f));
  let result: { file: string; changed: boolean } | undefined;
  let stuck: string | undefined;
  for (const file of places) {
    const text = await readStartup(file).catch(() => undefined);
    const found = text === undefined ? null : findBlock(text);
    if (text === undefined || !found) continue;
    const why = await unwritable(file);
    if (why) stuck ??= why;
    else await removeBlock(file, text, found);
    if (!result || (!why && !result.changed)) result = { file, changed: !why };
  }
  return { ...(result ?? { file: first, changed: false }), ...(stuck !== undefined && { stuck }) };
}

async function removeBlock(file: string, text: string, found: { start: number; end: number }): Promise<void> {
  let start = found.start;
  if (start >= 2 && text.slice(start - 2, start) === '\n\n' && found.end >= text.length) start -= 1;
  await writeKeepingMode(file, text.slice(0, start) + text.slice(found.end));
}

/** Whether the login shell's startup file loads agentenv's hook: the block, a line of its own, none; or no hook. */
export async function findShellInit(o: {
  home: string;
  shell: string;
  env?: Env;
}): Promise<{ file: string | null; state: 'block' | 'own-line' | 'none' | 'unsupported' }> {
  const sh = shellOf(o.shell);
  if (!sh) return { file: null, state: 'unsupported' };
  const file = await startupFileFor(sh, o.home, o.env ?? {});
  const text = (await readTextOrUndefined(file).catch(() => undefined)) ?? '';
  if (findBlock(text)) return { file, state: 'block' };
  return { file, state: ownLine(text) ? 'own-line' : 'none' };
}
