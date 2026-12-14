/**
 * The old storage: one `config.json` (format version 1). agentenv now keeps its setup as folders and plain files
 * (store.ts); this file reads an old `config.json` exactly as before, read-only, so an old setup keeps working until
 * its first change moves it to folders (migrate.ts). Nothing here writes a file.
 */
import { AgentenvError, EXIT } from './errors.ts';
import { isShellSafePath, isValidName, SYSTEM } from './paths.ts';
import { isToolId, type ToolId } from './tools.ts';

export interface ToolConfig {
  /** The folder the tool's variable points at. Stored exactly; this string is the login's identity. */
  dir: string;
  /** "plan" (default) removes credential variables; "api-key" lets the tool's own ones through. */
  auth?: 'plan' | 'api-key';
  /** Claude only, opt-in: also set ANTHROPIC_CONFIG_DIR to the profile's own "anthropic" folder. */
  isolateConsoleProfiles?: boolean;
  /** Claude only: that folder, stored once it is first needed so `rename` never moves it. */
  consoleDir?: string;
  /** Keys this agentenv doesn't know (written by a newer one or by hand): only reported by the migration. */
  extra?: Record<string, unknown>;
}

export interface ProfileConfig {
  label?: string;
  /** Folders were registered in place with `adopt`; agentenv never writes inside them. */
  adopted?: boolean;
  tools: Partial<Record<ToolId, ToolConfig>>;
  /** Credential variables this profile lets through. */
  keepEnv?: string[];
  /** Keys this agentenv doesn't know: only reported by the migration. */
  extra?: Record<string, unknown>;
}

export interface Settings {
  labelMismatch: 'warn' | 'block' | 'off';
  respectHandSetEnv: boolean;
  /** Keys this agentenv doesn't know: only reported by the migration. */
  extra?: Record<string, unknown>;
}

/** An old config.json, as parsed. */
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
  /** Top-level keys this agentenv doesn't know (written by a newer one, or by another app): only reported by the migration. */
  extra?: Record<string, unknown>;
}

/** The only config.json format with profiles in it. A folder-layout root keeps a stub with a higher version. */
export const CONFIG_VERSION = 1;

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

function bad(file: string, what: string): AgentenvError {
  return new AgentenvError('bad-config', `${file}: ${what}`, {
    exitCode: EXIT.usage,
    hint: 'fix the file by hand, or move it away and run "agentenv init"',
  });
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The keys of `raw` not in `known`, or undefined when there are none. */
function unknownKeys(raw: Record<string, unknown>, known: readonly string[]): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) if (!known.includes(k)) out[k] = v;
  return Object.keys(out).length ? out : undefined;
}

const TOP_KEYS = ['version', 'global', 'profiles', 'trusted', 'rules', 'labels', 'settings'] as const;
const PROFILE_KEYS = ['label', 'adopted', 'tools', 'keepEnv'] as const;
const TOOL_KEYS = ['dir', 'auth', 'isolateConsoleProfiles', 'consoleDir'] as const;
const SETTINGS_KEYS = ['labelMismatch', 'respectHandSetEnv'] as const;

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

/**
 * Parses and validates config.json text. Keys this agentenv doesn't know are kept in `extra` (top level, per profile,
 * per tool, settings), so the migration can say they stay only in the backup; bad values are errors. A file from a
 * newer agentenv (a higher `version`) is refused ('newer-config'), so it is never read wrongly or written over.
 */
export function parseConfig(text: string, file = CONFIG_FILE): Config {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw bad(file, `not valid JSON (${(e as Error).message})`);
  }
  if (!isObject(raw)) throw bad(file, 'must be a JSON object');
  if (typeof raw.version === 'number' && Number.isInteger(raw.version) && raw.version > CONFIG_VERSION)
    throw new AgentenvError(
      'newer-config',
      `${file}: made by a newer agentenv ("version" ${raw.version}; this one reads ${CONFIG_VERSION})`,
      { exitCode: EXIT.usage, hint: 'update agentenv; this one never writes over a newer file' },
    );
  if (raw.version !== CONFIG_VERSION)
    throw bad(file, `unsupported "version" ${JSON.stringify(raw.version)} (this agentenv reads ${CONFIG_VERSION})`);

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
      const profileExtra = unknownKeys(p, PROFILE_KEYS);
      if (profileExtra) profile.extra = profileExtra;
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
        const toolExtra = unknownKeys(t, TOOL_KEYS);
        if (toolExtra) tc.extra = toolExtra;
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
    const settingsExtra = unknownKeys(s, SETTINGS_KEYS);
    if (settingsExtra) config.settings.extra = settingsExtra;
  }
  const extra = unknownKeys(raw, TOP_KEYS);
  if (extra) config.extra = extra;
  return config;
}
