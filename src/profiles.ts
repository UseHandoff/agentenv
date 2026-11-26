import fs from 'node:fs/promises';
import path from 'node:path';

import { change } from './change.ts';
import { AgentenvError, EXIT, type Warning } from './errors.ts';
import { ensureDir, lstatOrUndefined, readTextOrUndefined, realpathOrSelf, writeFileAtomic } from './fsutil.ts';
import type { ToolConfig } from './legacy.ts';
import { assertLabel, assertProfileName, checkAdoptedPath, homeFrom, isInside } from './paths.ts';
import type { Setup } from './setup-model.ts';
import { entryPath, layoutOf, profilePath, profilesDir, writeProfileFile } from './store.ts';
import { CREDENTIAL_ENV, managedVars, seedFiles, TOOL_IDS, TOOLS, type ToolId } from './tools.ts';
import type { Env } from './types.ts';

export interface ProfileChange {
  /** Your setup after the change. */
  setup: Setup;
  /** Folders created by this call. */
  created: string[];
  warnings: Warning[];
}

/**
 * Refuses a name that is another profile's other name (an alias) or a held folder kept for another profile; returns
 * whether `profiles/<name>/` is a held folder left by `remove` (reused, with a warning).
 */
async function claimName(s: Setup, root: string, name: string): Promise<boolean> {
  const e = Object.hasOwn(s.profiles, name) ? s.profiles[name] : undefined;
  const held = layoutOf(s)?.held[name];
  if (held?.for !== undefined)
    throw new AgentenvError(
      'exists',
      `profiles/${name} keeps folders for profile "${held.for}" (it is another name for it)`,
      {
        exitCode: EXIT.usage,
        hint: 'use another name',
      },
    );
  if (e?.aliasOf !== undefined)
    throw new AgentenvError('exists', `"${name}" is another name for profile "${e.aliasOf}"`, {
      exitCode: EXIT.usage,
      hint: `use another name, or remove the other name first: agentenv remove ${name}`,
    });
  const st = await lstatOrUndefined(profilePath(root, name));
  if (st && !st.isDirectory())
    throw new AgentenvError('not-a-folder', `${profilePath(root, name)} is not a folder`, {
      exitCode: EXIT.usage,
      hint: 'run: agentenv doctor',
    });
  return held !== undefined;
}

/**
 * Creates a profile (or adds tools to one): `<root>/profiles/<name>/<tool>/`, mode 0700. New Codex folders get a
 * config.toml that keeps sign-ins in the folder. Nothing outside the root is written. A held folder of that name left
 * by `remove` is used again, with a warning (its sign-in may still be in it). `auth` sets how the tools named in this
 * call sign in: "plan" (the default) removes their credential variables from the profile's `keep-env`; "api-key" lets
 * them through. A tool the profile links to a folder elsewhere is left as it is.
 */
export async function createProfile(
  name: string,
  opts: { root?: string; env?: Env; label?: string; tools?: readonly ToolId[]; auth?: ToolConfig['auth'] } = {},
): Promise<ProfileChange> {
  assertProfileName(name);
  if (opts.label !== undefined) assertLabel(opts.label);
  const warnings: Warning[] = [];
  const created: string[] = [];
  const tools = opts.tools && opts.tools.length > 0 ? opts.tools : TOOL_IDS;
  const done = await change(
    { ...(opts.root && { root: opts.root }), ...(opts.env && { env: opts.env }) },
    async (s) => {
      const root = s.root;
      const reuse = await claimName(s, root, name);
      const pdir = profilePath(root, name);
      await ensureDir(profilesDir(root), 0o700);
      await ensureDir(pdir, 0o700);
      if (reuse) await fs.rm(path.join(pdir, 'held'), { force: true });
      for (const id of tools) {
        const t = TOOLS[id];
        const at = entryPath(root, name, id);
        const spelled = path.join(s.realRoot, 'profiles', name, t.folder);
        const st = await lstatOrUndefined(at);
        if (st?.isSymbolicLink()) continue; // a folder kept elsewhere: never written to
        if (st && !st.isDirectory()) throw new AgentenvError('not-a-folder', `${at} exists and is not a folder`);
        if (st) {
          if (reuse)
            warnings.push({
              code: 'reused-folder',
              message: `${spelled} already exists and belonged to no profile (left by a removed one). "${name}" uses it now, with any ${t.name} login still in it; to start fresh, run "agentenv remove ${name}", delete the folder, and add it again`,
            });
          continue;
        }
        await ensureDir(at, 0o700);
        created.push(spelled);
        for (const [file, text] of Object.entries(seedFiles(t, name))) {
          await writeFileAtomic(path.join(at, file), text, 0o600);
        }
      }
      if (opts.auth !== undefined) {
        const e = s.profiles[name];
        const keep = new Set(e?.keepEnv ?? []);
        for (const id of tools)
          for (const v of CREDENTIAL_ENV[id]) {
            if (opts.auth === 'api-key') keep.add(v);
            else keep.delete(v);
          }
        await writeProfileFile(root, name, 'keep-env', [...keep]);
      }
      if (opts.label !== undefined) await writeProfileFile(root, name, 'label', opts.label);
    },
  );
  return { setup: done.setup, created, warnings };
}

/** The folders your normal setup uses, for warnings. */
export function systemFolders(env: Env): Record<ToolId, string> {
  const home = homeFrom(env);
  return { claude: path.join(home, '.claude'), codex: path.join(home, '.codex') };
}

/**
 * Links folders you keep elsewhere into a profile (`profiles/<name>/<tool>` becomes a symlink), each spelled exactly
 * as given: the tool runs with that text, so Claude's sign-in, which is keyed to it, still matches. Never moves,
 * copies or writes inside them. Refuses a folder that isn't there, your normal folder, a folder inside agentenv's own
 * root and a folder another profile uses; warns about a second spelling of the same folder.
 */
export async function linkProfile(
  name: string,
  dirs: Partial<Record<ToolId, string>>,
  opts: { root?: string; env?: Env; label?: string } = {},
): Promise<{ setup: Setup; warnings: Warning[] }> {
  assertProfileName(name);
  if (opts.label !== undefined) assertLabel(opts.label);
  const entries = Object.entries(dirs).filter((e): e is [ToolId, string] => e[1] !== undefined);
  if (entries.length === 0) {
    throw new AgentenvError('usage', 'give at least one folder, for example --claude /Users/you/.claude-work', {
      exitCode: EXIT.usage,
    });
  }
  const env = opts.env ?? process.env;
  const warnings: Warning[] = [];
  const sys = systemFolders(env);
  const done = await change({ ...(opts.root && { root: opts.root }), env }, async (s) => {
    const root = s.root;
    const reuse = await claimName(s, root, name);
    const current = Object.hasOwn(s.profiles, name) ? s.profiles[name] : undefined;
    const plan: Array<[ToolId, string]> = [];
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
          `--${id} ${dir}: no such folder (link uses a folder you already have)`,
          {
            exitCode: EXIT.missingFolder,
            hint: `to make a new one, run: agentenv add ${name} --tools ${id}`,
          },
        );
      }
      const real = await realpathOrSelf(dir);
      const lst = await fs.lstat(dir.length > 1 ? dir.replace(/[\\/]+$/, '') : dir);
      if (lst.isSymbolicLink())
        warnings.push({ code: 'adopt-symlink', message: `--${id} ${dir} is a symlink to ${real}; kept as given` });
      if (isInside(dir, root) || isInside(real, s.realRoot)) {
        throw new AgentenvError('inside-root', `--${id} ${dir} is inside agentenv's own folder`, {
          exitCode: EXIT.usage,
          hint: 'a profile can stand for another one: link its folders by their own path, or give it another name',
        });
      }
      const have = current?.tools[id];
      if (have && have.dir !== dir) {
        throw new AgentenvError('tool-exists', `profile "${name}" already has a ${t.bin} folder: ${have.dir}`, {
          exitCode: EXIT.usage,
          hint: `remove the profile first (agentenv remove ${name}) or use another name`,
        });
      }
      for (const [other, e] of Object.entries(s.profiles)) {
        const tf = e.tools[id];
        if (!tf || other === name || e.aliasOf !== undefined) continue;
        if (tf.dir === dir) {
          throw new AgentenvError('folder-in-use', `profile "${other}" already uses ${dir}`, { exitCode: EXIT.usage });
        }
        if ((await realpathOrSelf(tf.dir)) === real) {
          warnings.push({
            code: 'same-folder',
            message: `profile "${other}" uses the same folder spelled ${tf.dir}: that is a different login over the same files`,
          });
        }
      }
      if ((await realpathOrSelf(sys[id])) === real) {
        throw new AgentenvError(
          'system-folder',
          `--${id} ${dir} is your normal ${t.name} folder: agentenv doesn't link it`,
          {
            exitCode: EXIT.usage,
            hint: 'your normal setup already is the "system" profile (for example: agentenv local system, or agentenv global system)',
          },
        );
      }
      if (!have) plan.push([id, dir]);
    }
    // Every planned entry is checked before anything is written: a held folder that still has a real folder for a
    // tool being linked is refused with nothing changed (never `held` removed and then a failure, which would bring
    // the removed profile back with its old folder).
    for (const [id] of plan) {
      const at = entryPath(root, name, id);
      if (await lstatOrUndefined(at))
        throw new AgentenvError('tool-exists', `profile "${name}" already has a ${TOOLS[id].bin} folder: ${at}`, {
          exitCode: EXIT.usage,
        });
    }
    const pdir = profilePath(root, name);
    await ensureDir(profilesDir(root), 0o700);
    await ensureDir(pdir, 0o700);
    if (reuse) {
      await fs.rm(path.join(pdir, 'held'), { force: true });
      warnings.push({
        code: 'reused-folder',
        message: `${pdir} was left by a removed profile; any folders still in it belong to "${name}" again`,
      });
    }
    for (const [id, dir] of plan) {
      const at = entryPath(root, name, id);
      if (await lstatOrUndefined(at))
        throw new AgentenvError('tool-exists', `profile "${name}" already has a ${TOOLS[id].bin} folder: ${at}`, {
          exitCode: EXIT.usage,
        });
      await fs.symlink(dir, at);
    }
    if (opts.label !== undefined) await writeProfileFile(root, name, 'label', opts.label);
  });
  return { setup: done.setup, warnings };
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
