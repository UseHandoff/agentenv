import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { findOnPath, searchPath } from './bin.js';
import { isKnownProfile, own, profileNames, readConfig, realRoot } from './config.js';
import { indexFolders, keysAt, walkSteps } from './folders.js';
import { ensureDir, lstatOrUndefined, readTextOrUndefined, realpathOrSelf } from './fsutil.js';
import { bakedRealPath } from './gen/shim.js';
import { ancestors, homeFrom, isInside } from './paths.js';
import { readPin } from './pin.js';
import { settingsCredentialFindings, systemFolders } from './profiles.js';
import { hookFile, projectFolders, shimsDir, staleFiles, UNSUPPORTED_PLATFORM } from './rehash.js';
import { isHandSet, resolveProfile } from './resolve.js';
import { runCapture } from './status.js';
import { shellQuote as shq } from './text.js';
import { TOOL_IDS, TOOLS, type ToolId } from './tools.js';
import type { Env } from './types.js';

export type Level = 'ok' | 'info' | 'warn' | 'problem';
export type Area = 'install' | 'environment' | 'profiles' | 'shared logins' | 'versions' | 'folders';

export interface Check {
  level: Level;
  area: Area;
  message: string;
  /** A command or step for you to run; doctor never applies a fix itself. */
  fix?: string;
}

export interface DoctorReport {
  checks: Check[];
  /** 0 = fine, 1 = warnings, 2 = problems. */
  exitCode: number;
}

export interface DoctorOptions {
  root: string;
  env: Env;
  cwd: string;
  /** Path of the running agentenv, to spot another one shadowing it. */
  self?: string;
  /** Run `<tool> --version` (default true). */
  versions?: boolean;
}

const STARTUP_FILES = [
  '.zshenv',
  '.zprofile',
  '.zshrc',
  '.zlogin',
  '.bash_profile',
  '.bash_login',
  '.bashrc',
  '.profile',
  '.config/fish/config.fish',
];

const GLOBAL_VARS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'CODEX_SQLITE_HOME'];

/** Finds leaks and misconfigurations. Read-only except for version probes under `<root>/cache`. Never prints values of credential variables. */
export async function doctor(opts: DoctorOptions): Promise<DoctorReport> {
  const { root, env, cwd } = opts;
  const checks: Check[] = [];
  const add = (level: Level, area: Area, message: string, fix?: string) =>
    checks.push(fix === undefined ? { level, area, message } : { level, area, message, fix });
  const { config, exists } = await readConfig(root);
  const rr = await realRoot(root);
  const home = homeFrom(env);
  const reals: Partial<Record<ToolId, string>> = {};

  // Install
  if (!exists) add('problem', 'install', `agentenv is not set up in ${root}`, 'agentenv init');
  if (process.platform === 'win32') {
    add('info', 'install', UNSUPPORTED_PLATFORM);
  } else if (exists) {
    const sd = shimsDir(root);
    const sdReal = await realpathOrSelf(sd);
    const avoid = await projectFolders(config, env, cwd);
    for (const id of TOOL_IDS) {
      const t = TOOLS[id];
      const shim = path.join(sd, t.bin);
      const text = await readTextOrUndefined(shim);
      const now = (await searchPath(t.bin, env, { skipDirs: [sd, sdReal], avoid })).file;
      if (now) reals[id] = now;
      if (text === undefined) {
        add('warn', 'install', `${t.bin} has no shim, so it runs without agentenv`, 'agentenv rehash');
        continue;
      }
      const baked = bakedRealPath(text);
      if (baked === undefined) {
        add(
          'info',
          'install',
          now
            ? `the ${t.bin} shim has no binary yet, so it searches PATH each run (found ${now})`
            : `${t.bin} is not installed; its shim stops with an error until it is`,
          now ? 'agentenv rehash' : undefined,
        );
      } else if (!(await lstatOrUndefined(baked))) {
        add('warn', 'install', `the ${t.bin} shim points at ${baked}, which no longer exists`, 'agentenv rehash');
      } else {
        reals[id] = baked;
        if (now && now !== baked)
          add(
            'warn',
            'install',
            `the ${t.bin} shim runs ${baked}, but PATH now finds ${now} first; "agentenv rehash" switches the shim to it`,
          );
      }
      const first = await findOnPath(t.bin, env);
      if (!first) {
        add(
          'warn',
          'install',
          `the shims folder is not on PATH, so "${t.bin}" doesn't go through agentenv`,
          pathFix(root, env),
        );
      } else if ((await realpathOrSelf(path.dirname(first))) !== sdReal) {
        add('warn', 'install', `"${t.bin}" on PATH is ${first}, found before the shims`, pathFix(root, env));
      } else {
        add('ok', 'install', `"${t.bin}" goes through the agentenv shim (real binary: ${baked ?? 'none yet'})`);
      }
    }
    add(
      'info',
      'install',
      'shell aliases and functions named claude or codex bypass the shims; doctor cannot see them',
      'type claude codex',
    );
    const stale = await staleFiles(root, config, env);
    if (stale.length) add('warn', 'install', `out of date: ${stale.join(', ')}`, 'agentenv rehash');
    const other = await findOnPath('agentenv', env, { skipDirs: [sd, sdReal] });
    if (other && opts.self && !(await sameAgentenv(other, opts.self))) {
      add('warn', 'install', `another agentenv on PATH (${other}) runs instead of this one (${opts.self})`);
    }
  }

  // Environment
  const roots = [root, rr];
  for (const id of TOOL_IDS) {
    const v = TOOLS[id].homeVar;
    const value = env[v];
    if (value === undefined) continue;
    if (value === '') add('warn', 'environment', `${v} is set but empty; agentenv treats it as unset`, `unset ${v}`);
    else if (value.startsWith('~') || !path.isAbsolute(value))
      add('warn', 'environment', `${v} is not an absolute path ("~" is not expanded)`);
    else if (isHandSet(config, id, env, { roots }))
      add(
        'warn',
        'environment',
        `${v} is set in this environment (by hand, not by agentenv): ${TOOLS[id].bin} will use it as-is`,
        config.settings.respectHandSetEnv ? `unset ${v}` : undefined,
      );
  }
  for (const v of ['CLAUDE_SECURESTORAGE_CONFIG_DIR', 'CODEX_SQLITE_HOME']) {
    if (env[v] !== undefined) {
      add(
        'problem',
        'environment',
        `${v} is set: it makes every profile share one ${v.startsWith('CLAUDE') ? 'login' : 'state database'} (shims remove it)`,
        `unset ${v}`,
      );
    }
  }
  const creds = TOOL_IDS.flatMap((id) => TOOLS[id].credentialEnv.filter((n) => env[n] !== undefined));
  if (creds.length) {
    add(
      'info',
      'environment',
      `credential variables present: ${[...new Set(creds)].join(', ')}. Shims and exec remove them for profiles that sign in with an account (the default); "system" keeps them`,
    );
  }
  for (const id of TOOL_IDS) {
    const flagged = TOOLS[id].flaggedEnv.filter((n) => env[n] !== undefined);
    if (flagged.length)
      add(
        'warn',
        'environment',
        `${flagged.join(', ')} ${flagged.length === 1 ? 'is' : 'are'} set: agentenv keeps ${flagged.length === 1 ? 'it' : 'them'}, but ${TOOLS[id].name} then sends requests (and each profile's sign-in) where ${flagged.length === 1 ? 'it says' : 'they say'}`,
      );
  }
  if (process.platform === 'darwin') {
    for (const v of GLOBAL_VARS) {
      const r = await runCapture('launchctl', ['getenv', v], cleanEnv(env), { timeoutMs: 5000 });
      if (r.code === 0 && r.stdout.trim() !== '')
        add('warn', 'environment', `${v} is set for GUI apps (launchctl)`, `launchctl unsetenv ${v}`);
    }
  }
  for (const rel of STARTUP_FILES) {
    const file = path.join(home, rel);
    const text = await readTextOrUndefined(file).catch(() => undefined);
    if (!text) continue;
    text.split('\n').forEach((line, i) => {
      if (/^\s*#/.test(line)) return;
      for (const v of GLOBAL_VARS) {
        if (!line.includes(v)) continue;
        const exported = new RegExp(
          `^\\s*(export\\s+${v}=|set\\s+-[a-zA-Z]*x[a-zA-Z]*\\s+${v}\\b|setenv\\s+${v}\\b)`,
        ).test(line);
        add(
          exported ? 'warn' : 'info',
          'environment',
          `${file}:${i + 1} ${exported ? 'exports' : 'mentions'} ${v}${exported ? ' for every program in that shell' : ''}`,
        );
      }
    });
  }

  // Profiles
  const sys = systemFolders(env);
  const all: Array<{ profile: string; tool: ToolId; dir: string; real: string }> = [];
  for (const name of profileNames(config)) {
    const p = config.profiles[name];
    if (!p) continue;
    for (const id of TOOL_IDS) {
      const tc = p.tools[id];
      if (!tc) continue;
      const dir = tc.dir;
      const ours = isInside(dir, path.join(rr, 'profiles'));
      const where = `profile "${name}" ${TOOLS[id].bin} folder ${dir}`;
      const lst = await lstatOrUndefined(dir.length > 1 ? dir.replace(/\/+$/, '') : dir);
      const st = await fs.stat(dir).catch(() => undefined);
      if (!st) {
        add(
          'problem',
          'profiles',
          `${where} is missing`,
          ours ? `agentenv add ${name} --tools ${id}` : 'restore it, or: agentenv remove ' + name,
        );
        continue;
      }
      const real = await realpathOrSelf(dir);
      all.push({ profile: name, tool: id, dir, real });
      if (!st.isDirectory()) {
        add('problem', 'profiles', `${where} is not a folder`);
        continue;
      }
      if (lst?.isSymbolicLink()) add('warn', 'profiles', `${where} is a symlink to ${real}`);
      else if (ours && real !== dir) add('warn', 'profiles', `${where} has a symlink in its path (real path ${real})`);
      if (process.platform !== 'win32') {
        const uid = process.getuid?.();
        if (uid !== undefined && st.uid !== uid) add('problem', 'profiles', `${where} is owned by another user`);
        if ((st.mode & 0o077) !== 0)
          add(
            'warn',
            'profiles',
            `${where} has mode ${(st.mode & 0o777).toString(8)}, not 700`,
            `chmod 700 ${shq(dir)}`,
          );
      }
      if (real === (await realpathOrSelf(sys[id])))
        add('warn', 'profiles', `${where} is your normal ${TOOLS[id].name} folder (the "system" profile)`);
      if (id === 'codex') checkCodexToml(await readTextOrUndefined(path.join(dir, 'config.toml')), where, add);
      if (id === 'claude') {
        const settings = await readTextOrUndefined(path.join(dir, 'settings.json')).catch(() => undefined);
        for (const f of settings ? settingsCredentialFindings(settings) : [])
          add('warn', 'profiles', `${where}: settings.json ${f}`);
      }
    }
  }
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const a = all[i];
      const b = all[j];
      if (!a || !b || a.tool !== b.tool) continue;
      const what = `profiles "${a.profile}" and "${b.profile}"`;
      if (a.dir === b.dir) add('problem', 'profiles', `${what} share the ${TOOLS[a.tool].bin} folder ${a.dir}`);
      else if (a.real === b.real)
        add(
          'warn',
          'profiles',
          `${what} use the same ${TOOLS[a.tool].bin} folder spelled two ways (${a.dir}, ${b.dir}): different logins over the same files`,
        );
      else if (isInside(a.real, b.real) || isInside(b.real, a.real))
        add('warn', 'profiles', `${what}: one ${TOOLS[a.tool].bin} folder is inside the other`);
    }
  }
  const project = await projectClaudeSettings(cwd, home);
  for (const [file, text] of project) {
    for (const f of settingsCredentialFindings(text)) add('warn', 'profiles', `${file} ${f}`);
  }

  // Shared logins (without reading the Keychain)
  if (env.CLAUDE_SECURESTORAGE_CONFIG_DIR !== undefined)
    add('problem', 'shared logins', 'CLAUDE_SECURESTORAGE_CONFIG_DIR is set: every profile uses one Claude login');
  if (process.platform === 'darwin') {
    const user = env.USER ?? os.userInfo().username;
    for (const f of [
      '/Library/Managed Preferences/com.openai.codex.plist',
      `/Library/Managed Preferences/${user}/com.openai.codex.plist`,
    ]) {
      if (await lstatOrUndefined(f))
        add(
          'warn',
          'shared logins',
          `a managed Codex configuration exists (${f}); it can force where sign-ins are stored`,
        );
    }
  }
  const claudeProfiles = profileNames(config).filter((n) => config.profiles[n]?.tools.claude);
  const notIsolated = claudeProfiles.filter((n) => config.profiles[n]?.tools.claude?.isolateConsoleProfiles !== true);
  if (notIsolated.length) {
    add(
      'info',
      'shared logins',
      'Console sign-ins without an API key (~/.config/anthropic) are shared by every profile unless tools.claude.isolateConsoleProfiles is on (experimental)',
    );
  }
  if (claudeProfiles.length) {
    add(
      'info',
      'shared logins',
      'Claude Code keeps a few machine-wide files in ~/.claude for every profile (.device-keys.json, state/unattended-serving-consent.json, state/settings-review.json)',
    );
  }

  // Versions
  if (opts.versions !== false) {
    for (const id of TOOL_IDS) {
      const real = reals[id] ?? (await findOnPath(TOOLS[id].bin, env, { skipDirs: [shimsDir(root), shimsDir(rr)] }));
      if (!real) continue;
      const v = await probeVersion(id, real, root, env);
      if (!v) add('info', 'versions', `could not read the ${TOOLS[id].bin} version`);
      else {
        const cmp = compareVersions(v, TOOLS[id].testedVersion);
        if (cmp < 0)
          add(
            'warn',
            'versions',
            `${TOOLS[id].bin} ${v} is older than ${TOOLS[id].testedVersion}, the version agentenv was tested with`,
          );
        else
          add(
            cmp === 0 ? 'ok' : 'info',
            'versions',
            `${TOOLS[id].bin} ${v}${cmp > 0 ? ` (newer than ${TOOLS[id].testedVersion}, the version agentenv was tested with)` : ''}`,
          );
      }
    }
  }

  // Folders
  const trusted = await indexFolders(Object.keys(config.trusted));
  for (const { dir: d, quiet } of await walkSteps(cwd)) {
    if (quiet) continue;
    const pin = await readPin(d);
    if (pin.kind === 'invalid') add('warn', 'folders', `${pin.file} is ignored: ${pin.reason}`);
    else if (pin.kind === 'ok') {
      if (!keysAt(trusted, d).some((k) => own(config.trusted, k) === pin.name))
        add(
          'warn',
          'folders',
          `${pin.file} (says "${pin.name}") is not trusted, so it is ignored`,
          `agentenv trust ${shq(d)}`,
        );
      else if (!isKnownProfile(config, pin.name))
        add(
          'problem',
          'folders',
          `${pin.file} names an unknown profile "${pin.name}"`,
          `agentenv local <name> in ${d}`,
        );
    }
  }
  for (const [d, n] of Object.entries(config.rules))
    if (!isKnownProfile(config, n))
      add(
        'problem',
        'folders',
        `the folder rule for ${d} names an unknown profile "${n}"`,
        `agentenv local --no-file --unset (in ${d})`,
      );
  if (config.global !== undefined && !isKnownProfile(config, config.global))
    add('problem', 'folders', `the global profile "${config.global}" does not exist`, 'agentenv global <name>');
  const res = await resolveProfile(cwd, { env, root, config });
  for (const w of res.warnings) if (w.code === 'label-mismatch') add('warn', 'folders', w.message);
  add('info', 'folders', `here: ${res.profile}`);

  const exitCode = checks.some((c) => c.level === 'problem') ? 2 : checks.some((c) => c.level === 'warn') ? 1 : 0;
  return { checks, exitCode };
}

/**
 * True when the `agentenv` found on PATH is this one: the same file, or a small launcher script
 * (pnpm, a hand-made wrapper) that names this package's files.
 */
async function sameAgentenv(found: string, self: string): Promise<boolean> {
  const [a, b] = await Promise.all([realpathOrSelf(found), realpathOrSelf(self)]);
  if (a === b) return true;
  const st = await fs.stat(a).catch(() => undefined);
  if (!st || st.size > 16_384) return false;
  const text = await readTextOrUndefined(a).catch(() => undefined);
  return text !== undefined && (text.includes(b) || text.includes(self) || text.includes(path.dirname(b)));
}

function pathFix(root: string, env: Env): string {
  const name = path.basename(env.SHELL ?? '');
  const shell = name === 'bash' || name === 'fish' ? name : 'zsh';
  const file =
    shell === 'zsh'
      ? '~/.zshrc'
      : shell === 'fish'
        ? '~/.config/fish/config.fish'
        : process.platform === 'darwin'
          ? '~/.bash_profile'
          : '~/.bashrc';
  return `add "source ${hookFile(root, shell)}" at the end of ${file}, or: export PATH=${shq(path.join(root, 'shims'))}:"$PATH"`;
}

function checkCodexToml(
  text: string | undefined,
  where: string,
  add: (l: Level, a: Area, m: string, f?: string) => void,
) {
  const t = text ?? '';
  const missing: string[] = [];
  if (!/^\s*cli_auth_credentials_store\s*=\s*"file"/m.test(t)) missing.push('cli_auth_credentials_store = "file"');
  if (!/^\s*mcp_oauth_credentials_store\s*=\s*"file"/m.test(t)) missing.push('mcp_oauth_credentials_store = "file"');
  if (missing.length) {
    add(
      'warn',
      'shared logins',
      `${where}: config.toml ${text === undefined ? 'is missing' : 'lacks file sign-in storage'}, so sign-ins may go to the shared OS keyring`,
      `add at the top of config.toml: ${missing.join('; ')}`,
    );
  }
  if (!/daemon_auto_start\s*=/.test(t))
    add(
      'info',
      'profiles',
      `${where}: config.toml doesn't set [features] daemon_auto_start (one Codex daemon per profile)`,
    );
}

async function projectClaudeSettings(cwd: string, home: string): Promise<Array<[string, string]>> {
  for (const d of ancestors(cwd)) {
    if (d === home || isInside(home, d)) break;
    const st = await lstatOrUndefined(path.join(d, '.claude'));
    if (st?.isDirectory()) {
      const out: Array<[string, string]> = [];
      for (const f of ['settings.json', 'settings.local.json']) {
        const file = path.join(d, '.claude', f);
        const text = await readTextOrUndefined(file).catch(() => undefined);
        if (text !== undefined) out.push([file, text]);
      }
      return out;
    }
  }
  return [];
}

/** The environment for probes: no credential or account variables. */
function cleanEnv(env: Env): Record<string, string> {
  const drop = new Set([
    ...TOOL_IDS.flatMap((id) => [...TOOLS[id].credentialEnv, ...TOOLS[id].alwaysUnset]),
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
    'ANTHROPIC_CONFIG_DIR',
  ]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !drop.has(k)) out[k] = v;
  return out;
}

/** Runs `<tool> --version` with its folder pointed at `<root>/cache` (every Codex launch writes $CODEX_HOME/tmp). */
export async function probeVersion(id: ToolId, real: string, root: string, env: Env): Promise<string | undefined> {
  const t = TOOLS[id];
  const dir = path.join(root, 'cache', 'probe', t.folder);
  await ensureDir(dir, 0o700);
  const probeEnv = { ...cleanEnv(env), [t.homeVar]: dir, DISABLE_AUTOUPDATER: '1' };
  const r = await runCapture(real, t.versionArgs, probeEnv, { timeoutMs: 15_000, cwd: dir });
  return /(\d+\.\d+\.\d+)/.exec(`${r.stdout} ${r.stderr}`)?.[1];
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}
