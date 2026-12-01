import path from 'node:path';

import fs from 'node:fs/promises';

import { isExecutableFile, searchPath } from './bin.ts';
import type { Warning } from './errors.ts';
import { indexFolders, normFolder, type FolderKey } from './folders.ts';
import { ensureDir, readTextOrUndefined, writeFileAtomic } from './fsutil.ts';
import { generateFishHook } from './gen/hook-fish.ts';
import { generatePosixHook } from './gen/hook-posix.ts';
import { buildShellModel, type ShellModel } from './gen/model.ts';
import { bakedRealPath, generatedVersion, generateShim } from './gen/shim.ts';
import { withLock } from './lock.ts';
import { homeFrom, isInside, isShellSafePath } from './paths.ts';
import type { Setup } from './setup-model.ts';
import { ensureRoot, readLayout, realRoot } from './store.ts';
import { TOOL_IDS, TOOLS, type ToolId } from './tools.ts';
import type { Env } from './types.ts';
import { compareVersions, VERSION } from './version.ts';

export const SHELLS = ['zsh', 'bash', 'fish'] as const;
export type Shell = (typeof SHELLS)[number];

export interface ShimInfo {
  tool: ToolId;
  file: string;
  /** The binary baked into the shim; undefined when the tool wasn't found (the shim searches PATH when run). */
  real?: string;
  /** The binary the shim ran before this call, when it changed. */
  previous?: string;
  /** The previously baked binary was kept rather than looked up on PATH again. */
  kept?: boolean;
}

export interface RehashResult {
  shims: ShimInfo[];
  hooks: string[];
  warnings: Warning[];
  /** Set when shims aren't generated on this platform. */
  unsupported?: string;
}

export interface RehashOptions {
  root: string;
  env: Env;
  /** The setup to generate from, read under the lock by the caller (read here, under the lock, when missing). */
  setup?: Setup;
  /**
   * Look each tool up on PATH again (`init` and `rehash`). Without it (every other command that
   * changes the config), a shim keeps the binary it already runs while that still exists, so a
   * project's PATH (direnv, mise, asdf, nvm, node_modules/.bin) never becomes your global tool.
   */
  refresh?: boolean;
  /** The folder the command runs in. Binaries inside it (unless it is your home or above) are never baked in. */
  cwd?: string;
}

export function shimsDir(root: string): string {
  return path.join(root, 'shims');
}

export function hookFile(root: string, shell: Shell): string {
  return path.join(root, 'shell', `agentenv.${shell}`);
}

/** Matching data for every folder in the setup (see folders.ts). */
export async function folderIndex(setup: Setup): Promise<Map<string, FolderKey>> {
  const keys = [...Object.keys(setup.trusted), ...Object.keys(setup.rules), ...Object.keys(setup.labels)];
  return new Map((await indexFolders(new Set(keys))).map((f) => [f.key, f]));
}

export async function shellModel(root: string, setup: Setup, env: Env): Promise<ShellModel> {
  return buildShellModel(setup, {
    root,
    realRoot: await realRoot(root),
    home: homeFrom(env),
    folders: await folderIndex(setup),
  });
}

/** Plugins that change the shell they run in (`agentenv-sh-<name>` in a plugin's bin folder under `<root>/plugins`): names only. */
export async function shPlugins(root: string): Promise<string[]> {
  const out = new Set<string>();
  const plugins = path.join(root, 'plugins');
  for (const p of await fs.readdir(plugins).catch(() => [] as string[])) {
    for (const f of await fs.readdir(path.join(plugins, p, 'bin')).catch(() => [] as string[])) {
      const m = /^agentenv-sh-([a-z0-9][a-z0-9._-]*)$/.exec(f);
      if (m?.[1] && (await isExecutableFile(path.join(plugins, p, 'bin', f)))) out.add(m[1]);
    }
  }
  return [...out].sort();
}

/** A generated file another, newer agentenv wrote (never written over). */
async function newerFile(file: string): Promise<string | undefined> {
  const v = generatedVersion((await readTextOrUndefined(file).catch(() => undefined)) ?? '');
  return v !== undefined && compareVersions(v, VERSION) > 0 ? v : undefined;
}

/**
 * Folders whose binaries agentenv never bakes into a shim: pinned and rule folders, and the
 * folder the command runs in. Your home folder and its parents never count.
 */
export async function projectFolders(setup: Setup, env: Env, cwd?: string): Promise<FolderKey[]> {
  const home = normFolder(homeFrom(env));
  const keys = [...Object.keys(setup.trusted), ...Object.keys(setup.rules)];
  if (cwd) keys.push(cwd);
  const all = await indexFolders(new Set(keys));
  return all.filter((f) => f.spellings.every((s) => s !== '/' && !isInside(home, s)));
}

export function hookText(
  model: ShellModel,
  shell: Shell,
  sh: readonly string[] = [],
  o: { forEval?: boolean } = {},
): string {
  return shell === 'fish' ? generateFishHook(model) : generatePosixHook(model, shell, { shPlugins: sh, ...o });
}

export const UNSUPPORTED_PLATFORM =
  'shims and shell hooks are not available on Windows yet; use "agentenv exec" to run a tool in a profile';

/**
 * Regenerates a shim for every known tool and the shell hook files from the setup. Every file
 * is written to a temp file and renamed into place. Holds the root's lock: without `setup`, what it writes is always the
 * setup as it is now, never one another change has replaced.
 */
export async function rehash(opts: RehashOptions): Promise<RehashResult> {
  if (process.platform === 'win32') return { shims: [], hooks: [], warnings: [], unsupported: UNSUPPORTED_PLATFORM };
  await ensureRoot(opts.root);
  return withLock(opts.root, () => rehashLocked(opts));
}

async function rehashLocked(opts: RehashOptions): Promise<RehashResult> {
  const { root, env } = opts;
  const setup = opts.setup ?? (await readLayout(root));
  const model = await shellModel(root, setup, env);
  const warnings: Warning[] = [];
  const dir = shimsDir(root);
  await ensureDir(dir, 0o700);
  const avoid = await projectFolders(setup, env, opts.cwd);
  const newer = (file: string, v: string) =>
    warnings.push({
      code: 'newer-files',
      message: `not writing ${file}: agentenv ${v} made it (this is ${VERSION}); run the newer agentenv's rehash`,
    });

  const shims: ShimInfo[] = [];
  for (const id of TOOL_IDS) {
    const t = TOOLS[id];
    const file = path.join(dir, t.bin);
    const v = await newerFile(file);
    if (v !== undefined) {
      newer(file, v);
      const real = bakedRealPath((await readTextOrUndefined(file)) ?? '');
      shims.push({ tool: id, file, ...(real !== undefined && { real }), kept: true });
      continue;
    }
    const previous = bakedRealPath((await readTextOrUndefined(file)) ?? '');
    const previousOk = previous !== undefined && isShellSafePath(previous) && (await isExecutableFile(previous));
    let real: string | undefined;
    let kept = false;
    if (!opts.refresh && previousOk) {
      real = previous;
      kept = true;
    } else {
      const found = await searchPath(t.bin, env, { skipDirs: model.shimsDirs, avoid });
      for (const a of found.avoided) {
        warnings.push({
          code: 'avoided-binary',
          message: `not using ${a.file} for ${t.bin}: it is inside the project folder ${a.folder} (use agentenv exec to run it there)`,
        });
      }
      if (found.file && !isShellSafePath(found.file)) {
        warnings.push({
          code: 'unsafe-path',
          message: `not using ${JSON.stringify(found.file)} for ${t.bin}: its path has a quote or a line break`,
        });
      } else if (found.file) {
        real = found.file;
      }
      if (real === undefined && previousOk) {
        real = previous;
        kept = true;
      }
    }
    await writeFileAtomic(file, generateShim(model, id, real), 0o755);
    const info: ShimInfo = { tool: id, file };
    if (real !== undefined) info.real = real;
    if (previous !== undefined && previous !== real) info.previous = previous;
    if (kept) info.kept = true;
    shims.push(info);
  }

  await ensureDir(path.join(root, 'shell'), 0o700);
  const hooks: string[] = [];
  const sh = await shPlugins(root);
  for (const shell of SHELLS) {
    const file = hookFile(root, shell);
    const v = await newerFile(file);
    if (v !== undefined) {
      newer(file, v);
      continue;
    }
    await writeFileAtomic(file, hookText(model, shell, sh), 0o644);
    hooks.push(file);
  }
  return { shims, hooks, warnings };
}

/** The binary a tool's shim runs: its baked path, when that still exists. */
export async function shimTarget(root: string, id: ToolId): Promise<string | undefined> {
  const baked = bakedRealPath((await readTextOrUndefined(path.join(shimsDir(root), TOOLS[id].bin))) ?? '');
  return baked !== undefined && (await isExecutableFile(baked)) ? baked : undefined;
}

/** Shims and hook files whose content differs from what `rehash` would write now. */
export async function staleFiles(root: string, setup: Setup, env: Env): Promise<string[]> {
  if (process.platform === 'win32') return [];
  const model = await shellModel(root, setup, env);
  const sh = await shPlugins(root);
  const stale: string[] = [];
  for (const id of TOOL_IDS) {
    const file = path.join(shimsDir(root), TOOLS[id].bin);
    const text = await readTextOrUndefined(file);
    if (text === undefined) continue;
    if (generateShim(model, id, bakedRealPath(text)) !== text) stale.push(file);
  }
  for (const shell of SHELLS) {
    const file = hookFile(root, shell);
    const text = await readTextOrUndefined(file);
    if (text !== undefined && text !== hookText(model, shell, sh)) stale.push(file);
  }
  return stale;
}
