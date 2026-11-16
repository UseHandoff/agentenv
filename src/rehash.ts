import path from 'node:path';

import { isExecutableFile, searchPath } from './bin.js';
import { ensureRoot, readConfig, realRoot, type Config } from './config.js';
import type { Warning } from './errors.js';
import { indexFolders, normFolder, type FolderKey } from './folders.js';
import { ensureDir, readTextOrUndefined, writeFileAtomic } from './fsutil.js';
import { generateFishHook } from './gen/hook-fish.js';
import { generatePosixHook } from './gen/hook-posix.js';
import { buildShellModel, type ShellModel } from './gen/model.js';
import { bakedRealPath, generateShim } from './gen/shim.js';
import { homeFrom, isInside, isShellSafePath } from './paths.js';
import { TOOL_IDS, TOOLS, type ToolId } from './tools.js';
import type { Env } from './types.js';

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
  config?: Config;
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

/** Matching data for every folder in the config (see folders.ts). */
export async function folderIndex(config: Config): Promise<Map<string, FolderKey>> {
  const keys = [...Object.keys(config.trusted), ...Object.keys(config.rules), ...Object.keys(config.labels)];
  return new Map((await indexFolders(new Set(keys))).map((f) => [f.key, f]));
}

export async function shellModel(root: string, config: Config, env: Env): Promise<ShellModel> {
  return buildShellModel(config, {
    root,
    realRoot: await realRoot(root),
    home: homeFrom(env),
    folders: await folderIndex(config),
  });
}

/**
 * Folders whose binaries agentenv never bakes into a shim: pinned and rule folders, and the
 * folder the command runs in. Your home folder and its parents never count.
 */
export async function projectFolders(config: Config, env: Env, cwd?: string): Promise<FolderKey[]> {
  const home = normFolder(homeFrom(env));
  const keys = [...Object.keys(config.trusted), ...Object.keys(config.rules)];
  if (cwd) keys.push(cwd);
  const all = await indexFolders(new Set(keys));
  return all.filter((f) => f.spellings.every((s) => s !== '/' && !isInside(home, s)));
}

export function hookText(model: ShellModel, shell: Shell): string {
  return shell === 'fish' ? generateFishHook(model) : generatePosixHook(model, shell);
}

export const UNSUPPORTED_PLATFORM =
  'shims and shell hooks are not available on Windows yet; use "agentenv exec" to run a tool in a profile';

/**
 * Regenerates a shim for every known tool and the shell hook files from config.json. Every file
 * is written to a temp file and renamed into place.
 */
export async function rehash(opts: RehashOptions): Promise<RehashResult> {
  if (process.platform === 'win32') return { shims: [], hooks: [], warnings: [], unsupported: UNSUPPORTED_PLATFORM };
  const { root, env } = opts;
  await ensureRoot(root);
  const config = opts.config ?? (await readConfig(root)).config;
  const model = await shellModel(root, config, env);
  const warnings: Warning[] = [];
  const dir = shimsDir(root);
  await ensureDir(dir, 0o700);
  const avoid = await projectFolders(config, env, opts.cwd);

  const shims: ShimInfo[] = [];
  for (const id of TOOL_IDS) {
    const t = TOOLS[id];
    const file = path.join(dir, t.bin);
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
  for (const shell of SHELLS) {
    const file = hookFile(root, shell);
    await writeFileAtomic(file, hookText(model, shell), 0o644);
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
export async function staleFiles(root: string, config: Config, env: Env): Promise<string[]> {
  if (process.platform === 'win32') return [];
  const model = await shellModel(root, config, env);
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
    if (text !== undefined && text !== hookText(model, shell)) stale.push(file);
  }
  return stale;
}
