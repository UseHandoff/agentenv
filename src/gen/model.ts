import path from 'node:path';

import { consoleValues, CONSOLE_VAR, ownedPrefixes, planEnv } from '../env.ts';
import { normFolder, type FolderKey } from '../folders.ts';
import { isInside, SYSTEM } from '../paths.ts';
import { entryFor, type Setup } from '../setup-model.ts';
import { TOOL_IDS, TOOLS, type ToolId } from '../tools.ts';
import { VERSION } from '../version.ts';

export interface ShellProfile {
  name: string;
  label?: string;
  /** Per tool the profile has: variables to export (folder variables, optional and forced ones). */
  set: Partial<Record<ToolId, Record<string, string>>>;
  /** Per tool: variables to remove. */
  unset: Partial<Record<ToolId, string[]>>;
  /** Folders that must exist before the tool starts. */
  dirs: Partial<Record<ToolId, string>>;
  /** Per tool: why its folder can't be used (the tool stops with exit 66). */
  broken: Partial<Record<ToolId, string>>;
}

/** Everything generated shell code needs, computed once from the setup. */
export interface ShellModel {
  /** Where the generated files come from (the root), for their headers. */
  origin: string;
  /** The agentenv version that generated them. */
  version: string;
  shimsDir: string;
  /** Every spelling of the shims folder, skipped when searching PATH. */
  shimsDirs: string[];
  /** `<root>/bin`, where the `agentenv` command is installed. */
  binDir: string;
  shellDir: string;
  /** The global profile's file, for origin messages. */
  globalFile: string;
  /** Folder-variable values starting with these were exported by agentenv ("<root>/profiles/"). */
  ownedPrefixes: string[];
  profiles: ShellProfile[];
  trusted: Array<{ folder: FolderKey; name: string }>;
  rules: Array<{ folder: FolderKey; name: string }>;
  labels: Array<{ folder: FolderKey; label: string }>;
  /**
   * Approved and rule folders (not your home folder or above): a shim that has to search PATH never runs a tool from
   * inside them, so a project's own `node_modules/.bin/claude` can't take over.
   */
  projectDirs: FolderKey[];
  /** The global profile ("system" when none is set). */
  fallback: string;
  fallbackSource: 'global' | 'default';
  respectHandSet: boolean;
  labelMismatch: Setup['settings']['labelMismatch'];
  /** Managed variables, in a stable order: folder variables and opt-in ones. */
  managed: Array<{ tool: ToolId; name: string }>;
  /** Values the current setup makes agentenv export, per managed variable: [profile, value]. */
  ours: Record<string, Array<[string, string]>>;
  /** Values agentenv may have exported, per opt-in variable: `system` and profiles without it clear them. */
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

/** True when profile `p` decides `tool`: it has a folder for it, or a broken one (which stops the tool). */
export function profileSpeaks(p: ShellProfile, tool: ToolId): boolean {
  return p.set[tool] !== undefined || p.broken[tool] !== undefined;
}

/** Names known to the model that don't decide `tool` (the choice for it goes on past them). */
export function silentFor(m: ShellModel, tool: ToolId): string[] {
  return m.profiles.filter((p) => !profileSpeaks(p, tool)).map((p) => p.name);
}

/**
 * The profile a tool falls back to: the global one if it decides the tool (or is unknown), else system (`passed`:
 * the global profile that was passed over).
 */
export function fallbackFor(
  m: ShellModel,
  tool: ToolId,
): { name: string; source: 'global' | 'default'; passed?: string } {
  if (m.fallbackSource === 'default') return { name: SYSTEM, source: 'default' };
  const p = m.profiles.find((x) => x.name === m.fallback);
  if (p && !profileSpeaks(p, tool)) return { name: SYSTEM, source: 'default', passed: m.fallback };
  return { name: m.fallback, source: 'global' };
}

export function buildShellModel(setup: Setup, opts: ModelOptions): ShellModel {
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
  for (const name of Object.keys(setup.profiles).sort()) {
    const sp: ShellProfile = { name, set: {}, unset: {}, dirs: {}, broken: {} };
    const e = entryFor(setup, name);
    if (!e) {
      for (const id of TOOL_IDS) sp.broken[id] = `it stands for a profile that is not there`;
      profiles.push(sp);
      continue;
    }
    if (e.label !== undefined) sp.label = e.label;
    for (const id of TOOL_IDS) {
      const tf = e.tools[id];
      if (!tf) continue;
      const broken = tf.broken ?? (id === 'claude' ? e.console?.broken : undefined);
      if (broken !== undefined) {
        sp.broken[id] = broken;
        continue;
      }
      const plan = planEnv(setup, name, id, {}, { root: opts.realRoot });
      const set = { ...plan.set };
      delete set.AGENTENV_PROFILE;
      sp.set[id] = set;
      sp.unset[id] = plan.unset;
      sp.dirs[id] = tf.dir;
      for (const [k, v] of Object.entries(set)) ours[k]?.push([name, v]);
    }
    profiles.push(sp);
  }
  const systemClears: ShellModel['systemClears'] = { [CONSOLE_VAR]: consoleValues(setup, opts.realRoot) };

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
      [...Object.keys(setup.trusted), ...Object.keys(setup.rules)]
        .map(fk)
        .filter(isProject)
        .map((f) => [f.key, f] as const),
    ).values(),
  ];

  return {
    origin: opts.root,
    version: VERSION,
    shimsDir,
    shimsDirs,
    binDir: path.join(opts.root, 'bin'),
    shellDir: path.join(opts.root, 'shell'),
    globalFile: path.join(opts.root, 'profile'),
    ownedPrefixes: ownedPrefixes([opts.realRoot, opts.root]),
    profiles,
    trusted: byKey(setup.trusted, (folder, name) => ({ folder, name })),
    rules: byKey(setup.rules, (folder, name) => ({ folder, name })),
    labels: byKey(setup.labels, (folder, label) => ({ folder, label })),
    projectDirs,
    fallback: setup.global ?? SYSTEM,
    fallbackSource: setup.global ? 'global' : 'default',
    respectHandSet: setup.settings.respectHandSetEnv,
    labelMismatch: setup.settings.labelMismatch,
    managed,
    ours,
    systemClears,
  };
}
