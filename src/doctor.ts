import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { findOnPath, searchPath } from './bin.ts';
import { indexFolders, keysAt, walkSteps } from './folders.ts';
import { installedVersion, launcherFile } from './install.ts';
import { ensureDir, errorMessage, lstatOrUndefined, readTextOrUndefined, realpathOrSelf } from './fsutil.ts';
import { bakedRealPath } from './gen/shim.ts';
import { ancestors, homeFrom, isInside } from './paths.ts';
import { readPin } from './pin.ts';
import { settingsCredentialFindings, systemFolders } from './profiles.ts';
import { projectFolders, shimsDir, staleFiles, UNSUPPORTED_PLATFORM } from './rehash.ts';
import { isHandSet, resolveProfile } from './resolve.ts';
import { entryFor, isKnown, type Setup } from './setup-model.ts';
import { findShellInit, loadLine, pathLine, shellOf, startupFileFor, tildePath } from './shell-init.ts';
import { emptySetup, layoutOf, readConfigFile, readLayout, realRoot } from './store.ts';
import { runCapture } from './status.ts';
import { shellQuote as shq } from './text.ts';
import { TOOL_IDS, TOOLS, type ToolId } from './tools.ts';
import type { Env } from './types.ts';
import { compareVersions } from './version.ts';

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

/** What each section looks at, and where it reports. */
interface Scope {
  root: string;
  /** The root with symlinks resolved. */
  rr: string;
  env: Env;
  cwd: string;
  home: string;
  setup: Setup;
  add: (level: Level, area: Area, message: string, fix?: string) => void;
}

/** Finds leaks and misconfigurations. Read-only except for version probes under `<root>/cache`. Never prints values of credential variables. */
export async function doctor(opts: DoctorOptions): Promise<DoctorReport> {
  const { root, env, cwd } = opts;
  const checks: Check[] = [];
  const add: Scope['add'] = (level, area, message, fix) =>
    void checks.push(fix === undefined ? { level, area, message } : { level, area, message, fix });
  const rr = await realRoot(root);
  const { setup, exists } = await readSetup(root, rr, add);
  const scope: Scope = { root, rr, env, cwd, home: homeFrom(env), setup, add };
  const reals = await checkInstall(scope, exists, opts.self);
  await checkEnvironment(scope);
  await checkProfiles(scope);
  await checkSharedLogins(scope);
  if (opts.versions !== false) await checkVersions(scope, reals);
  const resolved = await checkFolders(scope);
  const has = (level: Level) => checks.some((c) => c.level === level);
  return { checks, exitCode: has('problem') ? 2 : has('warn') || !resolved ? 1 : 0 };
}

/** The setup, and whether agentenv is set up here. One that can't be read is a problem, and reads as empty. */
async function readSetup(root: string, rr: string, add: Scope['add']): Promise<{ setup: Setup; exists: boolean }> {
  let setup: Setup;
  let exists = false;
  try {
    const cfg = await readConfigFile(root);
    setup = await readLayout(root);
    exists = cfg.kind !== 'none' || Object.keys(setup.profiles).length > 0;
    if (cfg.kind === 'v1')
      add(
        'info',
        'install',
        'your setup is still one config.json; it moves to folders at its next change',
        'agentenv migrate --dry-run',
      );
    else if (cfg.kind === 'none' && exists)
      add(
        'warn',
        'install',
        `${path.join(root, 'config.json')} (the stub that stops older agentenv versions) is missing`,
        'agentenv rehash',
      );
  } catch (e) {
    add('problem', 'install', `your setup can't be read: ${errorMessage(e)}`);
    setup = emptySetup(root, rr);
  }
  return { setup, exists };
}

/** The shims, PATH, the command and the startup file. Returns the binary each tool runs. */
async function checkInstall(
  { root, env, cwd, home, setup, add }: Scope,
  exists: boolean,
  self: string | undefined,
): Promise<Partial<Record<ToolId, string>>> {
  const reals: Partial<Record<ToolId, string>> = {};
  if (!exists) add('problem', 'install', `agentenv is not set up in ${root}`, 'agentenv init');
  if (process.platform === 'win32') add('info', 'install', UNSUPPORTED_PLATFORM);
  if (process.platform === 'win32' || !exists) return reals;
  const fix = await pathFix(root, home, env);
  const sd = shimsDir(root);
  const sdReal = await realpathOrSelf(sd);
  const avoid = await projectFolders(setup, env, cwd);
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
      add('warn', 'install', `the shims folder is not on PATH, so "${t.bin}" doesn't go through agentenv`, fix);
    } else if ((await realpathOrSelf(path.dirname(first))) !== sdReal) {
      add('warn', 'install', `"${t.bin}" on PATH is ${first}, found before the shims`, fix);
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
  const stale = await staleFiles(root, setup, env);
  if (stale.length) add('warn', 'install', `out of date: ${stale.join(', ')}`, 'agentenv rehash');
  const other = await findOnPath('agentenv', env, { skipDirs: [sd, sdReal] });
  if (other && self && !(await sameAgentenv(other, self))) {
    add('warn', 'install', `another agentenv on PATH (${other}) runs instead of this one (${self})`);
  }
  const mine = await installedVersion({ root });
  if (mine !== null) {
    const launcher = launcherFile(root);
    if (other && (await realpathOrSelf(other)) !== (await realpathOrSelf(launcher)))
      add('info', 'install', `${launcher} (agentenv ${mine}) is shadowed by ${other}, which comes first on PATH`);
    else add('ok', 'install', `the agentenv command is ${launcher} (agentenv ${mine})`);
  }
  const sh = shellOf(env.SHELL ?? '');
  if (sh) {
    const init = await findShellInit({ home, shell: sh, env });
    if (init.state === 'none' && init.file)
      add(
        'warn',
        'install',
        `${init.file} doesn't load agentenv's hook, so new terminal windows don't use it`,
        `agentenv init, or add this line to ${init.file}: ${loadLine(sh, root, home)}`,
      );
    else if (init.file) add('ok', 'install', `${init.file} loads agentenv's hook`);
  }
  return reals;
}

/** Variables that pick an account or redirect a sign-in: in this shell, for GUI apps, and in startup files. */
async function checkEnvironment({ root, rr, env, home, setup, add }: Scope): Promise<void> {
  const roots = [root, rr];
  for (const id of TOOL_IDS) {
    const v = TOOLS[id].homeVar;
    const value = env[v];
    if (value === undefined) continue;
    if (value === '') add('warn', 'environment', `${v} is set but empty; agentenv treats it as unset`, `unset ${v}`);
    else if (value.startsWith('~') || !path.isAbsolute(value))
      add('warn', 'environment', `${v} is not an absolute path ("~" is not expanded)`);
    else if (isHandSet(setup, id, env, { roots }))
      add(
        'warn',
        'environment',
        `${v} is set in this environment (by hand, not by agentenv): ${TOOLS[id].bin} will use it as-is`,
        setup.settings.respectHandSetEnv ? `unset ${v}` : undefined,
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
}

/** Each profile's folders, two profiles on one folder, and this project's Claude settings. */
async function checkProfiles({ root, env, cwd, home, setup, add }: Scope): Promise<void> {
  const sys = systemFolders(env);
  const all: Array<{ profile: string; tool: ToolId; dir: string; real: string }> = [];
  const layout = layoutOf(setup);
  const stray = new Set((layout?.stray ?? []).map((s) => s.name));
  for (const s of layout?.stray ?? [])
    add('problem', 'profiles', s.why, `fix or remove ${path.join(root, 'profiles', s.name)}`);
  for (const h of Object.values(layout?.held ?? {})) {
    if (h.for !== undefined) continue;
    const linked = Object.values(setup.profiles).some((e) =>
      TOOL_IDS.some((id) => e.tools[id]?.kind === 'link' && h.dirs.some((d) => isInside(e.tools[id]?.dir ?? '', d))),
    );
    if (!linked && h.dirs.length)
      add(
        'info',
        'profiles',
        `profiles/${h.name} is held: folders left by a removed profile (with any sign-in in them); no profile uses them`,
        h.dirs.map((d) => `rm -rf ${shq(d)}`).join('; '),
      );
  }
  for (const name of Object.keys(setup.profiles).sort()) {
    const p = setup.profiles[name];
    // A broken name is reported above, once.
    if (!p || p.aliasOf !== undefined || stray.has(name)) continue;
    for (const id of TOOL_IDS) {
      const tc = p.tools[id];
      if (!tc) continue;
      const dir = tc.dir;
      const ours = tc.kind === 'real';
      const where = `profile "${name}" ${TOOLS[id].bin} folder ${dir}`;
      if (tc.broken) {
        add(
          'problem',
          'profiles',
          `${where} can't be used: ${tc.broken}`,
          ours
            ? `move ${dir} away, then: agentenv add ${name} --tools ${id}`
            : `fix the link ${path.join(root, 'profiles', name, TOOLS[id].folder)} (it must be an absolute path to a folder), or: agentenv remove ${name}`,
        );
        continue;
      }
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
      if (!ours && lst?.isSymbolicLink()) add('info', 'profiles', `${where} (linked) is itself a symlink to ${real}`);
      else if (ours && real !== dir) add('warn', 'profiles', `${where} has a symlink in its path (real path ${real})`);
      else if (!ours) add('ok', 'profiles', `${where}: linked`);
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
}

/** Sign-ins several profiles would share (without reading the Keychain). */
async function checkSharedLogins({ env, setup, add }: Scope): Promise<void> {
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
  const claudeProfiles = Object.keys(setup.profiles).filter((n) => setup.profiles[n]?.tools.claude);
  const notIsolated = claudeProfiles.filter((n) => entryFor(setup, n)?.console === undefined);
  if (notIsolated.length) {
    add(
      'info',
      'shared logins',
      'Console sign-ins without an API key (~/.config/anthropic) are shared by every profile unless the profile keeps its own anthropic folder (experimental)',
    );
  }
  if (claudeProfiles.length) {
    add(
      'info',
      'shared logins',
      'Claude Code keeps a few machine-wide files in ~/.claude for every profile (.device-keys.json, state/unattended-serving-consent.json, state/settings-review.json)',
    );
  }
}

async function checkVersions({ root, rr, env, add }: Scope, reals: Partial<Record<ToolId, string>>): Promise<void> {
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

/** The `.agentenv` files on the way up, and names that are gone. False when no profile can be worked out here. */
async function checkFolders({ root, env, cwd, setup, add }: Scope): Promise<boolean> {
  const trusted = await indexFolders(Object.keys(setup.trusted));
  for (const { dir: d, quiet } of await walkSteps(cwd)) {
    if (quiet) continue;
    const pin = await readPin(d);
    if (pin.kind === 'invalid') add('warn', 'folders', `${pin.file} is ignored: ${pin.reason}`);
    else if (pin.kind === 'ok') {
      if (!keysAt(trusted, d).some((k) => setup.trusted[k] === pin.name))
        add(
          'warn',
          'folders',
          `${pin.file} (says "${pin.name}") isn't approved, so it is ignored`,
          `agentenv trust ${shq(d)}`,
        );
      else if (!isKnown(setup, pin.name))
        add(
          'problem',
          'folders',
          `${pin.file} names an unknown profile "${pin.name}"`,
          `agentenv local <name> in ${d}`,
        );
    }
  }
  for (const [d, n] of Object.entries(setup.rules))
    if (!isKnown(setup, n))
      add(
        'problem',
        'folders',
        `the folder rule for ${d} names an unknown profile "${n}"`,
        `agentenv local --no-file --unset (in ${d})`,
      );
  for (const [d, n] of Object.entries(setup.trusted))
    if (!isKnown(setup, n))
      add(
        'warn',
        'folders',
        `the approval for ${d} names an unknown profile "${n}"`,
        `agentenv trust --unset ${shq(d)}`,
      );
  if (setup.global !== undefined && !isKnown(setup, setup.global))
    add('problem', 'folders', `the global profile "${setup.global}" does not exist`, 'agentenv global <name>');
  const res = await resolveProfile(cwd, { env, root, setup }).catch(() => undefined);
  if (!res) return false;
  for (const w of res.warnings) if (w.code === 'label-mismatch') add('warn', 'folders', w.message);
  add('info', 'folders', `here: ${res.profile}`);
  return true;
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

/** How to get the shims on PATH: the hook line and the file it goes in (the one `init` uses), or only the PATH line. */
async function pathFix(root: string, home: string, env: Env): Promise<string> {
  const shell = shellOf(env.SHELL ?? '') ?? 'zsh';
  const file = tildePath(await startupFileFor(shell, home, env), home);
  return `add this line at the end of ${file}: ${loadLine(shell, root, home)}; or: ${pathLine(root, home)}`;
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
