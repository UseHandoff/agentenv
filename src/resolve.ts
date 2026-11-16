import path from 'node:path';

import { isKnownProfile, loadConfig, profileOf, realRoot, rootFrom, type Config } from './config.js';
import type { Warning } from './errors.js';
import { indexFolders, keysAt, walkSteps } from './folders.js';
import { SYSTEM } from './paths.js';
import { readPin } from './pin.js';
import { TOOLS, type ToolId } from './tools.js';
import type { Env } from './types.js';

export type Source =
  /** AGENTENV_PROFILE (from `agentenv shell`, `exec --profile`, or a parent run). */
  | { kind: 'env' }
  /** CLAUDE_CONFIG_DIR / CODEX_HOME set by hand (not by agentenv's hook): used as-is. */
  | { kind: 'hand-set'; variable: string }
  /** A trusted `.agentenv` file. */
  | { kind: 'pin'; file: string }
  /** A folder rule from config.json. */
  | { kind: 'rule'; folder: string }
  | { kind: 'global' }
  /** Nothing matched: `system`, your normal setup. */
  | { kind: 'default' };

export interface Resolution {
  profile: string;
  source: Source;
  /** The profile's label (work, personal…). */
  label?: string;
  /** The nearest folder label and the folder it was set on. */
  folderLabel?: string;
  labelFolder?: string;
  /** The profile's label differs from the folder's label. */
  mismatch: boolean;
  /** Mismatch with settings.labelMismatch "block" and no AGENTENV_ALLOW_MISMATCH=1. */
  blocked: boolean;
  /** The profile exists (or is `system`). */
  known: boolean;
  warnings: Warning[];
}

/** Profile reported for a hand-set folder variable that matches no profile. */
export const HAND_SET = '(hand-set)';

/**
 * True when the tool's folder variable is set, non-empty, and not a value agentenv's hook exported.
 * The hook marks its exports with AGENTENV_ACTIVE; with that marker, a value is agentenv's own when
 * it is the active profile's folder, or any folder under `<root>/profiles/` (so a value exported
 * before a `rename` or `remove` still counts as agentenv's). `roots`: the agentenv root, spelled
 * as configured and with symlinks resolved.
 */
export function isHandSet(config: Config, tool: ToolId, env: Env, opts: { roots?: readonly string[] } = {}): boolean {
  const value = env[TOOLS[tool].homeVar];
  if (value === undefined || value === '') return false;
  const active = env.AGENTENV_ACTIVE;
  if (active) {
    if (profileOf(config, active)?.tools[tool]?.dir === value) return false;
    for (const r of opts.roots ?? []) if (value.startsWith(path.join(r, 'profiles') + path.sep)) return false;
  }
  return true;
}

/**
 * Which profile applies in `dir`. The first match wins:
 * 1. AGENTENV_PROFILE (except `system`, which loses to a hand-set folder variable: system means
 *    "as if agentenv weren't installed"); 2. a hand-set tool variable (only when `tool` is given);
 * 3. the nearest trusted `.agentenv` file or folder rule, walking up (from the real folder, then
 *    from `dir` as given; letter case ignored on case-insensitive volumes); 4. the global default;
 * 5. `system`.
 */
export async function resolveProfile(
  dir: string,
  opts: { env?: Env; root?: string; tool?: ToolId; config?: Config } = {},
): Promise<Resolution> {
  const env = opts.env ?? process.env;
  const root = rootFrom({ root: opts.root, env });
  const config = opts.config ?? (await loadConfig({ root }));
  const roots = [...new Set([root, await realRoot(root)])];
  const abs = path.resolve(dir);
  const warnings: Warning[] = [];
  let profile: string | undefined;
  let source: Source | undefined;

  const handSet =
    opts.tool !== undefined && config.settings.respectHandSetEnv && isHandSet(config, opts.tool, env, { roots });
  const fromEnv = env.AGENTENV_PROFILE;
  const steps = await walkSteps(abs);
  const cache = new Map<string, boolean>();
  if (fromEnv && !(fromEnv === SYSTEM && handSet)) {
    profile = fromEnv;
    source = { kind: 'env' };
  } else if (handSet && opts.tool) {
    const variable = TOOLS[opts.tool].homeVar;
    const value = env[variable];
    const tool = opts.tool;
    profile = Object.keys(config.profiles).find((n) => config.profiles[n]?.tools[tool]?.dir === value) ?? HAND_SET;
    source = { kind: 'hand-set', variable };
  } else {
    const trusted = await indexFolders(Object.keys(config.trusted), cache);
    const rules = await indexFolders(Object.keys(config.rules), cache);
    for (const { dir: d, quiet } of steps) {
      const pin = await readPin(d);
      if (pin.kind === 'ok') {
        if (keysAt(trusted, d).some((k) => config.trusted[k] === pin.name)) {
          profile = pin.name;
          source = { kind: 'pin', file: pin.file };
          break;
        }
        if (!quiet)
          warnings.push({
            code: 'untrusted-pin',
            message: `ignoring untrusted ${pin.file} (run: agentenv trust ${d})`,
          });
      } else if (pin.kind === 'invalid' && !quiet) {
        warnings.push({ code: 'invalid-pin', message: `ignoring ${pin.file}: ${pin.reason}` });
      }
      const rule = keysAt(rules, d)[0];
      if (rule !== undefined) {
        profile = config.rules[rule];
        source = { kind: 'rule', folder: d };
        break;
      }
    }
    if (profile === undefined) {
      if (config.global !== undefined) {
        profile = config.global;
        source = { kind: 'global' };
      } else {
        profile = SYSTEM;
        source = { kind: 'default' };
      }
    }
  }
  if (profile === undefined || source === undefined) throw new Error('unreachable');

  const res: Resolution = { profile, source, mismatch: false, blocked: false, known: true, warnings };
  if (profile !== HAND_SET && !isKnownProfile(config, profile)) {
    res.known = false;
    warnings.push({ code: 'unknown-profile', message: `unknown profile "${profile}" (see: agentenv list)` });
  }
  const label = profileOf(config, profile)?.label;
  if (label !== undefined) res.label = label;
  const labels = await indexFolders(Object.keys(config.labels), cache);
  for (const { dir: d } of steps) {
    const k = keysAt(labels, d)[0];
    if (k !== undefined) {
      res.folderLabel = config.labels[k];
      res.labelFolder = d;
      break;
    }
  }
  if (
    res.label !== undefined &&
    res.folderLabel !== undefined &&
    res.label !== res.folderLabel &&
    config.settings.labelMismatch !== 'off'
  ) {
    res.mismatch = true;
    res.blocked = config.settings.labelMismatch === 'block' && env.AGENTENV_ALLOW_MISMATCH !== '1';
    warnings.push({ code: 'label-mismatch', message: mismatchMessage(profile, res.label, res.folderLabel, abs) });
  }
  return res;
}

export function mismatchMessage(profile: string, label: string, folderLabel: string, dir: string): string {
  return `profile "${profile}" (${label}) in a folder marked ${folderLabel}: ${dir}`;
}

/** rbenv-style source text: "set by /Users/you/Code/acme/.agentenv". */
export function describeSource(source: Source): string {
  switch (source.kind) {
    case 'env':
      return 'set by AGENTENV_PROFILE';
    case 'hand-set':
      return `hand-set ${source.variable}, used as-is`;
    case 'pin':
      return `set by ${source.file}`;
    case 'rule':
      return `set by a folder rule for ${source.folder}`;
    case 'global':
      return 'set by agentenv global';
    case 'default':
      return 'default: your normal setup';
  }
}
