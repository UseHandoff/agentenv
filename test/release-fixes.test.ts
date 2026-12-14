import fs from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { bakedRealPath } from '../src/gen/shim.ts';
import { createProfile } from '../src/profiles.ts';
import { fakeOutput, POSIX, runOk, sandbox, writeFakeTool, type Sandbox } from './helpers/sandbox.ts';

let sb: Sandbox;

beforeEach(async () => {
  sb = await sandbox();
});
afterEach(() => sb.cleanup());

const ok = (args: string[], opts?: Parameters<typeof runOk>[2]) => runOk(sb, args, opts);

const baked = async () => bakedRealPath(await fs.readFile(path.join(sb.shims, 'claude'), 'utf8'));

describe.skipIf(!POSIX)('a change never gives the shim a project’s own binary', () => {
  let project: string;
  let projectBin: string;
  let env: Record<string, string>;

  beforeEach(async () => {
    const side = await sb.mkdir('home/.claude-side');
    await ok(['init']);
    await ok(['add', 'one']);
    await ok(['link', 'two', '--claude', side]);
    project = await sb.mkdir('home/Code/app');
    projectBin = await sb.mkdir('home/Code/app/node_modules/.bin');
    await writeFakeTool(projectBin, 'claude');
    env = { PATH: `${projectBin}:${sb.env.PATH ?? ''}` };
    await fs.rm(path.join(sb.fakeBin, 'claude'));
  });

  it.each([
    ['add', ['add', 'new']],
    ['link', ['link', 'new', '--claude', '~side']],
    ['rename', ['rename', 'one', 'new']],
    ['remove', ['remove', 'one']],
    ['local', ['local', 'one']],
  ])('%s, when the binary the shim ran is gone', async (_, args) => {
    const other = await sb.mkdir('home/.claude-other');
    const r = await ok(
      args.map((a) => (a === '~side' ? other : a)),
      { cwd: project, env },
    );
    expect(await baked()).toBeUndefined();
    expect(r.stderr).toContain(`not using ${projectBin}/claude for claude`);
    expect(r.stderr).toMatch(/is gone and claude is not on PATH/);
  });

  it('says so when a shim moves to another binary', async () => {
    const bin = await sb.mkdir('other-bin');
    const next = await writeFakeTool(bin, 'claude');
    const r = await ok(['add', 'new'], { env: { PATH: `${sb.env.PATH ?? ''}:${bin}` } });
    expect(r.stderr).toContain(`the claude shim now runs ${next}`);
    expect(await baked()).toBe(next);
  });

  it('holds for the library too', async () => {
    const cwd = process.cwd();
    process.chdir(project);
    try {
      await createProfile('new', { root: sb.root, env: { ...sb.env, ...env } });
    } finally {
      process.chdir(cwd);
    }
    expect(await baked()).toBeUndefined();
  });
});

describe.skipIf(!POSIX)('commands', () => {
  it('login --profile without a name stops, and signs in to nothing', async () => {
    await ok(['init']);
    await ok(['add', 'work']);
    await ok(['global', 'work']);
    for (const args of [
      ['login', 'claude', '--profile'],
      ['login', 'claude', '-p'],
      ['login', 'claude', '--profile='],
    ]) {
      const r = await sb.run(args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.stdout).toBe('');
    }
    expect((await sb.run(['login', 'claude', '--profile'])).stderr).toContain('--profile needs a value');
    expect(JSON.parse((await ok(['login', 'claude', '-p', 'work'])).stdout)).toMatchObject({ argv: ['auth', 'login'] });
  });

  it('login keeps the first choice for nested runs, like the shims', async () => {
    const dir = await sb.mkdir('home/Code/app');
    await ok(['init']);
    await ok(['add', 'cx', '--tools', 'codex']);
    await ok(['add', 'cl', '--tools', 'claude']);
    await ok(['global', 'cl']);
    await ok(['local', 'cx'], { cwd: dir });
    const { env } = fakeOutput((await ok(['login', 'claude'], { cwd: dir })).stdout);
    expect(env.CLAUDE_CONFIG_DIR).toBe(path.join(sb.root, 'profiles', 'cl', 'claude'));
    expect(env.AGENTENV_PROFILE).toBe('cx');
  });

  it('init says "it already was" only the second time', async () => {
    expect((await ok(['init'])).stdout).not.toContain('it already was');
    expect((await ok(['init'])).stdout).toContain('it already was');
  });

  it('add --copy-from takes another name for a profile, and a wrong one makes nothing', async () => {
    await ok(['add', 'work']);
    await sb.write('home/.agentenv/profiles/work/claude/CLAUDE.md', 'hello\n');
    await fs.symlink('work', path.join(sb.root, 'profiles', 'w'));
    expect((await ok(['add', 'copy', '--copy-from', 'w'])).stdout).toContain('CLAUDE.md');
    const r = await sb.run(['add', 'bad', '--copy-from', 'nope']);
    expect(r.code).toBe(2);
    await expect(fs.lstat(path.join(sb.root, 'profiles', 'bad'))).rejects.toThrow(/ENOENT/);
  });

  it('init --print and doctor name the startup file init would use', async () => {
    const zdot = await sb.mkdir('home/zdot');
    const env = { SHELL: '/bin/zsh', ZDOTDIR: zdot };
    expect((await ok(['init', '--print'], { env })).stdout).toContain('~/zdot/.zshrc');
    const r = await sb.run(['doctor', '--no-versions'], { env: { ...env, PATH: '/usr/bin:/bin' } });
    expect(r.stdout).toContain('at the end of ~/zdot/.zshrc');
  });

  it('doctor reports a broken other name once', async () => {
    await ok(['init']);
    await fs.mkdir(path.join(sb.root, 'profiles'), { recursive: true });
    await fs.symlink('ghost', path.join(sb.root, 'profiles', 'bad'));
    const r = await sb.run(['doctor', '--no-versions', '--json']);
    const { checks } = JSON.parse(r.stdout) as { checks: Array<{ message: string }> };
    expect(checks.filter((c) => c.message.includes('ghost'))).toHaveLength(1);
  });

  it('current says once that an old setup will move', async () => {
    await sb.write('home/.agentenv/config.json', '{"version":1,"profiles":{}}');
    expect((await ok(['current'])).stderr.match(/moves to folders/g)).toHaveLength(1);
  });
});
