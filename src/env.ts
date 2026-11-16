import fs from 'node:fs/promises';
import path from 'node:path';

import { loadConfig, profileOf, realRoot, rootFrom, type Config, type ToolConfig } from './config.js';
import { AgentenvError, EXIT, type Warning } from './errors.js';
import { ensureDir, lstatOrUndefined, writeFileAtomic } from './fsutil.js';
import { isInside, SYSTEM } from './paths.js';
import { isHandSet } from './resolve.js';
import { managedVars, seedFiles, TOOL_IDS, TOOLS, type OptionalVar, type ToolId } from './tools.js';
import type { Env } from './types.js';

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

/** "<root>/profiles/": folder variable values under it were set by agentenv (for created profiles). */
export function ownedPrefixes(roots: readonly string[]): string[] {
  return [...new Set(roots.map((r) => path.join(r, 'profiles') + path.sep))];
}

/**
 * The folder an opt-in variable (ANTHROPIC_CONFIG_DIR) points at: the stored one, else next to the
 * tool folder of a created profile, else `<root>/profiles/<name>/<folder>` (adopted profiles).
 */
export function optionalDirOf(ov: OptionalVar, tc: ToolConfig, root: string, profile: string): string {
  const stored = tc[ov.dirKey];
  if (stored) return stored;
  if (isInside(tc.dir, path.join(root, 'profiles'))) return path.join(path.dirname(tc.dir), ov.folder);
  return createdFolder(root, profile, ov.folder);
}

/** Every value agentenv may export for opt-in variable `ov`, for the `system` profile to clear. */
export function optionalValues(config: Config, id: ToolId, ov: OptionalVar, root: string): string[] {
  const out = new Set<string>();
  for (const [name, p] of Object.entries(config.profiles)) {
    const tc = p.tools[id];
    if (tc) out.add(optionalDirOf(ov, tc, root, name));
    out.add(createdFolder(root, name, ov.folder));
  }
  return [...out];
}

/**
 * The environment for `profile` and `tools`, computed without touching the disk.
 * `root` is the real (symlink-resolved) agentenv root, used for opt-in extra folders.
 */
export function planEnv(
  config: Config,
  profile: string,
  tools: ToolId | readonly ToolId[],
  base: Env,
  opts: { root: string },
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
      if (!(config.settings.respectHandSetEnv && isHandSet(config, id, base, { roots }))) unset.add(t.homeVar);
      for (const ov of t.optionalVars ?? []) {
        const value = base[ov.name];
        const prefix = ownedPrefixes(roots).some((p) => value?.startsWith(p));
        if (value === '' || prefix || optionalValues(config, id, ov, opts.root).includes(value ?? '\0'))
          unset.add(ov.name);
      }
    }
    set.AGENTENV_PROFILE = SYSTEM;
  } else {
    const p = profileOf(config, profile);
    if (!p) {
      throw new AgentenvError('unknown-profile', `unknown profile "${profile}"`, {
        exitCode: EXIT.unknownProfile,
        hint: 'see: agentenv list',
      });
    }
    const keep = new Set(p.keepEnv ?? []);
    for (const id of list) {
      const t = TOOLS[id];
      const tc = p.tools[id];
      if (!tc) {
        throw new AgentenvError('tool-not-in-profile', `profile "${profile}" has no ${t.bin} folder`, {
          exitCode: EXIT.toolNotInProfile,
          hint: `run: agentenv add ${profile} --tools ${id}`,
        });
      }
      set[t.homeVar] = tc.dir;
      for (const ov of t.optionalVars ?? []) {
        if (tc[ov.option]) set[ov.name] = optionalDirOf(ov, tc, opts.root, profile);
      }
      const apiKey = tc.auth === 'api-key';
      for (const name of t.credentialEnv) {
        if (apiKey || keep.has(name)) {
          if (base[name] !== undefined) kept.push(name);
        } else {
          unset.add(name);
        }
      }
      for (const name of t.alwaysUnset) unset.add(name);
      for (const [k, v] of Object.entries(t.forceEnv ?? {})) set[k] = v;
    }
    set.AGENTENV_PROFILE = profile;
  }
  for (const k of Object.keys(set)) unset.delete(k);

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !unset.has(k)) env[k] = v;
  Object.assign(env, set);
  for (const id of TOOL_IDS) for (const name of managedVars(TOOLS[id])) if (env[name] === '') delete env[name];
  return { profile, tools: list, set, unset: [...unset], kept, env, warnings };
}

/**
 * The environment to run `tool` (or several tools) in `profile`.
 * `base` defaults to process.env; Handoff passes its allow-listed environment.
 * Folders agentenv created are re-created (and re-seeded) if they went missing, unless
 * `createMissing` is false; a missing adopted folder is always an error.
 */
export async function envFor(
  profile: string,
  tool: ToolId | readonly ToolId[],
  opts: { base?: Env; root?: string; config?: Config; createMissing?: boolean } = {},
): Promise<EnvPlan> {
  const base = opts.base ?? process.env;
  const root = rootFrom({ root: opts.root, env: base });
  const config = opts.config ?? (await loadConfig({ root }));
  const rr = await realRoot(root);
  const plan = planEnv(config, profile, tool, base, { root: rr });
  if (profile === SYSTEM) return plan;
  for (const id of plan.tools) {
    const t = TOOLS[id];
    const dirs = [plan.set[t.homeVar]];
    for (const ov of t.optionalVars ?? []) dirs.push(plan.set[ov.name]);
    for (const dir of dirs) {
      if (dir === undefined) continue;
      const w = await checkFolder(dir, {
        ours: isInside(dir, path.join(rr, 'profiles')),
        createMissing: opts.createMissing ?? true,
        seed: dir === plan.set[t.homeVar] && isInside(dir, path.join(rr, 'profiles')) ? seedFiles(t, profile) : {},
        profile,
      });
      if (w) plan.warnings.push(w);
    }
  }
  return plan;
}

async function checkFolder(
  dir: string,
  o: { ours: boolean; createMissing: boolean; seed: Record<string, string>; profile: string },
): Promise<Warning | undefined> {
  const st = await lstatOrUndefined(dir);
  if (st?.isDirectory()) return undefined;
  if (st?.isSymbolicLink()) {
    const target = await fs.stat(dir).catch(() => undefined);
    if (target?.isDirectory())
      return { code: 'symlinked-folder', message: `${dir} is a symlink (run: agentenv doctor)` };
  }
  if (st) {
    throw new AgentenvError('not-a-folder', `${dir} is not a folder`, {
      exitCode: EXIT.missingFolder,
      hint: 'run: agentenv doctor',
    });
  }
  if (!o.ours || !o.createMissing) {
    throw new AgentenvError('missing-folder', `profile folder missing: ${dir}`, {
      exitCode: EXIT.missingFolder,
      hint: o.ours ? `run: agentenv add ${o.profile} to re-create it` : 'run: agentenv doctor',
    });
  }
  await ensureDir(dir, 0o700);
  for (const [file, text] of Object.entries(o.seed)) {
    await writeFileAtomic(path.join(dir, file), text, 0o600);
  }
  return { code: 'recreated-folder', message: `re-created missing profile folder ${dir}` };
}
