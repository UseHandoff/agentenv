import fs from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { BLOCK_END, BLOCK_START } from '../src/shell-init.ts';
import { fakeOutput, firstFile, POSIX, posixShells, runOk, sandbox, type Sandbox } from './helpers/sandbox.ts';

/** What the review before the first public release found, through the command line, the shims and the bash hook. */
const SHELLS = await posixShells();
const BASH = await firstFile(['/bin/bash', '/usr/bin/bash']);

let sb: Sandbox;
let side: string;

beforeEach(async () => {
  if (!POSIX) return;
  sb = await sandbox();
  side = await sb.mkdir('home/.claude-side');
  await ok(['init']);
  await ok(['add', 'work']);
  await ok(['link', 'side', '--claude', side]);
});
afterEach(() => sb?.cleanup());

const ok = (args: string[], opts?: Parameters<typeof runOk>[2]) => runOk(sb, args, opts);

describe.skipIf(!POSIX)('choosing', () => {
  it('a folder rule is refused where an approved .agentenv for another profile wins', async () => {
    const cwd = await sb.mkdir('home/Code/app');
    await ok(['local', 'work'], { cwd });
    const r = await sb.run(['local', '--no-file', 'side'], { cwd });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('says "work", and it wins over a folder rule here');
    expect((await ok(['local'], { cwd })).stdout).toMatch(/^work \(set by /);
    await ok(['local', '--unset'], { cwd });
    await ok(['local', '--no-file', 'side'], { cwd });
    expect((await ok(['local'], { cwd })).stdout).toBe(`side (set by a folder rule for ${cwd})\n`);
  });

  it.each(['work', 'side'])('"system" in a run of %s is your normal setup', async (name) => {
    const env = fakeOutput((await ok(['exec', '--profile', name, 'claude'])).stdout).env;
    expect(env.CLAUDE_CONFIG_DIR).toBeTruthy();
    const exec = await ok(['exec', '--profile', 'system', 'claude'], { env });
    expect(fakeOutput(exec.stdout).env.CLAUDE_CONFIG_DIR).toBeUndefined();
    for (const sh of SHELLS) {
      const shim = path.join(sb.shims, 'claude');
      const first = fakeOutput((await sb.spawn(sh, [shim], { env: { AGENTENV_PROFILE: name } })).stdout).env;
      expect(first.CLAUDE_CONFIG_DIR, sh).toBe(env.CLAUDE_CONFIG_DIR);
      const r = await sb.spawn(sh, [shim], { env: { ...first, AGENTENV_PROFILE: 'system' } });
      expect(fakeOutput(r.stdout).env.CLAUDE_CONFIG_DIR, sh).toBeUndefined();
    }
    // One set by hand stays, as if agentenv weren't installed.
    const mine = await ok(['exec', '--profile', 'system', 'claude'], { env: { CLAUDE_CONFIG_DIR: side } });
    expect(fakeOutput(mine.stdout).env.CLAUDE_CONFIG_DIR).toBe(side);
  });

  it('AGENTENV_DIR with ".." starts in that folder, not in the one you are in', async () => {
    const b = await sb.mkdir('home/a/b');
    const x = await sb.mkdir('home/a/x');
    await ok(['local', 'work'], { cwd: b });
    const cases: Array<[string, string, string]> = [
      ['../x', b, 'system'],
      ['./../x/.', b, 'system'],
      ['../b', x, 'work'],
      [`${x}/..//b/`, x, 'work'],
      ['../../../../../../../../../../../../../../..', b, 'system'],
    ];
    for (const [AGENTENV_DIR, cwd, want] of cases) {
      const env = { AGENTENV_DIR };
      expect((await ok(['profile-name'], { cwd, env })).stdout.trim(), AGENTENV_DIR).toBe(want);
      for (const sh of SHELLS) {
        const r = await sb.spawn(sh, [path.join(sb.shims, 'claude')], { cwd, env });
        expect(fakeOutput(r.stdout).env.AGENTENV_PROFILE, `${sh} ${AGENTENV_DIR}`).toBe(want);
      }
    }
  });

  it('prefix --tool prints a folder set by hand', async () => {
    const r = await ok(['prefix', '--tool', 'claude'], { env: { CLAUDE_CONFIG_DIR: '/tmp/mine' } });
    expect(r.stdout).toBe('/tmp/mine\n');
  });
});

describe.skipIf(!POSIX)('names and plugins', () => {
  it('renaming another name keeps the old one, unless --no-alias', async () => {
    const aliases = async () => {
      const { profiles } = JSON.parse((await ok(['profiles', '--json'])).stdout) as {
        profiles: Array<{ name: string; aliasOf?: string }>;
      };
      return Object.fromEntries(profiles.filter((p) => p.aliasOf).map((p) => [p.name, p.aliasOf]));
    };
    await ok(['rename', 'side', 's2']);
    await ok(['rename', 'side', 's3']);
    expect(await aliases()).toEqual({ side: 's2', s3: 's2' });
    await ok(['rename', 's3', 's4', '--no-alias']);
    expect(await aliases()).toEqual({ side: 's2', s4: 's2' });
    const bare = JSON.parse((await ok(['profiles', '--json', '--skip-aliases'])).stdout) as {
      profiles: Array<{ name: string }>;
    };
    expect(bare.profiles.map((p) => p.name)).toEqual(['s2', 'work']);
  });

  it('plugins under your home folder run from your home folder, and a project’s own never do', async () => {
    const bin = await sb.mkdir('home/bin');
    await sb.write('home/bin/agentenv-foo', '#!/bin/sh\necho foo\n', 0o755);
    const env = { PATH: `${bin}:${sb.env.PATH ?? ''}` };
    expect((await ok(['foo'], { cwd: sb.home, env })).stdout).toBe('foo\n');
    expect((await sb.run(['foo'], { cwd: bin, env })).code).toBe(2);
  });
});

describe.skipIf(!POSIX)('startup files', () => {
  const rc = () => path.join(sb.home, '.zshrc');

  it('init and init --remove never take your lines, after a start line that lost its end', async () => {
    const mine = `one\n${BLOCK_START}\nkeep=me\n`;
    await fs.writeFile(rc(), mine);
    await ok(['init', 'zsh']);
    expect(await fs.readFile(rc(), 'utf8')).toContain(mine);
    await ok(['init', 'zsh']);
    await ok(['init', '--remove', 'zsh']);
    expect(await fs.readFile(rc(), 'utf8')).toBe(mine);
  });

  it('keep every byte that is not valid UTF-8', async () => {
    const mine = Buffer.concat([Buffer.from('x=é\ny='), Buffer.from([0xe9, 0xff]), Buffer.from('\n')]);
    await fs.writeFile(rc(), mine);
    await ok(['init', 'zsh']);
    expect((await fs.readFile(rc())).subarray(0, mine.length).equals(mine)).toBe(true);
    await ok(['init', '--remove', 'zsh']);
    expect((await fs.readFile(rc())).equals(mine)).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)(
    'say so when a file can’t be written, and never replace an unreadable one',
    async () => {
      await ok(['init', 'zsh']);
      await fs.chmod(rc(), 0o444);
      const r = await sb.run(['init', '--remove', 'zsh']);
      expect(r.code).toBe(1);
      expect(r.stdout).not.toContain('There was no');
      expect(r.stderr).toContain(`from "${BLOCK_START}" to "${BLOCK_END}"`);
      await fs.chmod(rc(), 0o644);
      await fs.writeFile(rc(), 'mine\n');
      await fs.chmod(rc(), 0o200);
      expect((await ok(['init', 'zsh'])).stdout).toContain("Couldn't write");
      await fs.chmod(rc(), 0o644);
      expect(await fs.readFile(rc(), 'utf8')).toBe('mine\n');
    },
  );

  it.skipIf(!BASH)('the bash hook leaves the exit status to the rest of PROMPT_COMMAND', async () => {
    const script = [
      "PROMPT_COMMAND='echo st=$?'",
      `. '${path.join(sb.root, 'shell', 'agentenv.bash')}'`,
      'f() { return 7; }',
      'f; eval "$PROMPT_COMMAND"',
    ];
    const r = await sb.spawn(BASH ?? '', ['--norc', '--noprofile', '-i', '-c', script.join('\n')]);
    expect(r.stdout).toContain('st=7');
  });
});
