import fs from 'node:fs/promises';
import path from 'node:path';

import {
  ensureRoot,
  own,
  profileOf,
  readConfig,
  realRoot,
  rootFrom,
  saveConfig,
  type Config,
  type ProfileConfig,
  type ToolConfig,
} from './config.js';
import { optionalDirOf } from './env.js';
import { AgentenvError, EXIT, type Warning } from './errors.js';
import { ensureDir, lstatOrUndefined, readTextOrUndefined, realpathOrSelf, writeFileAtomic } from './fsutil.js';
import { assertLabel, assertProfileName, assertShellSafePath, checkAdoptedPath, homeFrom, isInside } from './paths.js';
import { managedVars, seedFiles, TOOL_IDS, TOOLS, type ToolId } from './tools.js';
import type { Env } from './types.js';

export interface Profile {
  name: string;
  label?: string;
  adopted: boolean;
  tools: Partial<Record<ToolId, ToolConfig>>;
  keepEnv?: string[];
}

export interface ProfileChange {
  profile: Profile;
  config: Config;
  /** Folders created by this call. */
  created: string[];
  warnings: Warning[];
}

export function toProfile(name: string, p: ProfileConfig): Profile {
  const out: Profile = { name, adopted: p.adopted === true, tools: { ...p.tools } };
  if (p.label !== undefined) out.label = p.label;
  if (p.keepEnv !== undefined) out.keepEnv = [...p.keepEnv];
  return out;
}

/** Every folder registered to a profile other than `except`: tool folders and opt-in ones. */
async function foldersInUse(
  config: Config,
  except: string,
  root: string,
): Promise<Array<{ profile: string; dir: string; real: string }>> {
  const out: Array<{ profile: string; dir: string; real: string }> = [];
  for (const [name, p] of Object.entries(config.profiles)) {
    if (name === except) continue;
    for (const id of TOOL_IDS) {
      const tc = p.tools[id];
      if (!tc) continue;
      const dirs = [tc.dir];
      for (const ov of TOOLS[id].optionalVars ?? [])
        if (tc[ov.option] || tc[ov.dirKey] !== undefined) dirs.push(optionalDirOf(ov, tc, root, name));
      for (const dir of dirs) out.push({ profile: name, dir, real: await realpathOrSelf(dir) });
    }
  }
  return out;
}

/** The profile (other than `except`) whose folders are in, or hold, `base`. */
async function ownerOf(base: string, inUse: Awaited<ReturnType<typeof foldersInUse>>): Promise<string | undefined> {
  const real = await realpathOrSelf(base);
  for (const u of inUse) {
    for (const [a, b] of [
      [u.dir, base],
      [u.real, real],
    ] as const) {
      if (isInside(a, b) || isInside(b, a)) return u.profile;
    }
  }
  return undefined;
}

/**
 * Creates a profile (or adds tools to one): `<root>/profiles/<name>/<tool>/`, mode 0700.
 * New Codex folders get a config.toml that keeps sign-ins in the folder. Nothing outside the root is written.
 * Two profiles never share a folder: when `<root>/profiles/<name>/` belongs to another profile
 * (after a `rename`, say), the new folders go in `<root>/profiles/<name>-2/` and so on.
 */
export async function createProfile(
  name: string,
  opts: { root?: string; env?: Env; label?: string; tools?: readonly ToolId[] } = {},
): Promise<ProfileChange> {
  assertProfileName(name);
  if (opts.label !== undefined) assertLabel(opts.label);
  const root = rootFrom(opts);
  await ensureRoot(root);
  const rr = await realRoot(root);
  const { config } = await readConfig(root);
  const warnings: Warning[] = [];
  const created: string[] = [];
  const existing = profileOf(config, name);
  const profile: ProfileConfig = existing ?? { tools: {} };
  if (opts.label !== undefined) profile.label = opts.label;
  const tools = opts.tools && opts.tools.length > 0 ? opts.tools : TOOL_IDS;
  const profilesDir = path.join(rr, 'profiles');
  const inUse = await foldersInUse(config, name, rr);

  // The folder that holds this profile's created tool folders.
  let base: string | undefined;
  for (const id of TOOL_IDS) {
    const dir = profile.tools[id]?.dir;
    if (dir && isInside(dir, profilesDir) && path.dirname(path.dirname(dir)) === profilesDir) base = path.dirname(dir);
  }
  if (base === undefined) {
    base = path.join(profilesDir, name);
    const owner = await ownerOf(base, inUse);
    if (owner !== undefined) {
      let n = 2;
      while (
        (await lstatOrUndefined(path.join(profilesDir, `${name}-${n}`))) ||
        (await ownerOf(path.join(profilesDir, `${name}-${n}`), inUse))
      )
        n++;
      const fresh = path.join(profilesDir, `${name}-${n}`);
      warnings.push({
        code: 'folder-taken',
        message: `${base} belongs to profile "${owner}" (a renamed profile keeps its folders), so "${name}" gets ${fresh}`,
      });
      base = fresh;
    }
  }

  for (const id of tools) {
    const t = TOOLS[id];
    const current = profile.tools[id];
    const dir = current?.dir ?? path.join(base, t.folder);
    assertShellSafePath(dir, `the ${t.bin} folder`);
    const ours = isInside(dir, profilesDir);
    if (current && !ours) continue; // adopted folder: never written to
    if (!current) {
      const owner = await ownerOf(dir, inUse);
      if (owner !== undefined) {
        throw new AgentenvError('folder-in-use', `profile "${owner}" already uses ${dir}`, {
          exitCode: EXIT.usage,
          hint: 'two profiles never share a folder; use another name',
        });
      }
    }
    const st = await lstatOrUndefined(dir);
    if (st?.isSymbolicLink()) {
      throw new AgentenvError('symlinked-folder', `${dir} is a symlink; profile folders can't be symlinks`, {
        exitCode: EXIT.usage,
      });
    }
    if (st && !st.isDirectory()) throw new AgentenvError('not-a-folder', `${dir} exists and is not a folder`);
    if (!current && st) {
      warnings.push({
        code: 'reused-folder',
        message: `${dir} already exists and belongs to no profile (left by a removed one?). "${name}" uses it now, with any ${t.name} login still in it; to start fresh, run "agentenv remove ${name}", delete the folder, and add it again`,
      });
    }
    await ensureDir(profilesDir, 0o700);
    await ensureDir(path.dirname(dir), 0o700);
    if (await ensureDir(dir, 0o700)) {
      created.push(dir);
      for (const [file, text] of Object.entries(seedFiles(t, name))) {
        await writeFileAtomic(path.join(dir, file), text, 0o600);
      }
    }
    if (!current) {
      const tc: ToolConfig = { dir };
      profile.tools[id] = tc;
    }
  }
  config.profiles[name] = profile;
  await saveConfig(root, config);
  return { profile: toProfile(name, profile), config, created, warnings };
}

/** The folders your normal setup uses, for warnings. */
export function systemFolders(env: Env): Record<ToolId, string> {
  const home = homeFrom(env);
  return { claude: path.join(home, '.claude'), codex: path.join(home, '.codex') };
}

/**
 * Registers folders you already use, in place and spelled exactly as given. Never moves, copies
 * or writes inside them.
 */
export async function adoptProfile(
  name: string,
  dirs: Partial<Record<ToolId, string>>,
  opts: { root?: string; env?: Env; label?: string } = {},
): Promise<ProfileChange> {
  assertProfileName(name);
  if (opts.label !== undefined) assertLabel(opts.label);
  const entries = Object.entries(dirs).filter((e): e is [ToolId, string] => e[1] !== undefined);
  if (entries.length === 0) {
    throw new AgentenvError('usage', 'give at least one folder, for example --claude /Users/you/.claude-work', {
      exitCode: EXIT.usage,
    });
  }
  const env = opts.env ?? process.env;
  const root = rootFrom({ root: opts.root, env });
  const { config } = await readConfig(root);
  const warnings: Warning[] = [];
  const profile: ProfileConfig = profileOf(config, name) ?? { tools: {} };
  const sys = systemFolders(env);

  for (const [id, dir] of entries) {
    const t = TOOLS[id];
    const check = checkAdoptedPath(dir);
    if (check.errors.length) {
      throw new AgentenvError('bad-path', `--${id} ${JSON.stringify(dir)}: ${check.errors.join('; ')}`, {
        exitCode: EXIT.usage,
      });
    }
    for (const w of check.warnings) warnings.push({ code: 'adopt-path', message: `--${id} ${dir}: ${w}` });
    const st = await fs.stat(dir).catch(() => undefined);
    if (!st?.isDirectory()) {
      throw new AgentenvError(
        'missing-folder',
        `--${id} ${dir}: no such folder (adopt registers folders you already use)`,
        {
          exitCode: EXIT.missingFolder,
          hint: `to make a new one, run: agentenv add ${name} --tools ${id}`,
        },
      );
    }
    const lst = await fs.lstat(dir.length > 1 ? dir.replace(/[\\/]+$/, '') : dir);
    const real = await realpathOrSelf(dir);
    if (lst.isSymbolicLink()) {
      warnings.push({ code: 'adopt-symlink', message: `--${id} ${dir} is a symlink to ${real}; kept as given` });
    }
    const current = profile.tools[id];
    if (current && current.dir !== dir) {
      throw new AgentenvError('tool-exists', `profile "${name}" already has a ${t.bin} folder: ${current.dir}`, {
        exitCode: EXIT.usage,
        hint: `remove the profile first (agentenv remove ${name}) or use another name`,
      });
    }
    for (const [other, p] of Object.entries(config.profiles)) {
      const tc = p.tools[id];
      if (!tc || other === name) continue;
      if (tc.dir === dir) {
        throw new AgentenvError('folder-in-use', `profile "${other}" already uses ${dir}`, { exitCode: EXIT.usage });
      }
      if ((await realpathOrSelf(tc.dir)) === real) {
        warnings.push({
          code: 'same-folder',
          message: `profile "${other}" uses the same folder spelled ${tc.dir}: that is a different login over the same files`,
        });
      }
    }
    if ((await realpathOrSelf(sys[id])) === real) {
      throw new AgentenvError(
        'system-folder',
        `--${id} ${dir} is your normal ${t.name} folder: agentenv doesn't adopt it`,
        {
          exitCode: EXIT.usage,
          hint: 'your normal setup already is the "system" profile (for example: agentenv local system, or agentenv global system)',
        },
      );
    }
    profile.tools[id] = { dir };
  }
  profile.adopted = true;
  config.profiles[name] = profile;
  await saveConfig(root, config);
  return { profile: toProfile(name, profile), config, created: [], warnings };
}

export interface RemoveResult {
  config: Config;
  profile: Profile;
  trustRemoved: string[];
  rulesRemoved: string[];
  wasGlobal: boolean;
}

/** Unregisters a profile from the config. Deletes nothing on disk. */
export function removeProfile(config: Config, name: string): RemoveResult {
  const p = profileOf(config, name);
  if (!p) throw new AgentenvError('unknown-profile', `unknown profile "${name}"`, { exitCode: EXIT.unknownProfile });
  const profile = toProfile(name, p);
  delete config.profiles[name];
  const trustRemoved = Object.keys(config.trusted).filter((d) => config.trusted[d] === name);
  for (const d of trustRemoved) delete config.trusted[d];
  const rulesRemoved = Object.keys(config.rules).filter((d) => config.rules[d] === name);
  for (const d of rulesRemoved) delete config.rules[d];
  const wasGlobal = config.global === name;
  if (wasGlobal) delete config.global;
  return { config, profile, trustRemoved, rulesRemoved, wasGlobal };
}

/**
 * Renames a profile in the config. Folders stay where they are: with `realRoot`, opt-in folders
 * that were computed from the name (ANTHROPIC_CONFIG_DIR of an adopted profile) are stored first,
 * so they don't move. Returns the trusted `.agentenv` folders that name the old profile; the
 * CLI rewrites the files agentenv wrote there.
 */
export function renameProfile(
  config: Config,
  from: string,
  to: string,
  opts: { realRoot?: string } = {},
): { config: Config; pinFolders: string[] } {
  assertProfileName(to);
  const p = profileOf(config, from);
  if (!p) throw new AgentenvError('unknown-profile', `unknown profile "${from}"`, { exitCode: EXIT.unknownProfile });
  if (own(config.profiles, to)) {
    throw new AgentenvError('exists', `profile "${to}" already exists`, { exitCode: EXIT.usage });
  }
  if (opts.realRoot !== undefined) {
    for (const id of TOOL_IDS) {
      const tc = p.tools[id];
      if (!tc) continue;
      for (const ov of TOOLS[id].optionalVars ?? []) {
        if (tc[ov.option] && tc[ov.dirKey] === undefined) tc[ov.dirKey] = optionalDirOf(ov, tc, opts.realRoot, from);
      }
    }
  }
  const renamed: Record<string, ProfileConfig> = {};
  for (const [n, v] of Object.entries(config.profiles)) renamed[n === from ? to : n] = v;
  config.profiles = renamed;
  for (const d of Object.keys(config.rules)) if (config.rules[d] === from) config.rules[d] = to;
  if (config.global === from) config.global = to;
  const pinFolders = Object.keys(config.trusted).filter((d) => config.trusted[d] === from);
  return { config, pinFolders };
}

const CLAUDE_COPY = ['settings.json', 'CLAUDE.md', 'commands', 'skills', 'agents'];

/**
 * A copy of a Claude settings.json without what could bring a key or another login back:
 * apiKeyHelper and the other credential helpers, forced login settings, and credential, account
 * and endpoint variables in its "env" block. Returns the names removed (never values), or
 * undefined when the text isn't a JSON object.
 */
export function cleanClaudeSettings(text: string): { text: string; removed: string[] } | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return undefined;
  const obj = json as Record<string, unknown>;
  const t = TOOLS.claude;
  const removed: string[] = [];
  for (const k of t.settingsCredentialKeys ?? []) {
    if (Object.hasOwn(obj, k)) {
      delete obj[k];
      removed.push(k);
    }
  }
  const envBlock = obj.env;
  if (typeof envBlock === 'object' && envBlock !== null && !Array.isArray(envBlock)) {
    const drop = new Set([
      ...t.credentialEnv,
      ...t.alwaysUnset,
      ...t.flaggedEnv,
      ...TOOL_IDS.flatMap((id) => managedVars(TOOLS[id])),
    ]);
    const e = envBlock as Record<string, unknown>;
    for (const k of Object.keys(e)) {
      if (drop.has(k)) {
        delete e[k];
        removed.push(`env.${k}`);
      }
    }
  }
  return { text: JSON.stringify(obj, null, 2) + '\n', removed };
}

/**
 * One-time copy of Claude settings into a new profile folder: settings.json (cleaned, see
 * cleanClaudeSettings, mode 0600), CLAUDE.md, commands/, skills/ and agents/. Never .claude.json,
 * .credentials.json, projects/ or history. Symlinks are copied as the files they point at.
 */
export async function copyClaudeSetup(from: string, to: string): Promise<{ copied: string[]; warnings: Warning[] }> {
  const copied: string[] = [];
  const warnings: Warning[] = [];
  for (const item of CLAUDE_COPY) {
    const src = path.join(from, item);
    const dst = path.join(to, item);
    const st = await fs.stat(src).catch(() => undefined);
    if (!st) continue;
    if (await lstatOrUndefined(dst)) {
      warnings.push({ code: 'copy-skip', message: `${item} already exists in ${to}; not copied` });
      continue;
    }
    if (item === 'settings.json') {
      const text = await readTextOrUndefined(src);
      const clean = text === undefined ? undefined : cleanClaudeSettings(text);
      if (!clean) {
        warnings.push({ code: 'copy-skip', message: `${src} is not a JSON object; settings.json not copied` });
        continue;
      }
      await writeFileAtomic(dst, clean.text, 0o600);
      if (clean.removed.length) {
        warnings.push({
          code: 'copy-cleaned',
          message: `left out of the copied settings.json (they could bring a key or another login back): ${clean.removed.join(', ')}`,
        });
      }
      copied.push(item);
      continue;
    }
    await fs.cp(src, dst, { recursive: true, dereference: true, errorOnExist: true, force: false });
    copied.push(item);
  }
  return { copied, warnings };
}

/** Names (never values) of credential settings in a Claude settings.json. */
export function settingsCredentialFindings(text: string): string[] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return [];
  }
  if (typeof json !== 'object' || json === null) return [];
  const out: string[] = [];
  const obj = json as Record<string, unknown>;
  const helpers = (TOOLS.claude.settingsCredentialKeys ?? []).filter((k) => obj[k] !== undefined);
  if (helpers.length) out.push(`sets ${helpers.join(', ')}, which can bring an API key or another login back`);
  const envBlock = obj.env;
  if (typeof envBlock === 'object' && envBlock !== null) {
    const names = Object.keys(envBlock).filter((k) =>
      [...TOOLS.claude.credentialEnv, ...TOOLS.claude.alwaysUnset, ...TOOLS.claude.flaggedEnv].includes(k),
    );
    if (names.length)
      out.push(`sets ${names.join(', ')} in its "env" block (Claude applies these after agentenv runs)`);
  }
  return out;
}
