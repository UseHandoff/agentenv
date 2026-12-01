import fs from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { envFor } from '../src/env.ts';
import { lockFile, withLock } from '../src/lock.ts';
import { createProfile, linkProfile } from '../src/profiles.ts';
import { rehash } from '../src/rehash.ts';
import { resolveProfile } from '../src/resolve.ts';
import { loadSetup, profileFor, renameProfile, unlinkTool } from '../src/setup.ts';
import { fakeOutput, POSIX, sandbox, type Sandbox } from './helpers/sandbox.ts';

/**
 * What keeps one profile's account and folders out of another's: Console folders, hand-set folders, broken links,
 * the lock, and the hook when it's evaluated or runs a plugin.
 */
let sb: Sandbox;
let o: { root: string; env: Record<string, string> };

beforeEach(async () => {
  sb = await sandbox();
  o = { root: sb.root, env: sb.env };
});
afterEach(() => sb.cleanup());

describe.skipIf(!POSIX)('Console folders', () => {
  it("another profile's Console folder never reaches a profile without one; one set by hand stays", async () => {
    await createProfile('a', { ...o, tools: ['claude'] });
    await createProfile('b', { ...o, tools: ['claude'] });
    await fs.mkdir(path.join(sb.root, 'profiles', 'a', 'anthropic'));
    expect((await sb.run(['init', '--print'])).code).toBe(0);
    const setup = await loadSetup(o);
    const ofA = setup.profiles.a?.console?.dir ?? '';
    expect(ofA).not.toBe('');
    for (const [value, want] of [
      [ofA, undefined],
      ['/by/hand', '/by/hand'],
    ] as const) {
      const base = { ...sb.env, ANTHROPIC_CONFIG_DIR: value };
      expect((await envFor('b', 'claude', { root: sb.root, base })).env.ANTHROPIC_CONFIG_DIR).toBe(want);
      const r = await sb.spawn(path.join(sb.shims, 'claude'), [], {
        env: { AGENTENV_PROFILE: 'b', ANTHROPIC_CONFIG_DIR: value },
      });
      expect(fakeOutput(r.stdout).env.ANTHROPIC_CONFIG_DIR).toBe(want);
    }
    const r = await sb.spawn(path.join(sb.shims, 'claude'), [], { env: { AGENTENV_PROFILE: 'a' } });
    expect(fakeOutput(r.stdout).env.ANTHROPIC_CONFIG_DIR).toBe(ofA);
  });
});

describe.skipIf(!POSIX)('hand-set folders', () => {
  it('the shim and resolveProfile agree when AGENTENV_PROFILE has no folder for the tool', async () => {
    await createProfile('only', { ...o, tools: ['claude'] });
    expect((await sb.run(['init', '--print'])).code).toBe(0);
    const env = { ...sb.env, AGENTENV_PROFILE: 'only', CODEX_HOME: '/x/y' };
    const res = await resolveProfile(sb.home, { env, root: sb.root, tool: 'codex' });
    expect(res.source).toEqual({ kind: 'hand-set', variable: 'CODEX_HOME' });
    const r = await sb.spawn(path.join(sb.shims, 'codex'), [], {
      env: { AGENTENV_PROFILE: 'only', CODEX_HOME: '/x/y' },
    });
    expect(fakeOutput(r.stdout).env.CODEX_HOME).toBe('/x/y');
    expect(fakeOutput(r.stdout).env.AGENTENV_PROFILE).toBe('only');
  });
});

describe.skipIf(!POSIX)('broken links in profiles/', () => {
  it('rename and unlink refuse them and touch nothing they point at', async () => {
    const side = await sb.mkdir('home/side');
    const outside = await sb.mkdir('home/outside');
    await fs.mkdir(path.join(outside, 'claude'));
    await linkProfile('work', { claude: side }, o);
    const p = (name: string) => path.join(sb.root, 'profiles', name);
    await fs.symlink('work', p('w'));
    await fs.symlink('w', p('chain'));
    await fs.symlink(outside, p('out'));
    await fs.symlink('gone', p('dangling'));
    for (const name of ['chain', 'out', 'dangling']) {
      await expect(renameProfile(name, 'new', o)).rejects.toMatchObject({ code: 'broken-entry' });
      await expect(fs.lstat(p('new'))).rejects.toThrow();
    }
    expect((await unlinkTool('chain', 'claude', { ...o, expect: side })).why).toBe('unknown');
    expect(await fs.readlink(path.join(p('work'), 'claude'))).toBe(side);
    expect(await fs.readdir(outside)).toEqual(['claude']);
  });

  it('a rename keeps the old name when the profile folder has another file in it', async () => {
    const side = await sb.mkdir('home/side');
    await linkProfile('old', { claude: side }, o);
    await fs.writeFile(path.join(sb.root, 'profiles', 'old', '.DS_Store'), '');
    const r = await renameProfile('old', 'new', o);
    expect(profileFor(r.setup, 'old')?.name).toBe('new');
    expect(profileFor(r.setup, 'old')?.tools.claude?.dir).toBe(side);
    await fs.writeFile(path.join(sb.root, 'profiles', 'new', '.DS_Store'), '');
    const n = await renameProfile('new', 'newer', { ...o, alias: false });
    expect(profileFor(n.setup, 'new')).toBeUndefined();
  });
});

describe('the lock', () => {
  it('lets one writer in at a time, also over a stale lock', async () => {
    await fs.mkdir(sb.root, { recursive: true });
    const file = lockFile(sb.root);
    await fs.writeFile(file, '999999999 long ago\n');
    const old = new Date(Date.now() - 3_600_000);
    await fs.utimes(file, old, old);
    let inside = 0;
    let most = 0;
    await Promise.all(
      Array.from({ length: 12 }, () =>
        withLock(sb.root, async () => {
          most = Math.max(most, ++inside);
          await new Promise((r) => setTimeout(r, 5));
          inside--;
        }),
      ),
    );
    expect(most).toBe(1);
    expect(await fs.readdir(sb.root)).toEqual([]);
  });

  it("never deletes a lock that isn't its own", async () => {
    await fs.mkdir(sb.root, { recursive: true });
    await withLock(sb.root, () => fs.writeFile(lockFile(sb.root), 'another process\n'));
    expect(await fs.readFile(lockFile(sb.root), 'utf8')).toBe('another process\n');
  });

  it.skipIf(!POSIX)('rehash waits for it, and writes the setup as it is then', async () => {
    await createProfile('a', { ...o, tools: ['claude'] });
    const holder = withLock(sb.root, async () => {
      await new Promise((r) => setTimeout(r, 200));
      await expect(fs.lstat(path.join(sb.shims, 'claude'))).rejects.toThrow();
      await fs.writeFile(path.join(sb.root, 'profile'), 'a\n');
    });
    await new Promise((r) => setTimeout(r, 20));
    // Started outside the holder: calls made inside it don't wait for themselves.
    await Promise.all([holder, rehash(o)]);
    expect(await fs.readFile(path.join(sb.shims, 'claude'), 'utf8')).toContain("p='a'");
  });
});

describe.skipIf(!POSIX)('the hook', () => {
  it("printed for eval, doesn't end a non-interactive script", async () => {
    for (const [shell, file] of [
      ['bash', '/bin/bash'],
      ['zsh', '/bin/zsh'],
    ] as const) {
      if (!(await fs.stat(file).catch(() => undefined))) continue;
      const text = (await sb.run(['init', '-', shell])).stdout;
      const hook = await sb.write(`hook.${shell}`, text);
      const script = `eval "$(cat '${hook}')"; echo "reached $PATH"`;
      const r = await sb.spawn(file, shell === 'zsh' ? ['-f', '-c', script] : ['-c', script]);
      expect(r.stdout, r.stderr).toContain(`reached ${sb.shims}:`);
      const i = await sb.spawn(file, [
        ...(shell === 'zsh' ? ['-f'] : ['--norc', '--noprofile']),
        '-i',
        '-c',
        `eval "$(cat '${hook}')"; type agentenv >/dev/null && echo function`,
      ]);
      expect(i.stdout, i.stderr).toContain('function');
    }
  });

  it('runs an sh- plugin without a file in TMPDIR', async () => {
    const bin = await sb.mkdir('home/.agentenv/plugins/p/bin');
    await fs.writeFile(path.join(bin, 'agentenv-sh-hop'), '#!/bin/sh\necho "HOPPED=$1; OTHER=2"\n', { mode: 0o755 });
    expect((await sb.run(['init', '--print'])).code).toBe(0);
    const fakeCli = await sb.mkdir('cli');
    await fs.writeFile(
      path.join(fakeCli, 'agentenv'),
      `#!/bin/sh\n[ "$1" = sh-hop ] && exec '${path.join(bin, 'agentenv-sh-hop')}' "$2"\n`,
      { mode: 0o755 },
    );
    for (const shell of ['bash', 'zsh']) {
      const file = `/bin/${shell}`;
      if (!(await fs.stat(file).catch(() => undefined))) continue;
      const hook = path.join(sb.root, 'shell', `agentenv.${shell}`);
      const r = await sb.spawn(
        file,
        [
          ...(shell === 'zsh' ? ['-f'] : ['--norc', '--noprofile']),
          '-i',
          '-c',
          `. '${hook}'; agentenv hop far; echo "got $HOPPED $OTHER"`,
        ],
        { env: { PATH: `${fakeCli}:${sb.env.PATH}`, TMPDIR: '/nonexistent' } },
      );
      expect(r.stdout, r.stderr).toContain('got far 2');
    }
  });
});
