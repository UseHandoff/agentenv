/**
 * Your setup as one plain object (`Setup`): the profiles, each tool's folder exactly as the tool gets it, the global
 * profile, approved `.agentenv` files, folder rules, folder labels and settings. Every library function that used to
 * take a `Config` takes a `Setup`; how it's stored on disk is the storage's business, never the caller's.
 *
 * This file only holds the types and the bridge to the `config.json` storage (`format: 'config-v1'`): reading a
 * Config into a Setup, and a Setup back into the Config it came from (or an equivalent one). No disk access here.
 */
import path from 'node:path';

import type { Config, ProfileConfig, ToolConfig } from './legacy.ts';
import { isInside } from './paths.ts';
import { CREDENTIAL_ENV, TOOL_IDS, TOOLS, type ToolId } from './tools.ts';

/** A tool folder in a profile: one the profile holds itself, or a folder kept elsewhere that it links to. */
export type EntryKind = 'real' | 'link';

export interface ToolFolder {
  /**
   * Exactly what the tool's folder variable gets: a link's own text, or `<realRoot>/profiles/<name>/<tool>`. Never
   * normalized or resolved: Claude names its Keychain item from this text.
   */
  dir: string;
  kind: EntryKind;
  /** Why it can't be used (a relative or dangling link…): the tool doesn't start (exit 66). */
  broken?: string;
}

export interface ProfileEntry {
  name: string;
  /** An alias: runs as this profile. */
  aliasOf?: string;
  tools: Partial<Record<ToolId, ToolFolder>>;
  /** The profile's own Console folder: ANTHROPIC_CONFIG_DIR is set for it. */
  console?: ToolFolder;
  label?: string;
  /** Credential variables this profile lets through to its tools. */
  keepEnv: string[];
}

export interface Setup {
  /** 'config-v1': an old config.json, read as it is; the first change moves it to folders. */
  format: 'folders' | 'config-v1';
  root: string;
  realRoot: string;
  profiles: Record<string, ProfileEntry>;
  global?: string;
  /** Approved .agentenv files: folder -> the name it may say. */
  trusted: Record<string, string>;
  rules: Record<string, string>;
  labels: Record<string, string>;
  settings: { labelMismatch: 'warn' | 'block' | 'off'; respectHandSetEnv: boolean };
}

export interface MigrationReport {
  migrated: boolean;
  steps: string[];
  /** Keys agentenv doesn't know, kept only in the backup. */
  keptInBackup: string[];
  backup?: string;
  /** Set when it stopped and changed nothing. */
  stopped?: string;
}

/** The Config each Setup read from config.json came from, so it goes back exactly (unknown keys included). */
const CONFIGS = new WeakMap<Setup, Config>();

/** A folder this root made for a profile (`<realRoot>/profiles/<name>/<tool>`), not one kept elsewhere. */
function kindOf(dir: string, realRoot: string): EntryKind {
  return isInside(dir, path.join(realRoot, 'profiles')) ? 'real' : 'link';
}

/** The Console folder of a profile's Claude folder when it keeps one (today's isolateConsoleProfiles). */
function consoleDirOf(tc: ToolConfig, realRoot: string, name: string): string {
  if (tc.consoleDir) return tc.consoleDir;
  if (isInside(tc.dir, path.join(realRoot, 'profiles'))) return path.join(path.dirname(tc.dir), 'anthropic');
  return path.join(realRoot, 'profiles', name, 'anthropic');
}

/** A config.json profile as a Setup entry. `auth: "api-key"` reads as that tool's credential variables kept. */
function entryOf(name: string, p: ProfileConfig, realRoot: string): ProfileEntry {
  const tools: Partial<Record<ToolId, ToolFolder>> = {};
  const keep = new Set(p.keepEnv ?? []);
  let console: ToolFolder | undefined;
  for (const id of TOOL_IDS) {
    const tc = p.tools[id];
    if (!tc) continue;
    tools[id] = { dir: tc.dir, kind: kindOf(tc.dir, realRoot) };
    if (tc.auth === 'api-key') for (const v of CREDENTIAL_ENV[id]) keep.add(v);
    if (id === 'claude' && tc.isolateConsoleProfiles === true) {
      const dir = consoleDirOf(tc, realRoot, name);
      console = { dir, kind: kindOf(dir, realRoot) };
    }
  }
  return {
    name,
    tools,
    ...(console && { console }),
    ...(p.label !== undefined && { label: p.label }),
    keepEnv: [...keep],
  };
}

/** A config.json as a Setup (format 'config-v1'); the Config is kept for configOf. */
export function setupFromConfig(config: Config, root: string, realRoot: string): Setup {
  const profiles: Record<string, ProfileEntry> = {};
  for (const name of Object.keys(config.profiles).sort()) {
    const p = config.profiles[name];
    if (p) profiles[name] = entryOf(name, p, realRoot);
  }
  const setup: Setup = {
    format: 'config-v1',
    root,
    realRoot,
    profiles,
    ...(config.global !== undefined && { global: config.global }),
    trusted: { ...config.trusted },
    rules: { ...config.rules },
    labels: { ...config.labels },
    settings: {
      labelMismatch: config.settings.labelMismatch,
      respectHandSetEnv: config.settings.respectHandSetEnv,
    },
  };
  CONFIGS.set(setup, config);
  return setup;
}

/**
 * The Config a Setup stands for: the one it was read from, else one built from it. An alias can't be said in a
 * config.json: it's left out (a resolve that names it finds no profile).
 */
export function configOf(setup: Setup): Config {
  const kept = CONFIGS.get(setup);
  if (kept) return kept;
  const profiles: Record<string, ProfileConfig> = {};
  for (const [name, e] of Object.entries(setup.profiles)) {
    if (e.aliasOf !== undefined) continue;
    const tools: Partial<Record<ToolId, ToolConfig>> = {};
    let adopted = false;
    for (const id of TOOL_IDS) {
      const tf = e.tools[id];
      if (!tf) continue;
      const tc: ToolConfig = { dir: tf.dir };
      if (tf.kind === 'link') adopted = true;
      if (id === 'claude' && e.console) {
        tc.isolateConsoleProfiles = true;
        tc.consoleDir = e.console.dir;
      }
      tools[id] = tc;
    }
    profiles[name] = {
      tools,
      ...(adopted && { adopted: true }),
      ...(e.label !== undefined && { label: e.label }),
      ...(e.keepEnv.length > 0 && { keepEnv: [...e.keepEnv] }),
    };
  }
  const config: Config = {
    version: 1,
    ...(setup.global !== undefined && { global: setup.global }),
    profiles,
    trusted: { ...setup.trusted },
    rules: { ...setup.rules },
    labels: { ...setup.labels },
    settings: { ...setup.settings },
  };
  CONFIGS.set(setup, config);
  return config;
}

/** The entry a name runs as: the profile itself, or the one an alias names (one step, never a loop). */
export function entryFor(setup: Setup, name: string): ProfileEntry | undefined {
  const e = Object.hasOwn(setup.profiles, name) ? setup.profiles[name] : undefined;
  if (e?.aliasOf === undefined) return e;
  const target = Object.hasOwn(setup.profiles, e.aliasOf) ? setup.profiles[e.aliasOf] : undefined;
  return target?.aliasOf === undefined ? target : undefined;
}

/** The tool's credential variables a profile lets through. */
export function keptCredentials(entry: ProfileEntry, tool: ToolId): string[] {
  return entry.keepEnv.filter((v) => TOOLS[tool].credentialEnv.includes(v));
}
