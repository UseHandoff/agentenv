import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { keysAt, type FolderKey } from './folders.ts';
import { realpathOrSelf } from './fsutil.ts';
import { SHIM_MARKER } from './gen/shim.ts';
import { ancestors, isInside } from './paths.ts';
import type { Env } from './types.ts';

/** PATH entries, skipping empty, "." and relative ones. */
export function pathEntries(pathValue: string | undefined): string[] {
  if (!pathValue) return [];
  return pathValue.split(path.delimiter).filter((e) => e !== '' && e !== '.' && path.isAbsolute(e));
}

function candidates(dir: string, bin: string, env: Env): string[] {
  if (process.platform !== 'win32' || path.extname(bin) !== '') return [path.join(dir, bin)];
  const exts = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  return exts.map((ext) => path.join(dir, bin + ext.toLowerCase()));
}

export async function isExecutableFile(file: string): Promise<boolean> {
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) return false;
    if (process.platform === 'win32') return true;
    await fs.access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** True when `file` is an agentenv shim (it carries the marker near the top), wherever it lives. */
export async function isShim(file: string): Promise<boolean> {
  try {
    const fh = await fs.open(file, 'r');
    try {
      const buf = Buffer.alloc(512);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return buf.subarray(0, bytesRead).toString('latin1').includes(SHIM_MARKER);
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

/** The folder in `folders` that holds `p` (by any spelling), if any. */
export function folderHolding(folders: readonly FolderKey[], p: string): string | undefined {
  for (const d of ancestors(p)) {
    const k = keysAt(folders, d)[0];
    if (k !== undefined) return k;
  }
  return undefined;
}

export interface PathSearch {
  file?: string;
  /** Candidates passed over because they are inside a project folder. */
  avoided: Array<{ file: string; folder: string }>;
}

/**
 * The first `bin` on PATH. With `skipDirs` (the shims folder, compared by real path) it looks for
 * the real tool: it skips those folders, any candidate that resolves into them or is a shim
 * itself, and (with `avoid`) candidates inside project folders. The path is returned as found:
 * symlinks are left unresolved, so a tool's self-update keeps working.
 */
export async function searchPath(
  bin: string,
  env: Env,
  opts: { skipDirs?: readonly string[]; avoid?: readonly FolderKey[] } = {},
): Promise<PathSearch> {
  const skip = await Promise.all((opts.skipDirs ?? []).map((d) => realpathOrSelf(d)));
  const avoided: PathSearch['avoided'] = [];
  for (const dir of pathEntries(env.PATH ?? env.Path)) {
    if (skip.length) {
      const real = await realpathOrSelf(dir);
      if (skip.some((s) => real === s)) continue;
    }
    for (const file of candidates(dir, bin, env)) {
      if (!(await isExecutableFile(file))) continue;
      const real = await realpathOrSelf(file);
      if (skip.some((s) => isInside(real, s))) continue;
      if (opts.skipDirs !== undefined && (await isShim(file))) continue;
      if (opts.avoid?.length) {
        const folder = folderHolding(opts.avoid, file) ?? folderHolding(opts.avoid, real);
        if (folder !== undefined) {
          avoided.push({ file, folder });
          continue;
        }
      }
      return { file, avoided };
    }
  }
  return { avoided };
}

export async function findOnPath(
  bin: string,
  env: Env,
  opts: { skipDirs?: readonly string[]; avoid?: readonly FolderKey[] } = {},
): Promise<string | undefined> {
  return (await searchPath(bin, env, opts)).file;
}
