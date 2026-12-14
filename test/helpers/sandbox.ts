import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect } from 'vitest';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CLI = path.join(REPO, 'dist', 'cli.js');
export const POSIX = process.platform !== 'win32';

/** The real home folder of whoever runs the tests. Tests must never use it. */
const REAL_HOME = path.resolve(os.homedir());

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface Sandbox {
  base: string;
  home: string;
  root: string;
  shims: string;
  /** Fake `claude` and `codex`. */
  fakeBin: string;
  /** Stand-ins for `security` and `launchctl`. */
  stubBin: string;
  logs: string;
  /** The allow-listed environment every process in the sandbox gets. Never inherited. */
  env: Record<string, string>;
  /** Runs the built CLI. `env` entries set to undefined are removed. */
  run(args: string[], opts?: { cwd?: string; env?: Record<string, string | undefined> }): Promise<RunResult>;
  /** Runs a program with the sandbox environment. */
  spawn(
    file: string,
    args: string[],
    opts?: { cwd?: string; env?: Record<string, string | undefined>; input?: string },
  ): Promise<RunResult>;
  mkdir(rel: string): Promise<string>;
  write(rel: string, text: string, mode?: number): Promise<string>;
  cleanup(): Promise<void>;
}

const FAKE_TOOL = `
const fs = require('node:fs');
const path = require('node:path');
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool: name, argv: args }) + '\\n');
if (args[0] === '--version') {
  console.log(name === 'claude' ? '2.1.325 (Claude Code)' : 'codex-cli 0.169.0');
  process.exit(0);
}
if (name === 'claude' && args.join(' ') === 'auth status --json') {
  console.log(JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }));
  process.exit(1);
}
if (name === 'codex' && args.join(' ') === 'login status') {
  console.error(process.env.CODEX_HOME && fs.existsSync(process.env.CODEX_HOME) ? 'Not logged in' : 'Error: CODEX_HOME points to a missing folder');
  process.exit(1);
}
const out = { tool: name, argv: args, cwd: process.cwd(), env: process.env };
console.log(JSON.stringify(out));
if (process.env.FAKE_SIGNAL) process.kill(process.pid, process.env.FAKE_SIGNAL);
process.exit(Number(process.env.FAKE_EXIT || 0));
`;

/** Fake tools: print their argv and environment as JSON. They never write anywhere (except FAKE_LOG). */
export async function writeFakeTool(dir: string, name: string): Promise<string> {
  const file = path.join(dir, name);
  await fs.writeFile(file, `#!${process.execPath}\n${FAKE_TOOL}`, { mode: 0o755 });
  return file;
}

function guardHome(home: string): void {
  const h = path.resolve(home);
  if (h === REAL_HOME || REAL_HOME.startsWith(h + path.sep)) {
    throw new Error(`refusing to run with HOME=${home}: that is (or contains) the real home folder`);
  }
}

export async function sandbox(opts: { tools?: Array<'claude' | 'codex'> } = {}): Promise<Sandbox> {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentenv-test-')));
  const home = path.join(base, 'home');
  const fakeBin = path.join(base, 'fake-bin');
  const stubBin = path.join(base, 'stub-bin');
  const logs = path.join(base, 'logs');
  const tmp = path.join(base, 'tmp');
  for (const d of [home, fakeBin, stubBin, logs, tmp, path.join(home, '.config'), path.join(home, '.cache')]) {
    await fs.mkdir(d, { recursive: true });
  }
  guardHome(home);
  const root = path.join(home, '.agentenv');
  const shims = path.join(root, 'shims');
  for (const t of opts.tools ?? ['claude', 'codex']) await writeFakeTool(fakeBin, t);
  if (POSIX) {
    await fs.writeFile(
      path.join(stubBin, 'security'),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${logs}/security.log'\necho 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.' >&2\nexit 44\n`,
      { mode: 0o755 },
    );
    await fs.writeFile(path.join(stubBin, 'launchctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  const env: Record<string, string> = {
    HOME: home,
    USER: 'tester',
    LOGNAME: 'tester',
    TMPDIR: tmp,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    CLAUDE_CODE_TMPDIR: tmp,
    DISABLE_AUTOUPDATER: '1',
    LANG: 'C',
    PATH: [stubBin, shims, fakeBin, '/usr/bin', '/bin'].join(path.delimiter),
    FAKE_LOG: path.join(logs, 'calls.jsonl'),
  };
  if (!POSIX) {
    env.USERPROFILE = home;
    env.PATH = [shims, fakeBin, process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32') : ''].join(';');
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  }

  const merged = (extra?: Record<string, string | undefined>) => {
    const e: Record<string, string> = { ...env };
    for (const [k, v] of Object.entries(extra ?? {})) {
      if (v === undefined) delete e[k];
      else e[k] = v;
    }
    guardHome(e.HOME ?? '');
    return e;
  };

  const spawnIn: Sandbox['spawn'] = (file, args, o = {}) =>
    new Promise((resolve, reject) => {
      const cwd = o.cwd ?? home;
      const child = spawn(file, args, { cwd, env: { ...merged(o.env), PWD: cwd }, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
      child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
      // A command that exits before reading its input (e.g. a shim failing fast) closes the pipe; that's not a test error.
      child.stdin.on('error', (e: NodeJS.ErrnoException) => {
        if (e.code !== 'EPIPE' && e.code !== 'EOF') reject(e);
      });
      child.stdin.end(o.input ?? '');
    });

  return {
    base,
    home,
    root,
    shims,
    fakeBin,
    stubBin,
    logs,
    env,
    run: (args, o = {}) => spawnIn(process.execPath, [CLI, ...args], o),
    spawn: spawnIn,
    mkdir: async (rel) => {
      const d = path.join(base, rel);
      await fs.mkdir(d, { recursive: true });
      return d;
    },
    write: async (rel, text, mode = 0o644) => {
      const f = path.join(base, rel);
      await fs.mkdir(path.dirname(f), { recursive: true });
      await fs.writeFile(f, text, { mode });
      await fs.chmod(f, mode);
      return f;
    },
    cleanup: () => fs.rm(base, { recursive: true, force: true }),
  };
}

/** Parses the JSON a fake tool prints. */
export function fakeOutput(stdout: string): { tool: string; argv: string[]; cwd: string; env: Record<string, string> } {
  const line = stdout
    .split('\n')
    .reverse()
    .find((l) => l.startsWith('{"tool"'));
  if (!line) throw new Error(`no fake tool output in: ${stdout}`);
  return JSON.parse(line) as { tool: string; argv: string[]; cwd: string; env: Record<string, string> };
}

export interface Entry {
  type: 'file' | 'dir' | 'symlink' | 'other';
  mode: number;
  size?: number;
  mtimeMs?: number;
  sha256?: string;
  target?: string;
}

/** Path, type, mode, and for files size, mtime and sha256, for everything under `dir`. */
export async function fingerprint(
  dir: string,
  opts: { skip?: (rel: string) => boolean } = {},
): Promise<Map<string, Entry>> {
  const out = new Map<string, Entry>();
  async function walk(abs: string, rel: string): Promise<void> {
    if (rel && opts.skip?.(rel)) return;
    const st = await fs.lstat(abs);
    if (st.isSymbolicLink()) {
      out.set(rel, { type: 'symlink', mode: st.mode, target: await fs.readlink(abs) });
    } else if (st.isDirectory()) {
      out.set(rel, { type: 'dir', mode: st.mode });
      for (const name of (await fs.readdir(abs)).sort())
        await walk(path.join(abs, name), rel ? `${rel}/${name}` : name);
    } else if (st.isFile()) {
      const sha256 = createHash('sha256')
        .update(await fs.readFile(abs))
        .digest('hex');
      out.set(rel, { type: 'file', mode: st.mode, size: st.size, mtimeMs: st.mtimeMs, sha256 });
    } else {
      out.set(rel, { type: 'other', mode: st.mode });
    }
  }
  await walk(dir, '');
  return out;
}

/** Human-readable differences between two fingerprints. */
export function diffFingerprints(before: Map<string, Entry>, after: Map<string, Entry>): string[] {
  const changes: string[] = [];
  for (const [p, e] of before) {
    const a = after.get(p);
    if (!a) changes.push(`removed: ${p}`);
    else if (JSON.stringify(a) !== JSON.stringify(e)) changes.push(`changed: ${p}`);
  }
  for (const p of after.keys()) if (!before.has(p)) changes.push(`added: ${p}`);
  return changes;
}

export async function which(cmd: string): Promise<string | undefined> {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const f = path.join(dir, cmd);
    try {
      await fs.access(f, 1);
      return f;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

/** Runs the CLI and expects it to work. */
export async function runOk(
  sb: Sandbox,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined> } = {},
): Promise<RunResult> {
  const r = await sb.run(args, opts);
  expect(r.code, `agentenv ${args.join(' ')}\n${r.stdout}\n${r.stderr}`).toBe(0);
  return r;
}

/** The first of `files` that exists. Always undefined on Windows (the shells and shims are tested elsewhere). */
export async function firstFile(files: readonly string[]): Promise<string | undefined> {
  if (!POSIX) return undefined;
  for (const f of files) if (await fs.stat(f).catch(() => undefined)) return f;
  return undefined;
}

/** Every POSIX shell on this machine, one per name. */
export async function posixShells(): Promise<string[]> {
  const found = await Promise.all(
    ['sh', 'bash', 'zsh', 'dash'].map((name) => firstFile([`/bin/${name}`, `/usr/bin/${name}`])),
  );
  return found.filter((f) => f !== undefined);
}

/** A `bin` folder in the sandbox with `agentenv` in it, as an install would provide. */
export async function agentenvOnPath(sb: Sandbox): Promise<string> {
  await sb.write('bin/agentenv', `#!/bin/sh\nexec '${process.execPath}' '${CLI}' "$@"\n`, 0o755);
  return path.join(sb.base, 'bin');
}

export interface TempHome {
  base: string;
  home: string;
  root: string;
  project: string;
  env: Record<string, string>;
}

/** A temp HOME with a project folder in it, for the library tests (delete `base` after). */
export async function tempHome(): Promise<TempHome> {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentenv-lib-')));
  const home = path.join(base, 'home');
  const project = path.join(home, 'Code', 'acme');
  await fs.mkdir(project, { recursive: true });
  return { base, home, root: path.join(home, '.agentenv'), project, env: { HOME: home } };
}
