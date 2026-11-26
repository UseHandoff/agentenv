import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AgentenvError, EXIT } from './errors.ts';
import type { Env } from './types.ts';

/** Profile names and labels: safe in file names, shell code and case patterns. */
export const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** `system` means "your normal setup, as if agentenv weren't installed". */
export const SYSTEM = 'system';

export function isValidName(name: string): boolean {
  return NAME_RE.test(name);
}

/** Throws unless `name` can be used for a new profile. */
export function assertProfileName(name: string): void {
  if (!isValidName(name)) {
    throw new AgentenvError(
      'bad-name',
      `invalid profile name "${name}": use 1-64 lowercase letters, digits, ".", "_" or "-", starting with a letter or digit`,
      { exitCode: EXIT.usage },
    );
  }
  if (name === SYSTEM) {
    throw new AgentenvError('reserved-name', '"system" is reserved: it means your normal setup', {
      exitCode: EXIT.usage,
    });
  }
}

export function assertLabel(label: string): void {
  if (!isValidName(label)) {
    throw new AgentenvError(
      'bad-label',
      `invalid label "${label}": use lowercase letters, digits, ".", "_" or "-" (for example work or personal)`,
      { exitCode: EXIT.usage },
    );
  }
}

/** The user's home folder, taken from the given environment when it has one. */
export function homeFrom(env: Env): string {
  const home = process.platform === 'win32' ? (env.USERPROFILE ?? env.HOME) : env.HOME;
  return home && path.isAbsolute(home) ? home : os.homedir();
}

/** AGENTENV_ROOT, or ~/.agentenv. A root inside your tools' own folders is refused. */
export function defaultRoot(env: Env): string {
  const fromEnv = env.AGENTENV_ROOT;
  if (fromEnv !== undefined && fromEnv !== '') {
    assertShellSafePath(fromEnv, 'AGENTENV_ROOT');
    const root = stripTrailingSep(fromEnv);
    const home = homeFrom(env);
    const reason = toolFolderReason(root, home) ?? toolFolderReason(realpathBestSync(root), realpathBestSync(home));
    if (reason) {
      throw new AgentenvError('bad-root', `AGENTENV_ROOT can't be ${root}: ${reason}`, {
        exitCode: EXIT.usage,
        hint: 'pick a folder of its own, for example $HOME/.agentenv',
      });
    }
    return root;
  }
  return path.join(homeFrom(env), '.agentenv');
}

/**
 * Why agentenv must never write in `dir`, if it must not: it is inside ~/.claude*, ~/.codex*, or a
 * folder named .claude or .codex (a project's agent settings). `dir` and `home` are absolute.
 */
export function toolFolderReason(dir: string, home: string): string | undefined {
  const rel = path.relative(home, dir);
  if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    const first = rel.split(/[\\/]/)[0] ?? '';
    if (first.startsWith('.claude')) return `it is inside ~/${first}, part of your Claude Code setup`;
    if (first.startsWith('.codex')) return `it is inside ~/${first}, part of your Codex setup`;
  }
  const parts = dir.split(/[\\/]/);
  if (parts.includes('.claude')) return "it is inside a .claude folder (a project's Claude Code settings)";
  if (parts.includes('.codex')) return "it is inside a .codex folder (a project's Codex settings)";
  return undefined;
}

/** `p` with symlinks resolved as far as the path exists (the rest is appended as given). */
export function realpathBestSync(p: string): string {
  let head = path.resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync.native(head), ...tail);
    } catch {
      const parent = path.dirname(head);
      if (parent === head) return path.resolve(p);
      tail.unshift(path.basename(head));
      head = parent;
    }
  }
}

function stripTrailingSep(p: string): string {
  const root = path.parse(p).root;
  let out = p;
  while (out.length > root.length && (out.endsWith('/') || out.endsWith(path.sep))) out = out.slice(0, -1);
  return out;
}

/** Characters that generated shell code can't carry inside single quotes. */
const UNSAFE_CHARS = /['\n\r\0]/;

/** True when `p` can be baked into generated shell code and config. */
export function isShellSafePath(p: string): boolean {
  return p !== '' && path.isAbsolute(p) && !UNSAFE_CHARS.test(p);
}

export function assertShellSafePath(p: string, what: string): void {
  if (!isShellSafePath(p)) {
    throw new AgentenvError(
      'bad-path',
      `${what} must be an absolute path without quotes or line breaks (got ${JSON.stringify(p)})`,
      { exitCode: EXIT.usage },
    );
  }
}

export interface PathCheck {
  errors: string[];
  warnings: string[];
}

/**
 * Checks a folder you want to adopt. The string is kept exactly as given (it is the one you
 * signed in with), so problems are errors and oddities are warnings, never silent fixes.
 */
export function checkAdoptedPath(p: string): PathCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (p === '') errors.push('the path is empty');
  else if (p.startsWith('~'))
    errors.push('"~" is not expanded here: use the full path, for example $HOME/.claude-work');
  else if (!path.isAbsolute(p)) errors.push('the path must be absolute');
  if (UNSAFE_CHARS.test(p)) errors.push('the path contains a quote or a line break');
  const parts = p.split(/[\\/]+/);
  if (parts.includes('..')) errors.push('the path contains ".."');
  if (errors.length === 0) {
    if (parts.includes('.')) warnings.push('the path contains "/./"; it is kept as given');
    if (/[\\/]{2,}/.test(p.slice(1))) warnings.push('the path contains "//"; it is kept as given');
    if (p.length > 1 && /[\\/]$/.test(p)) {
      warnings.push(
        'the path ends with "/": Claude Code treats that as a different folder (a different login); it is kept as given',
      );
    }
    if (p.normalize('NFC') !== p) warnings.push('the path is not in Unicode NFC form; it is kept as given');
  }
  return { errors, warnings };
}

/** True when `child` is `parent` or inside it (plain text comparison of resolved paths). */
export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** `dir` and each parent up to the filesystem root, nearest first. */
export function ancestors(dir: string): string[] {
  const out: string[] = [];
  let d = path.resolve(dir);
  for (;;) {
    out.push(d);
    const parent = path.dirname(d);
    if (parent === d) break;
    d = parent;
  }
  return out;
}
