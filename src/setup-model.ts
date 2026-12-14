/**
 * Your setup as one plain object (`Setup`): the profiles, each tool's folder exactly as the tool gets it, the global
 * profile, approved `.agentenv` files, folder rules, folder labels and settings. Every library function that used to
 * take a `Config` takes a `Setup`; how it's stored on disk is the storage's business, never the caller's.
 *
 * This file only holds the types, lookups by name, and reading an old `config.json` into a Setup (`format:
 * 'config-v1'`). No disk access here.
 */
import path from 'node:path';

import { AgentenvError, EXIT } from './errors.ts';
import type { Config, ProfileConfig, ToolConfig } from './legacy.ts';
import { isInside, SYSTEM } from './paths.ts';
import { CONSOLE_FOLDER, CREDENTIAL_ENV, TOOL_IDS, TOOLS, type ToolId } from './tools.ts';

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

/** A folder this root made for a profile (`<realRoot>/profiles/<name>/<tool>`), not one kept elsewhere. */
function kindOf(dir: string, realRoot: string): EntryKind {
  return isInside(dir, path.join(realRoot, 'profiles')) ? 'real' : 'link';
}

/** The Console folder a config.json profile used (stored, else next to its created Claude folder, else derived). */
export function consoleDirOf(tc: ToolConfig, realRoot: string, name: string): string {
  if (tc.consoleDir) return tc.consoleDir;
  if (isInside(tc.dir, path.join(realRoot, 'profiles'))) return path.join(path.dirname(tc.dir), CONSOLE_FOLDER);
  return path.join(realRoot, 'profiles', name, CONSOLE_FOLDER);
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

/** A config.json as a Setup (format 'config-v1'). */
export function setupFromConfig(config: Config, root: string, realRoot: string): Setup {
  const profiles: Record<string, ProfileEntry> = {};
  for (const name of Object.keys(config.profiles).sort()) {
    const p = config.profiles[name];
    if (p) profiles[name] = entryOf(name, p, realRoot);
  }
  return {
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
}

/** True for `system` and for every name in `profiles/` (aliases and broken entries too). */
export function isKnown(setup: Setup, name: string): boolean {
  return name === SYSTEM || Object.hasOwn(setup.profiles, name);
}

/** The error for a name that isn't a profile (`origin`: what named it). */
export function unknownProfile(name: string, origin?: string): AgentenvError {
  return new AgentenvError('unknown-profile', `unknown profile "${name}"${origin ? ` (${origin})` : ''}`, {
    exitCode: EXIT.unknownProfile,
    hint: 'see: agentenv profiles',
  });
}

export function assertKnown(setup: Setup, name: string): void {
  if (!isKnown(setup, name)) throw unknownProfile(name);
}

/** The entry `profiles/<name>` itself has (an alias is not followed). Safe for names like "constructor". */
export function ownEntry(setup: Setup, name: string): ProfileEntry | undefined {
  return Object.hasOwn(setup.profiles, name) ? setup.profiles[name] : undefined;
}

/** The error for a tool the profile has no folder for. */
export function toolNotInProfile(profile: string, tool: ToolId): AgentenvError {
  return new AgentenvError('tool-not-in-profile', `profile "${profile}" has no ${TOOLS[tool].bin} folder`, {
    exitCode: EXIT.toolNotInProfile,
    hint: `run: agentenv add ${profile} --tools ${tool}, or: agentenv link ${profile} --${tool} <folder>`,
  });
}

/** The entry a name runs as: the profile itself, or the one an alias names (one step, never a loop). */
export function entryFor(setup: Setup, name: string): ProfileEntry | undefined {
  const e = ownEntry(setup, name);
  if (e?.aliasOf === undefined) return e;
  const target = ownEntry(setup, e.aliasOf);
  return target?.aliasOf === undefined ? target : undefined;
}

/** The tool's credential variables a profile lets through. */
export function keptCredentials(entry: ProfileEntry, tool: ToolId): string[] {
  return entry.keepEnv.filter((v) => TOOLS[tool].credentialEnv.includes(v));
}
