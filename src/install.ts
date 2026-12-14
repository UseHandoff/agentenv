/**
 * The `agentenv` command in a folder agentenv owns, like rbenv's `~/.rbenv/bin`: a build of agentenv is copied to
 * `<root>/libexec/agentenv-<version>/`, and `<root>/bin/agentenv` is a small `sh` launcher that runs it with the first
 * Node.js 22 or newer on your PATH (outside agentenv's own folders). The hook puts `<root>/bin` on PATH. No admin
 * rights. A newer build is never replaced by an older one, one previous build is kept, and a `bin/agentenv` that
 * isn't this launcher (yours) is never written over.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import { AgentenvError, EXIT } from './errors.ts';
import { ensureDir, lstatOrUndefined, readTextOrUndefined, writeFileAtomic } from './fsutil.ts';
import { shq } from './gen/quote.ts';
import { withLock } from './lock.ts';
import { ensureRoot, realRoot, rootFrom } from './store.ts';
import type { Env } from './types.ts';
import { compareVersions } from './version.ts';

/** The second line of the launcher: which build it runs. */
const LAUNCHER_MARK = '# agentenv-command ';

/** The exit code and line of the launcher when there's no Node.js 22 or newer on PATH. */
export const NO_NODE_EXIT = 69;
export const NO_NODE_LINE =
  'agentenv: its commands need Node.js 22 or newer. Your folders still pick accounts without them.';

export function launcherFile(root: string): string {
  return path.join(root, 'bin', 'agentenv');
}

export function buildDir(root: string, version: string): string {
  return path.join(root, 'libexec', `agentenv-${version}`);
}

/** The version of a build folder: its package.json's, else its VERSION file's. */
export async function buildVersion(from: string): Promise<string> {
  const pkg = await readTextOrUndefined(path.join(from, 'package.json'));
  let v: unknown;
  if (pkg !== undefined) {
    try {
      v = (JSON.parse(pkg) as { version?: unknown }).version;
    } catch {
      v = undefined;
    }
  }
  if (typeof v !== 'string') v = (await readTextOrUndefined(path.join(from, 'VERSION')))?.trim();
  if (typeof v !== 'string' || !/^\d+\.\d+\.\d+$/.test(v))
    throw new AgentenvError('bad-build', `${from} is not an agentenv build (no version in package.json or VERSION)`, {
      exitCode: EXIT.usage,
    });
  return v;
}

/** The script a build runs: `dist/cli.js` (a package build) or `cli.js`. */
async function entryOf(dir: string): Promise<string> {
  for (const rel of ['dist/cli.js', 'cli.js']) if (await lstatOrUndefined(path.join(dir, rel))) return rel;
  throw new AgentenvError('bad-build', `${dir} has no dist/cli.js`, { exitCode: EXIT.usage });
}

/** The launcher: builtins only, except asking each `node` on PATH whether it's 22 or newer. */
export function launcherText(root: string, realRootPath: string, version: string, entry: string): string {
  const dir = buildDir(root, version);
  const own = [...new Set([root, realRootPath])].flatMap((r) => [shq(r), `${shq(r)}/*`]).join('|');
  return (
    [
      '#!/bin/sh',
      `${LAUNCHER_MARK}${version}`,
      '# The agentenv command: runs its build with the first Node.js 22 or newer on PATH. Written by agentenv.',
      `d=${shq(dir)}`,
      'rest=${PATH-}:',
      'while [ -n "$rest" ]; do',
      '  e=${rest%%:*}',
      '  rest=${rest#*:}',
      `  case $e in ''|.|[!/]*|${own}) continue ;; esac`,
      '  [ -f "$e/node" ] && [ -x "$e/node" ] || continue',
      `  if "$e/node" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 3)' 2>/dev/null; then`,
      `    exec "$e/node" "$d/${entry}" "$@"`,
      '  fi',
      'done',
      `printf '%s\\n' ${shq(NO_NODE_LINE)} >&2`,
      `exit ${NO_NODE_EXIT}`,
    ].join('\n') + '\n'
  );
}

/** The version the launcher in `<root>/bin` runs; null when there is none, or it isn't agentenv's launcher. */
export async function installedVersion(o: { root?: string; env?: Env } = {}): Promise<string | null> {
  const text = await readTextOrUndefined(launcherFile(rootFrom(o))).catch(() => undefined);
  const m = new RegExp(`^${LAUNCHER_MARK}(\\d+\\.\\d+\\.\\d+)$`, 'm').exec(text ?? '');
  return m?.[1] ?? null;
}

/**
 * Copies an agentenv build (a folder with its `package.json` and built `dist/`) into
 * `<root>/libexec/agentenv-<version>/` and points `<root>/bin/agentenv` at it. Never over a newer one
 * (`kept: 'newer-installed'`), never over a `bin/agentenv` that isn't its launcher (`kept: 'not-ours'`); keeps one
 * previous build.
 */
export async function installCommand(o: {
  root?: string;
  env?: Env;
  from: string;
}): Promise<{ installed: boolean; version: string; kept?: 'newer-installed' | 'not-ours' }> {
  const root = rootFrom(o);
  const version = await buildVersion(o.from);
  const entry = await entryOf(o.from);
  await ensureRoot(root);
  return withLock(root, async () => {
    const launcher = launcherFile(root);
    const existing = await lstatOrUndefined(launcher);
    const have = await installedVersion({ root });
    if (existing && have === null) return { installed: false, version, kept: 'not-ours' as const };
    if (have !== null && compareVersions(have, version) > 0)
      return { installed: false, version, kept: 'newer-installed' as const };
    const dir = buildDir(root, version);
    const rr = await realRoot(root);
    const text = launcherText(root, rr, version, entry);
    if (
      have === version &&
      (await lstatOrUndefined(path.join(dir, entry))) &&
      (await readTextOrUndefined(launcher)) === text
    )
      return { installed: false, version };
    await ensureDir(path.join(root, 'libexec'), 0o700);
    if (!(await lstatOrUndefined(path.join(dir, entry)))) {
      const tmp = `${dir}.${process.pid}.tmp`;
      await fs.rm(tmp, { recursive: true, force: true });
      await fs.mkdir(tmp, { mode: 0o755 });
      for (const item of ['package.json', 'dist', 'cli.js', 'README.md', 'LICENSE']) {
        const src = path.join(o.from, item);
        if (await lstatOrUndefined(src)) await fs.cp(src, path.join(tmp, item), { recursive: true, dereference: true });
      }
      await writeFileAtomic(path.join(tmp, 'VERSION'), `${version}\n`, 0o644);
      await fs.rm(dir, { recursive: true, force: true });
      await fs.rename(tmp, dir);
    }
    await ensureDir(path.join(root, 'bin'), 0o755);
    await writeFileAtomic(launcher, text, 0o755);
    // Keep this build and the one before it.
    const builds = (await fs.readdir(path.join(root, 'libexec')))
      .map((n) => /^agentenv-(\d+\.\d+\.\d+)$/.exec(n)?.[1])
      .filter((v): v is string => v !== undefined)
      .sort((a, b) => compareVersions(b, a));
    const keep = new Set([version, builds.find((v) => compareVersions(v, version) < 0)].filter(Boolean));
    for (const v of builds)
      if (!keep.has(v) && compareVersions(v, version) < 0)
        await fs.rm(buildDir(root, v), { recursive: true, force: true });
    return { installed: true, version };
  });
}
