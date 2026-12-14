import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { installCommand, installedVersion, launcherFile, NO_NODE_EXIT, NO_NODE_LINE } from '../src/install.ts';
import { VERSION } from '../src/version.ts';
import { POSIX, REPO } from './helpers/sandbox.ts';

/**
 * The `agentenv` command in `<root>/bin` (L42): the launcher runs the build with a `node` 22 or newer from PATH,
 * refuses an older one and none with its line and exit 69, never replaces a newer build or a `bin/agentenv` from
 * elsewhere, and keeps one previous build. A temp root, and stand-in `node` programs.
 */
let base: string;
let root: string;
let build: string;

/** A build folder like the published package: package.json (with the version) and dist/. */
async function makeBuild(version: string): Promise<string> {
  const dir = path.join(base, `build-${version}`);
  await fs.mkdir(dir, { recursive: true });
  const pkg = JSON.parse(await fs.readFile(path.join(REPO, 'package.json'), 'utf8')) as Record<string, unknown>;
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ ...pkg, version }));
  await fs.cp(path.join(REPO, 'dist'), path.join(dir, 'dist'), { recursive: true });
  return dir;
}

/** A stand-in `node` that says it is version `major`, then runs the real Node for anything else. */
async function fakeNode(dir: string, major: number): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'node');
  await fs.writeFile(
    file,
    `#!/bin/sh\nif [ "$1" = -e ]; then [ ${major} -ge 22 ] && exit 0; exit 3; fi\nexec '${process.execPath}' "$@"\n`,
    { mode: 0o755 },
  );
  return dir;
}

function run(file: string, args: string[], env: Record<string, string>) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(file, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentenv-install-')));
  root = path.join(base, 'home', '.agentenv');
  build = await makeBuild(VERSION);
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

describe.skipIf(!POSIX)('installCommand', () => {
  it('copies the build into libexec and points bin/agentenv at it; the launcher runs it with node 22', async () => {
    expect(await installedVersion({ root })).toBeNull();
    expect(await installCommand({ root, from: build })).toEqual({ installed: true, version: VERSION });
    expect(await installedVersion({ root })).toBe(VERSION);
    expect(await fs.readFile(path.join(root, 'libexec', `agentenv-${VERSION}`, 'VERSION'), 'utf8')).toBe(
      `${VERSION}\n`,
    );
    const node22 = await fakeNode(path.join(base, 'node22'), 22);
    const r = await run(launcherFile(root), ['--version'], {
      PATH: `${node22}:/usr/bin:/bin`,
      HOME: path.join(base, 'home'),
    });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(VERSION);
    // The same build again: nothing to do.
    expect(await installCommand({ root, from: build })).toEqual({ installed: false, version: VERSION });
  });

  it('refuses a node 20 and a missing node, with its line and exit 69', async () => {
    await installCommand({ root, from: build });
    const node20 = await fakeNode(path.join(base, 'node20'), 20);
    for (const PATH of [`${node20}:/nonexistent`, '/nonexistent']) {
      const r = await run(launcherFile(root), ['--version'], { PATH });
      expect(r.code).toBe(NO_NODE_EXIT);
      expect(r.stderr.trim()).toBe(NO_NODE_LINE);
    }
  });

  it('never replaces a newer build, keeps one previous build, and never writes over a bin/agentenv from elsewhere', async () => {
    const newer = await makeBuild('999.0.0');
    const newest = await makeBuild('999.1.0');
    await installCommand({ root, from: build });
    await installCommand({ root, from: newer });
    expect(await installedVersion({ root })).toBe('999.0.0');
    expect(await installCommand({ root, from: build })).toEqual({
      installed: false,
      version: VERSION,
      kept: 'newer-installed',
    });
    expect(await installedVersion({ root })).toBe('999.0.0');
    await installCommand({ root, from: newest });
    expect((await fs.readdir(path.join(root, 'libexec'))).sort()).toEqual(['agentenv-999.0.0', 'agentenv-999.1.0']);
    // A bin/agentenv someone else put there.
    const other = path.join(base, 'other-root');
    await fs.mkdir(path.join(other, 'bin'), { recursive: true });
    await fs.writeFile(path.join(other, 'bin', 'agentenv'), '#!/bin/sh\necho mine\n', { mode: 0o755 });
    expect(await installCommand({ root: other, from: build })).toEqual({
      installed: false,
      version: VERSION,
      kept: 'not-ours',
    });
    expect(await fs.readFile(path.join(other, 'bin', 'agentenv'), 'utf8')).toBe('#!/bin/sh\necho mine\n');
  });

  it('refuses a folder that is not a build', async () => {
    const empty = path.join(base, 'empty');
    await fs.mkdir(empty);
    await expect(installCommand({ root, from: empty })).rejects.toMatchObject({ code: 'bad-build' });
  });
});
