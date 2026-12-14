import fs from 'node:fs/promises';
import path from 'node:path';

import { realpathOrSelf } from './fsutil.ts';
import { ancestors, isInside } from './paths.ts';

/**
 * Folder matching shared by the CLI and the generated shell code. A folder in config.json (a pin's
 * trust entry, a folder rule, a label) matches the current folder when:
 * - it is spelled the same, or its real path (symlinks resolved when the shims were generated) is;
 * - on a case-insensitive volume (the macOS default), letter case is ignored (ASCII letters).
 * The walk goes up from the real (physical) current folder first, then from $PWD as typed.
 */
export interface FolderKey {
  /** The folder as stored in config.json. */
  key: string;
  /** Strings it matches: the key and its real path. No trailing "/" (the filesystem root is "/"). */
  spellings: string[];
  /** The volume ignores letter case. */
  ci: boolean;
}

export function normFolder(p: string): string {
  return p.length > 1 ? p.replace(/[\\/]+$/, '') : p;
}

/** Lower-cases ASCII letters only (what the shims' case patterns fold). */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function swapAsciiCase(s: string): string {
  return s.replace(/[A-Za-z]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
}

/**
 * True when the volume that holds `p` ignores letter case: the nearest existing folder, spelled
 * with its letter case swapped, is the same folder. Unknown (nothing with letters exists): macOS
 * and Windows defaults.
 */
export async function caseInsensitiveAt(p: string, cache?: Map<string, boolean>): Promise<boolean> {
  for (const d of ancestors(p)) {
    if (!/[A-Za-z]/.test(d)) break;
    const cached = cache?.get(d);
    if (cached !== undefined) return cached;
    const st = await fs.stat(d).catch(() => undefined);
    if (!st) continue;
    const other = await fs.stat(swapAsciiCase(d)).catch(() => undefined);
    const ci = other !== undefined && other.dev === st.dev && other.ino === st.ino;
    cache?.set(d, ci);
    return ci;
  }
  return process.platform === 'darwin' || process.platform === 'win32';
}

export async function indexFolders(keys: Iterable<string>, cache = new Map<string, boolean>()): Promise<FolderKey[]> {
  const out = await Promise.all(
    [...keys].map(async (key): Promise<FolderKey> => {
      const k = normFolder(key);
      const [real, ci] = await Promise.all([realpathOrSelf(k), caseInsensitiveAt(k, cache)]);
      return { key, spellings: [...new Set([k, normFolder(real)])], ci };
    }),
  );
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export function folderMatches(fk: FolderKey, dir: string): boolean {
  const d = normFolder(dir);
  if (fk.spellings.includes(d)) return true;
  if (!fk.ci) return false;
  const l = asciiLower(d);
  return fk.spellings.some((s) => asciiLower(s) === l);
}

/** The config keys that name `dir`. */
export function keysAt(index: readonly FolderKey[], dir: string): string[] {
  return index.filter((fk) => folderMatches(fk, dir)).map((fk) => fk.key);
}

export interface WalkStep {
  dir: string;
  /** Second pass (from $PWD as typed): don't repeat warnings about files already seen. */
  quiet: boolean;
}

/** The folders to look at, nearest first: up from the real path, then up from `dir` as given. */
export async function walkSteps(dir: string): Promise<WalkStep[]> {
  const logical = path.resolve(dir);
  const physical = await realpathOrSelf(logical);
  const steps: WalkStep[] = ancestors(physical).map((d) => ({ dir: d, quiet: false }));
  if (physical !== logical) steps.push(...ancestors(logical).map((d) => ({ dir: d, quiet: true })));
  return steps;
}

/** True for a folder that can be a project: not your home folder, nor one above it. */
export function isProjectFolder(fk: FolderKey, home: string): boolean {
  const h = normFolder(home);
  return fk.spellings.every((s) => s !== '/' && !isInside(h, s));
}

/** Keys in `map` that name the same folder as any of `dirs` (other spellings, case, symlinks). */
export async function sameFolderKeys(map: Record<string, string>, dirs: readonly string[]): Promise<string[]> {
  return sameFolderKeysIn(await indexFolders(Object.keys(map)), dirs);
}

/** sameFolderKeys on folders already indexed, for a caller that asks more than once. */
export async function sameFolderKeysIn(index: readonly FolderKey[], dirs: readonly string[]): Promise<string[]> {
  const out = new Set<string>();
  for (const d of dirs) for (const k of keysAt(index, d)) out.add(k);
  const reals = await Promise.all(dirs.map((d) => realpathOrSelf(d)));
  for (const fk of index) if (fk.spellings.some((s) => reals.includes(s))) out.add(fk.key);
  return [...out];
}
