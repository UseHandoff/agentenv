import fs from 'node:fs/promises';
import path from 'node:path';

import { AgentenvError, EXIT, type Warning } from './errors.ts';
import { indexFolders, keysAt, walkSteps } from './folders.ts';
import { SYSTEM } from './paths.ts';
import { readPin } from './pin.ts';
import { entryFor, type Setup } from './setup-model.ts';
import { readLayout, realRoot, rootFrom, ROOT_FILES } from './store.ts';
import { TOOLS, type ToolId } from './tools.ts';
import type { Env } from './types.ts';

export type Source =
  /** AGENTENV_PROFILE (from `agentenv shell`, `exec --profile`, or a parent run). */
  | { kind: 'env' }
  /** CLAUDE_CONFIG_DIR / CODEX_HOME set by hand (not by agentenv's hook): used as-is. */
  | { kind: 'hand-set'; variable: string }
  /** An approved `.agentenv` file. */
  | { kind: 'pin'; file: string }
  /** A folder rule. */
  | { kind: 'rule'; folder: string }
  /** The global profile (`<root>/profile`). */
  | { kind: 'global'; file?: string }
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
  /** Mismatch with the label-mismatch setting "block" and no AGENTENV_ALLOW_MISMATCH=1. */
  blocked: boolean;
  /** The profile exists (or is `system`). */
  known: boolean;
  /**
   * Profiles chosen first that have no folder for the tool asked about, so the choice went on to the next source (a
   * profile speaks only for the tools it has). Nearest first.
   */
  passedOver?: Array<{ profile: string; source: Source }>;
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
export function isHandSet(setup: Setup, tool: ToolId, env: Env, opts: { roots?: readonly string[] } = {}): boolean {
  const value = env[TOOLS[tool].homeVar];
  if (value === undefined || value === '') return false;
  const active = env.AGENTENV_ACTIVE;
  if (active) {
    if (entryFor(setup, active)?.tools[tool]?.dir === value) return false;
    for (const r of opts.roots ?? []) if (value.startsWith(path.join(r, 'profiles') + path.sep)) return false;
  }
  return true;
}

/** True for `system` and for every name in `profiles/` (aliases and broken entries too). */
export function isKnown(setup: Setup, name: string): boolean {
  return name === SYSTEM || Object.hasOwn(setup.profiles, name);
}

/**
 * Whether a profile decides `tool`: `system` decides every tool; an unknown name or a broken entry stops the tool
 * (so it "decides" it); a profile decides only the tools it has a folder for.
 */
export function speaksFor(setup: Setup, name: string, tool: ToolId | undefined): boolean {
  if (tool === undefined || name === SYSTEM || name === HAND_SET || !Object.hasOwn(setup.profiles, name)) return true;
  const e = entryFor(setup, name);
  if (!e) return true;
  return e.tools[tool] !== undefined;
}

/**
 * The folder to start from: AGENTENV_DIR (relative: from `dir`) or `dir`. AGENTENV_DIR that isn't a folder stops
 * (exit 64), like rbenv's RBENV_DIR.
 */
export async function startDir(dir: string, env: Env): Promise<string> {
  const abs = path.resolve(dir);
  const d = env.AGENTENV_DIR;
  if (d === undefined || d === '') return abs;
  const start = path.resolve(abs, d);
  const st = await fs.stat(start).catch(() => undefined);
  if (!st?.isDirectory())
    throw new AgentenvError('bad-dir', `AGENTENV_DIR is not a folder: ${start}`, { exitCode: EXIT.unknownProfile });
  return start;
}

/**
 * Which profile applies in `dir`. The first match wins:
 * 1. AGENTENV_PROFILE (except `system`, which loses to a hand-set folder variable: system means
 *    "as if agentenv weren't installed"); 2. a hand-set tool variable (only when `tool` is given);
 * 3. the nearest approved `.agentenv` file or folder rule, walking up (from the real folder, then
 *    from `dir` as given; letter case ignored on case-insensitive volumes), from AGENTENV_DIR when set;
 * 4. the global profile; 5. `system`.
 * With `tool`, a profile that has no folder for it doesn't decide it: the choice goes on to the next source.
 */
export async function resolveProfile(
  dir: string,
  opts: {
    env?: Env;
    root?: string;
    tool?: ToolId;
    /** Your setup as read with loadSetup (read again when missing). */
    setup?: Setup;
  } = {},
): Promise<Resolution> {
  const env = opts.env ?? process.env;
  const root = rootFrom({ root: opts.root, env });
  const rr = await realRoot(root);
  const setup = opts.setup ?? (await readLayout(root));
  const roots = [...new Set([root, rr])];
  const abs = await startDir(dir, env);
  const warnings: Warning[] = [];
  const passedOver: Array<{ profile: string; source: Source }> = [];
  let profile: string | undefined;
  let source: Source | undefined;
  const take = (name: string, src: Source): boolean => {
    if (speaksFor(setup, name, opts.tool)) {
      profile = name;
      source = src;
      return true;
    }
    passedOver.push({ profile: name, source: src });
    return false;
  };

  const handSet =
    opts.tool !== undefined && setup.settings.respectHandSetEnv && isHandSet(setup, opts.tool, env, { roots });
  const fromEnv = env.AGENTENV_PROFILE;
  const steps = await walkSteps(abs);
  const cache = new Map<string, boolean>();
  if (fromEnv && !(fromEnv === SYSTEM && handSet) && take(fromEnv, { kind: 'env' })) {
    // chosen by AGENTENV_PROFILE
  } else if (handSet && opts.tool) {
    const variable = TOOLS[opts.tool].homeVar;
    const value = env[variable];
    const tool = opts.tool;
    profile =
      Object.keys(setup.profiles).find(
        (n) => setup.profiles[n]?.aliasOf === undefined && setup.profiles[n]?.tools[tool]?.dir === value,
      ) ?? HAND_SET;
    source = { kind: 'hand-set', variable };
  } else {
    const trusted = await indexFolders(Object.keys(setup.trusted), cache);
    const rules = await indexFolders(Object.keys(setup.rules), cache);
    walk: for (const { dir: d, quiet } of steps) {
      const pin = await readPin(d);
      if (pin.kind === 'ok') {
        if (keysAt(trusted, d).some((k) => setup.trusted[k] === pin.name)) {
          if (take(pin.name, { kind: 'pin', file: pin.file })) break walk;
        } else if (!quiet)
          warnings.push({
            code: 'untrusted-pin',
            message: `ignoring ${pin.file} until you approve it: agentenv trust ${d}`,
          });
      } else if (pin.kind === 'invalid' && !quiet) {
        warnings.push({ code: 'invalid-pin', message: `ignoring ${pin.file}: ${pin.reason}` });
      }
      const rule = keysAt(rules, d)[0];
      if (rule !== undefined && take(setup.rules[rule] as string, { kind: 'rule', folder: d })) break walk;
    }
    if (profile === undefined) {
      const fromGlobal =
        setup.global !== undefined && take(setup.global, { kind: 'global', file: path.join(root, ROOT_FILES.global) });
      if (!fromGlobal) {
        profile = SYSTEM;
        source = { kind: 'default' };
      }
    }
  }
  if (profile === undefined || source === undefined) throw new Error('unreachable');

  const res: Resolution = { profile, source, mismatch: false, blocked: false, known: true, warnings };
  if (passedOver.length) res.passedOver = passedOver;
  if (profile !== HAND_SET && !isKnown(setup, profile)) {
    res.known = false;
    warnings.push({
      code: 'unknown-profile',
      message: `unknown profile "${profile}" (${describeSource(source)}; see: agentenv profiles)`,
    });
  }
  const label = entryFor(setup, profile)?.label;
  if (label !== undefined) res.label = label;
  const labels = await indexFolders(Object.keys(setup.labels), cache);
  for (const { dir: d } of steps) {
    const k = keysAt(labels, d)[0];
    if (k !== undefined) {
      res.folderLabel = setup.labels[k];
      res.labelFolder = d;
      break;
    }
  }
  if (
    res.label !== undefined &&
    res.folderLabel !== undefined &&
    res.label !== res.folderLabel &&
    setup.settings.labelMismatch !== 'off'
  ) {
    res.mismatch = true;
    res.blocked = setup.settings.labelMismatch === 'block' && env.AGENTENV_ALLOW_MISMATCH !== '1';
    warnings.push({ code: 'label-mismatch', message: mismatchMessage(profile, res.label, res.folderLabel, abs) });
  }
  return res;
}

export function mismatchMessage(profile: string, label: string, folderLabel: string, dir: string): string {
  return `profile "${profile}" (${label}) in a folder marked ${folderLabel}: ${dir}`;
}

/** rbenv-style origin text: "set by /Users/you/Code/acme/.agentenv". */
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
      return source.file ? `set by ${source.file}` : 'set by agentenv global';
    case 'default':
      return 'default: your normal setup';
  }
}
