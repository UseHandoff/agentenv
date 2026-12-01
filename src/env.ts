import path from 'node:path';

import { AgentenvError, EXIT, type Warning } from './errors.ts';
import { statOrUndefined } from './fsutil.ts';
import { SYSTEM } from './paths.ts';
import { isHandSet } from './resolve.ts';
import { entryFor, type Setup, type ToolFolder } from './setup-model.ts';
import { readLayout, realRoot, rootFrom } from './store.ts';
import { managedVars, TOOL_IDS, TOOLS, type ToolId } from './tools.ts';
import type { Env } from './types.ts';

export interface EnvPlan {
  profile: string;
  tools: ToolId[];
  /** Variables set (folder variables, AGENTENV_PROFILE, forced ones). */
  set: Record<string, string>;
  /** Variables removed (never blanked). The full list, whether or not they were present. */
  unset: string[];
  /** Credential variables present in the base environment that this profile lets through. */
  kept: string[];
  /** The resulting environment: base minus `unset`, plus `set`. Never an empty managed variable. */
  env: Record<string, string>;
  warnings: Warning[];
}

/** Where a created profile's folder for `folder` lives: `<root>/profiles/<name>/<folder>`. */
export function createdFolder(root: string, profile: string, folder: string): string {
  return path.join(root, 'profiles', profile, folder);
}

/** "<root>/profiles/": folder variable values under it were set by agentenv (for its real folders). */
export function ownedPrefixes(roots: readonly string[]): string[] {
  return [...new Set(roots.map((r) => path.join(r, 'profiles') + path.sep))];
}

/** The variable a profile's Console folder sets (Claude only). */
export const CONSOLE_VAR = 'ANTHROPIC_CONFIG_DIR';

/** Every value agentenv may export for the Console variable, for the `system` profile to clear. */
export function consoleValues(setup: Setup, root: string): string[] {
  const out = new Set<string>();
  for (const [name, e] of Object.entries(setup.profiles)) {
    if (e.console) out.add(e.console.dir);
    out.add(createdFolder(root, name, 'anthropic'));
  }
  return [...out];
}

/** True when `value` is a Console folder agentenv exported for some profile (or is empty), not one set by hand. */
function ownConsoleValue(setup: Setup, root: string, value: string | undefined): boolean {
  if (value === undefined) return false;
  if (value === '' || ownedPrefixes([root]).some((p) => value.startsWith(p))) return true;
  return consoleValues(setup, root).includes(value);
}

/** Variables that carry agentenv's own state from a shell or a parent run into the tools it starts. */
export const AGENTENV_STATE_ENV: readonly string[] = Object.freeze([
  'AGENTENV_PROFILE',
  'AGENTENV_ACTIVE',
  'AGENTENV_DIR',
  'AGENTENV_PROFILE_OLD',
]);

/**
 * Variables that steer agentenv itself (where its root and hooks are, debug output, letting a label mismatch through,
 * quiet): an app that runs tools through agentenv's library keeps these out of the tools' environment, so a nested
 * `claude` can't be sent to another root or hook.
 */
export const AGENTENV_CONTROL_ENV: readonly string[] = Object.freeze([
  'AGENTENV_ROOT',
  'AGENTENV_HOOK_PATH',
  'AGENTENV_DEBUG',
  'AGENTENV_ALLOW_MISMATCH',
  'AGENTENV_QUIET',
]);

export interface PlanOptions {
  /** The real (symlink-resolved) agentenv root. */
  root: string;
  /**
   * Set AGENTENV_PROFILE so nested agentenv runs know the profile (default true). An app that keeps its own root
   * passes false: the profile name means nothing to your own agentenv, so AGENTENV_PROFILE and AGENTENV_ACTIVE are
   * left out, and your shims see the folder variable as hand-set and use it as-is. Not for `system`.
   */
  announceProfile?: boolean;
}

function unknown(profile: string): AgentenvError {
  return new AgentenvError('unknown-profile', `unknown profile "${profile}"`, {
    exitCode: EXIT.unknownProfile,
    hint: 'see: agentenv profiles',
  });
}

/** The error for an entry that can't be used (a dangling or relative link…): the tool doesn't start (exit 66). */
export function brokenError(profile: string, what: string, why: string): AgentenvError {
  return new AgentenvError('broken-entry', `profile "${profile}"'s ${what} can't be used: ${why}`, {
    exitCode: EXIT.missingFolder,
    hint: 'run: agentenv doctor',
  });
}

/** The environment for `profile` and `tools`, computed without touching the disk. */
export function planEnv(
  setup: Setup,
  profile: string,
  tools: ToolId | readonly ToolId[],
  base: Env,
  opts: PlanOptions,
): EnvPlan {
  const list: ToolId[] = [...new Set(typeof tools === 'string' ? [tools] : tools)];
  const set: Record<string, string> = {};
  const unset = new Set<string>();
  const kept: string[] = [];
  const warnings: Warning[] = [];

  if (profile === SYSTEM) {
    // As if agentenv weren't installed: remove only what agentenv itself exported. A folder
    // variable you set by hand stays, exactly as it would without agentenv.
    const ids = list.length ? list : [...TOOL_IDS];
    const roots = [opts.root];
    for (const id of ids) {
      const t = TOOLS[id];
      if (!(setup.settings.respectHandSetEnv && isHandSet(setup, id, base, { roots }))) unset.add(t.homeVar);
      if (id === 'claude' && ownConsoleValue(setup, opts.root, base[CONSOLE_VAR])) unset.add(CONSOLE_VAR);
    }
    set.AGENTENV_PROFILE = SYSTEM;
  } else {
    if (!Object.hasOwn(setup.profiles, profile)) throw unknown(profile);
    const e = entryFor(setup, profile);
    if (!e) throw brokenError(profile, 'name', 'it stands for a profile that is not there');
    const keep = new Set(e.keepEnv);
    for (const id of list) {
      const t = TOOLS[id];
      const tf: ToolFolder | undefined = e.tools[id];
      if (!tf) {
        throw new AgentenvError('tool-not-in-profile', `profile "${profile}" has no ${t.bin} folder`, {
          exitCode: EXIT.toolNotInProfile,
          hint: `run: agentenv add ${profile} --tools ${id}, or: agentenv link ${profile} --${id} <folder>`,
        });
      }
      if (tf.broken) throw brokenError(profile, `${t.bin} folder`, tf.broken);
      set[t.homeVar] = tf.dir;
      if (id === 'claude' && e.console) {
        if (e.console.broken) throw brokenError(profile, 'Console folder', e.console.broken);
        set[CONSOLE_VAR] = e.console.dir;
      } else if (id === 'claude' && ownConsoleValue(setup, opts.root, base[CONSOLE_VAR])) {
        // Another profile's Console folder (from the hook or a parent run) never reaches this one.
        unset.add(CONSOLE_VAR);
      }
      for (const name of t.credentialEnv) {
        if (keep.has(name)) {
          if (base[name] !== undefined) kept.push(name);
        } else {
          unset.add(name);
        }
      }
      for (const name of t.alwaysUnset) unset.add(name);
      for (const [k, v] of Object.entries(t.forceEnv ?? {})) set[k] = v;
    }
    if (opts.announceProfile === false) {
      for (const name of AGENTENV_STATE_ENV) unset.add(name);
    } else {
      set.AGENTENV_PROFILE = profile;
    }
  }
  for (const k of Object.keys(set)) unset.delete(k);

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !unset.has(k)) env[k] = v;
  Object.assign(env, set);
  for (const id of TOOL_IDS) for (const name of managedVars(TOOLS[id])) if (env[name] === '') delete env[name];
  return { profile, tools: list, set, unset: [...unset], kept, env, warnings };
}

/**
 * The environment to run `tool` (or several tools) in `profile`. `base` defaults to process.env; an app passes its
 * own allow-listed environment. A tool folder that is gone (a real folder deleted, or a link whose folder moved)
 * stops it (exit 66): agentenv never makes another one by itself. (`createMissing` is kept for older callers.)
 */
export async function envFor(
  profile: string,
  tool: ToolId | readonly ToolId[],
  opts: {
    base?: Env;
    root?: string;
    /** Your setup as read with loadSetup (read again when missing). */
    setup?: Setup;
    createMissing?: boolean;
    announceProfile?: boolean;
  } = {},
): Promise<EnvPlan> {
  const base = opts.base ?? process.env;
  const root = rootFrom({ root: opts.root, env: base });
  const rr = await realRoot(root);
  const setup = opts.setup ?? (await readLayout(root));
  const plan = planEnv(setup, profile, tool, base, {
    root: rr,
    ...(opts.announceProfile === undefined ? {} : { announceProfile: opts.announceProfile }),
  });
  if (profile === SYSTEM) return plan;
  for (const id of plan.tools) {
    const dirs = [plan.set[TOOLS[id].homeVar]];
    if (id === 'claude') dirs.push(plan.set[CONSOLE_VAR]);
    for (const dir of dirs) {
      if (dir === undefined) continue;
      const st = await statOrUndefined(dir).catch(() => undefined);
      if (st?.isDirectory()) continue;
      throw new AgentenvError('missing-folder', `profile folder missing: ${dir}`, {
        exitCode: EXIT.missingFolder,
        hint: 'run: agentenv doctor',
      });
    }
  }
  return plan;
}
