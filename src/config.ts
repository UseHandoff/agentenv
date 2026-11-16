import fs from 'node:fs/promises';
import path from 'node:path';

import { AgentenvError, EXIT } from './errors.js';
import { ensureDir, readTextOrUndefined, statOrUndefined, writeFileAtomic } from './fsutil.js';
import { defaultRoot, isShellSafePath, isValidName, SYSTEM } from './paths.js';
import { isToolId, type ToolId } from './tools.js';
import type { Env } from './types.js';

export interface ToolConfig {
  /** The folder the tool's variable points at. Stored exactly; this string is the login's identity. */
  dir: string;
  /** "plan" (default) removes credential variables; "api-key" lets the tool's own ones through. */
  auth?: 'plan' | 'api-key';
  /** Claude only, opt-in: also set ANTHROPIC_CONFIG_DIR to the profile's own "anthropic" folder. */
  isolateConsoleProfiles?: boolean;
  /** Claude only: that folder, stored once it is first needed so `rename` never moves it. */
  consoleDir?: string;
}

export interface ProfileConfig {
  label?: string;
  /** Folders were registered in place with `adopt`; agentenv never writes inside them. */
  adopted?: boolean;
  tools: Partial<Record<ToolId, ToolConfig>>;
  /** Credential variables this profile lets through. */
  keepEnv?: string[];
}

export interface Settings {
  labelMismatch: 'warn' | 'block' | 'off';
  respectHandSetEnv: boolean;
}

export interface Config {
  version: 1;
  global?: string;
  profiles: Record<string, ProfileConfig>;
  /** `.agentenv` files you wrote or approved: folder -> profile name. */
  trusted: Record<string, string>;
  /** Folder rules that need no file in the folder: folder -> profile name. */
  rules: Record<string, string>;
  /** What kind of work a folder tree holds: folder -> label. */
  labels: Record<string, string>;
  settings: Settings;
}

export const CONFIG_FILE = 'config.json';

export function emptyConfig(): Config {
  return {
    version: 1,
    profiles: {},
    trusted: {},
    rules: {},
    labels: {},
    settings: { labelMismatch: 'warn', respectHandSetEnv: true },
  };
}

export function own<T>(obj: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

export function profileOf(config: Config, name: string): ProfileConfig | undefined {
  return own(config.profiles, name);
}

export function profileNames(config: Config): string[] {
  return Object.keys(config.profiles).sort();
}

/** True for `system` and for profiles in the config. */
export function isKnownProfile(config: Config, name: string): boolean {
  return name === SYSTEM || profileOf(config, name) !== undefined;
}

export function configPath(root: string): string {
  return path.join(root, CONFIG_FILE);
}

export function rootFrom(opts: { root?: string | undefined; env?: Env | undefined } = {}): string {
  return opts.root ?? defaultRoot(opts.env ?? process.env);
}

function bad(file: string, what: string): AgentenvError {
  return new AgentenvError('bad-config', `${file}: ${what}`, {
    exitCode: EXIT.usage,
    hint: 'fix the file by hand, or move it away and run "agentenv init"',
  });
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function stringMap(value: unknown, file: string, field: string, check: (k: string, v: string) => void) {
  if (value === undefined) return {};
  if (!isObject(value)) throw bad(file, `"${field}" must be an object`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string') throw bad(file, `"${field}.${k}" must be a string`);
    check(k, v);
    out[k] = v;
  }
  return out;
}

/** Parses and validates config.json text. Unknown top-level keys are kept out; bad values are errors. */
export function parseConfig(text: string, file = CONFIG_FILE): Config {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw bad(file, `not valid JSON (${(e as Error).message})`);
  }
  if (!isObject(raw)) throw bad(file, 'must be a JSON object');
  if (raw.version !== 1)
    throw bad(file, `unsupported "version" ${JSON.stringify(raw.version)} (this agentenv reads 1)`);

  const config = emptyConfig();
  const folderKey = (field: string) => (k: string) => {
    if (!isShellSafePath(k)) throw bad(file, `"${field}" key ${JSON.stringify(k)} must be an absolute folder path`);
  };
  const profileValue = (field: string) => (k: string, v: string) => {
    if (!isValidName(v)) throw bad(file, `"${field}.${k}" is not a valid profile name`);
  };

  if (raw.profiles !== undefined) {
    if (!isObject(raw.profiles)) throw bad(file, '"profiles" must be an object');
    for (const [name, p] of Object.entries(raw.profiles)) {
      if (!isValidName(name) || name === SYSTEM) throw bad(file, `invalid profile name ${JSON.stringify(name)}`);
      if (!isObject(p)) throw bad(file, `profile "${name}" must be an object`);
      const profile: ProfileConfig = { tools: {} };
      if (p.label !== undefined) {
        if (typeof p.label !== 'string' || !isValidName(p.label)) throw bad(file, `profile "${name}": invalid label`);
        profile.label = p.label;
      }
      if (p.adopted !== undefined) {
        if (typeof p.adopted !== 'boolean') throw bad(file, `profile "${name}": "adopted" must be true or false`);
        profile.adopted = p.adopted;
      }
      if (p.keepEnv !== undefined) {
        if (
          !Array.isArray(p.keepEnv) ||
          !p.keepEnv.every((v) => typeof v === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v))
        )
          throw bad(file, `profile "${name}": "keepEnv" must be a list of variable names`);
        profile.keepEnv = p.keepEnv as string[];
      }
      const tools = p.tools ?? {};
      if (!isObject(tools)) throw bad(file, `profile "${name}": "tools" must be an object`);
      for (const [id, t] of Object.entries(tools)) {
        if (!isToolId(id)) throw bad(file, `profile "${name}": unknown tool "${id}" (known: claude, codex)`);
        if (!isObject(t) || typeof t.dir !== 'string' || !isShellSafePath(t.dir))
          throw bad(file, `profile "${name}": tools.${id}.dir must be an absolute folder path`);
        const tc: ToolConfig = { dir: t.dir };
        if (t.auth !== undefined) {
          if (t.auth !== 'plan' && t.auth !== 'api-key')
            throw bad(file, `profile "${name}": tools.${id}.auth must be "plan" or "api-key"`);
          tc.auth = t.auth;
        }
        if (t.isolateConsoleProfiles !== undefined) {
          if (typeof t.isolateConsoleProfiles !== 'boolean')
            throw bad(file, `profile "${name}": tools.${id}.isolateConsoleProfiles must be true or false`);
          tc.isolateConsoleProfiles = t.isolateConsoleProfiles;
        }
        if (t.consoleDir !== undefined) {
          if (typeof t.consoleDir !== 'string' || !isShellSafePath(t.consoleDir))
            throw bad(file, `profile "${name}": tools.${id}.consoleDir must be an absolute folder path`);
          tc.consoleDir = t.consoleDir;
        }
        profile.tools[id] = tc;
      }
      config.profiles[name] = profile;
    }
  }

  if (raw.global !== undefined) {
    if (typeof raw.global !== 'string' || !isValidName(raw.global))
      throw bad(file, '"global" is not a valid profile name');
    if (raw.global !== SYSTEM) config.global = raw.global;
  }
  config.trusted = stringMap(raw.trusted, file, 'trusted', (k, v) => {
    folderKey('trusted')(k);
    profileValue('trusted')(k, v);
  });
  config.rules = stringMap(raw.rules, file, 'rules', (k, v) => {
    folderKey('rules')(k);
    profileValue('rules')(k, v);
  });
  config.labels = stringMap(raw.labels, file, 'labels', (k, v) => {
    folderKey('labels')(k);
    if (!isValidName(v)) throw bad(file, `"labels.${k}" is not a valid label`);
  });

  if (raw.settings !== undefined) {
    if (!isObject(raw.settings)) throw bad(file, '"settings" must be an object');
    const s = raw.settings;
    if (s.labelMismatch !== undefined) {
      if (s.labelMismatch !== 'warn' && s.labelMismatch !== 'block' && s.labelMismatch !== 'off')
        throw bad(file, '"settings.labelMismatch" must be "warn", "block" or "off"');
      config.settings.labelMismatch = s.labelMismatch;
    }
    if (s.respectHandSetEnv !== undefined) {
      if (typeof s.respectHandSetEnv !== 'boolean')
        throw bad(file, '"settings.respectHandSetEnv" must be true or false');
      config.settings.respectHandSetEnv = s.respectHandSetEnv;
    }
  }
  return config;
}

export function serializeConfig(config: Config): string {
  const sorted = (m: Record<string, string>) =>
    Object.fromEntries(Object.entries(m).sort(([a], [b]) => (a < b ? -1 : 1)));
  const out: Record<string, unknown> = { version: 1 };
  if (config.global !== undefined) out.global = config.global;
  out.profiles = Object.fromEntries(
    profileNames(config).map((n) => {
      const p = config.profiles[n] as ProfileConfig;
      const ordered: Record<string, unknown> = {};
      if (p.label !== undefined) ordered.label = p.label;
      if (p.adopted !== undefined) ordered.adopted = p.adopted;
      ordered.tools = Object.fromEntries(Object.entries(p.tools).sort(([a], [b]) => (a < b ? -1 : 1)));
      if (p.keepEnv !== undefined) ordered.keepEnv = p.keepEnv;
      return [n, ordered];
    }),
  );
  out.trusted = sorted(config.trusted);
  out.rules = sorted(config.rules);
  out.labels = sorted(config.labels);
  out.settings = config.settings;
  return JSON.stringify(out, null, 2) + '\n';
}

/** Reads `<root>/config.json`. A missing file gives an empty config (nothing is written). */
export async function readConfig(root: string): Promise<{ config: Config; exists: boolean }> {
  const file = configPath(root);
  const text = await readTextOrUndefined(file);
  if (text === undefined) return { config: emptyConfig(), exists: false };
  return { config: parseConfig(text, file), exists: true };
}

export async function loadConfig(opts: { root?: string; env?: Env } = {}): Promise<Config> {
  return (await readConfig(rootFrom(opts))).config;
}

/** Writes config.json atomically (mode 0600), creating the root (mode 0700) if needed. */
export async function saveConfig(root: string, config: Config): Promise<void> {
  await ensureRoot(root);
  await writeFileAtomic(configPath(root), serializeConfig(config), 0o600);
}

/** Creates the root (mode 0700) unless it exists. A symlink to a folder (dotfiles setups) is fine. */
export async function ensureRoot(root: string): Promise<void> {
  if ((await statOrUndefined(root))?.isDirectory()) return;
  await ensureDir(root, 0o700);
}

/** The root with symlinks resolved; created folders are spelled under it. */
export async function realRoot(root: string): Promise<string> {
  try {
    return (await fs.realpath(root)).normalize('NFC');
  } catch {
    return root.normalize('NFC');
  }
}
