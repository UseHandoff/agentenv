import path from 'node:path';

import type { Config } from '../config.js';
import { optionalValues, ownedPrefixes, planEnv } from '../env.js';
import { normFolder, type FolderKey } from '../folders.js';
import { isInside, SYSTEM } from '../paths.js';
import { TOOL_IDS, TOOLS, type ToolId } from '../tools.js';

export interface ShellProfile {
  name: string;
  label?: string;
  /** Per tool the profile has: variables to export (folder variables, optional and forced ones). */
  set: Partial<Record<ToolId, Record<string, string>>>;
  /** Per tool: variables to remove. */
  unset: Partial<Record<ToolId, string[]>>;
  /** Folders that must exist before the tool starts. */
  dirs: Partial<Record<ToolId, string>>;
}

/** Everything generated shell code needs, computed once from the config. */
export interface ShellModel {
  configFile: string;
  shimsDir: string;
  /** Every spelling of the shims folder, skipped when searching PATH. */
  shimsDirs: string[];
  shellDir: string;
  /** Folder-variable values starting with these were exported by agentenv ("<root>/profiles/"). */
  ownedPrefixes: string[];
  profiles: ShellProfile[];
  trusted: Array<{ folder: FolderKey; name: string }>;
  rules: Array<{ folder: FolderKey; name: string }>;
  labels: Array<{ folder: FolderKey; label: string }>;
  /**
   * Pinned and rule folders (not your home folder or above): a shim that has to search PATH never
   * runs a tool from inside them, so a project's own `node_modules/.bin/claude` can't take over.
   */
  projectDirs: FolderKey[];
  /** Profile used when nothing else matches ("system" when no global is set). */
  fallback: string;
  fallbackSource: 'global' | 'default';
  respectHandSet: boolean;
  labelMismatch: Config['settings']['labelMismatch'];
  /** Managed variables, in a stable order: folder variables and opt-in ones. */
  managed: Array<{ tool: ToolId; name: string }>;
  /** Values the current config makes agentenv export, per managed variable: [profile, value]. */
  ours: Record<string, Array<[string, string]>>;
  /** Values the `system` profile clears, per opt-in variable. */
  systemClears: Record<string, string[]>;
}

export interface ModelOptions {
  root: string;
  realRoot: string;
  /** Your home folder: it and its parents never count as project folders. */
  home: string;
  /** Matching data per folder key (see folders.ts). Keys without an entry match exactly. */
  folders?: ReadonlyMap<string, FolderKey>;
}

export function buildShellModel(config: Config, opts: ModelOptions): ShellModel {
  const shimsDir = path.join(opts.root, 'shims');
  const shimsDirs = [...new Set([shimsDir, path.join(opts.realRoot, 'shims')])];
  const managed: ShellModel['managed'] = [];
  for (const id of TOOL_IDS) {
    const t = TOOLS[id];
    managed.push({ tool: id, name: t.homeVar });
    for (const ov of t.optionalVars ?? []) managed.push({ tool: id, name: ov.name });
  }
  const ours: ShellModel['ours'] = Object.fromEntries(managed.map((m) => [m.name, [] as Array<[string, string]>]));

  const profiles: ShellProfile[] = [];
  for (const name of Object.keys(config.profiles).sort()) {
    const p = config.profiles[name];
    if (!p) continue;
    const sp: ShellProfile = { name, set: {}, unset: {}, dirs: {} };
    if (p.label !== undefined) sp.label = p.label;
    for (const id of TOOL_IDS) {
      const tc = p.tools[id];
      if (!tc) continue;
      const plan = planEnv(config, name, id, {}, { root: opts.realRoot });
      const set = { ...plan.set };
      delete set.AGENTENV_PROFILE;
      sp.set[id] = set;
      sp.unset[id] = plan.unset;
      sp.dirs[id] = tc.dir;
      for (const [k, v] of Object.entries(set)) ours[k]?.push([name, v]);
    }
    profiles.push(sp);
  }
  const systemClears: ShellModel['systemClears'] = {};
  for (const id of TOOL_IDS) {
    for (const ov of TOOLS[id].optionalVars ?? [])
      systemClears[ov.name] = optionalValues(config, id, ov, opts.realRoot);
  }

  const fk = (key: string): FolderKey =>
    opts.folders?.get(key) ?? { key, spellings: [normFolder(key)], ci: process.platform === 'darwin' };
  const byKey = <T>(m: Record<string, string>, f: (folder: FolderKey, v: string) => T): T[] =>
    Object.keys(m)
      .sort()
      .map((k) => f(fk(k), m[k] as string));
  const homes = [normFolder(opts.home)];
  const isProject = (folder: FolderKey) =>
    !folder.spellings.some((s) => homes.some((h) => isInside(h, s))) && folder.spellings.every((s) => s !== '/');
  const projectDirs = [
    ...new Map(
      [...Object.keys(config.trusted), ...Object.keys(config.rules)]
        .map(fk)
        .filter(isProject)
        .map((f) => [f.key, f] as const),
    ).values(),
  ];

  return {
    configFile: path.join(opts.root, 'config.json'),
    shimsDir,
    shimsDirs,
    shellDir: path.join(opts.root, 'shell'),
    ownedPrefixes: ownedPrefixes([opts.realRoot, opts.root]),
    profiles,
    trusted: byKey(config.trusted, (folder, name) => ({ folder, name })),
    rules: byKey(config.rules, (folder, name) => ({ folder, name })),
    labels: byKey(config.labels, (folder, label) => ({ folder, label })),
    projectDirs,
    fallback: config.global ?? SYSTEM,
    fallbackSource: config.global ? 'global' : 'default',
    respectHandSet: config.settings.respectHandSetEnv,
    labelMismatch: config.settings.labelMismatch,
    managed,
    ours,
    systemClears,
  };
}
