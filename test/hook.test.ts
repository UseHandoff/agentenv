import fs from 'node:fs/promises';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { loadSetup } from '../src/setup.ts';

import { CLI, fakeOutput, POSIX, sandbox, type Sandbox } from './helpers/sandbox.ts';

let sb: Sandbox;
let acme: string;
let plain: string;
let work: { claude: string; codex: string };
let personal: string;
let binDir: string;

const exists = async (f: string) => !!(await fs.stat(f).catch(() => null));
const find = async (names: string[]) => {
  for (const n of names) if (await exists(n)) return n;
  return undefined;
};
const ZSH = POSIX ? await find(['/bin/zsh', '/usr/bin/zsh']) : undefined;
const BASH = POSIX ? await find(['/bin/bash', '/usr/bin/bash']) : undefined;
const FISH = POSIX ? await find(['/usr/bin/fish', '/usr/local/bin/fish', '/opt/homebrew/bin/fish']) : undefined;

beforeAll(async () => {
  if (!POSIX) return;
  sb = await sandbox();
  acme = await sb.mkdir('home/Code/acme');
  plain = await sb.mkdir('home/Code/plain');
  // `agentenv` on PATH, as an install would provide.
  binDir = await sb.mkdir('bin');
  await fs.writeFile(path.join(binDir, 'agentenv'), `#!/bin/sh\nexec '${process.execPath}' '${CLI}' "$@"\n`, {
    mode: 0o755,
  });
  for (const args of [['init'], ['add', 'work', '--label', 'work'], ['add', 'personal', '--tools', 'claude']]) {
    const r = await sb.run(args);
    expect(r.code, r.stderr).toBe(0);
  }
  expect((await sb.run(['local', 'work'], { cwd: acme })).code).toBe(0);
  const cfg = JSON.parse(JSON.stringify(await loadSetup({ root: sb.root })));
  work = { claude: cfg.profiles.work.tools.claude.dir, codex: cfg.profiles.work.tools.codex.dir };
  personal = cfg.profiles.personal.tools.claude.dir;
});
afterAll(() => sb?.cleanup());

const show = (tag: string, shell: 'posix' | 'fish' = 'posix') =>
  shell === 'fish'
    ? `printf '%s\\n' "${tag}:$CLAUDE_CONFIG_DIR:$CODEX_HOME:$AGENTENV_ACTIVE:$AGENTENV_PROFILE"`
    : `printf '%s\\n' "${tag}:\${CLAUDE_CONFIG_DIR-}:\${CODEX_HOME-}:\${AGENTENV_ACTIVE-}:\${AGENTENV_PROFILE-}"`;

function lines(stdout: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const l of stdout.split('\n')) {
    const [tag, ...rest] = l.split(':');
    if (tag && /^[A-Z]$/.test(tag)) out[tag] = rest;
  }
  return out;
}

function shellEnv(extra: Record<string, string> = {}) {
  return { PATH: `${binDir}:${sb.env.PATH}`, ...extra };
}

describe.skipIf(!POSIX)('hook files', () => {
  it('pass a syntax check', async () => {
    if (ZSH) expect((await sb.spawn(ZSH, ['-n', path.join(sb.root, 'shell', 'agentenv.zsh')])).code).toBe(0);
    if (BASH) expect((await sb.spawn(BASH, ['-n', path.join(sb.root, 'shell', 'agentenv.bash')])).code).toBe(0);
    if (FISH) {
      const r = await sb.spawn(FISH, ['--no-execute', path.join(sb.root, 'shell', 'agentenv.fish')]);
      expect(r.code, r.stderr).toBe(0);
    }
    for (const f of ['agentenv.zsh', 'agentenv.bash', 'agentenv.fish']) {
      const text = await fs.readFile(path.join(sb.root, 'shell', f), 'utf8');
      if (f !== 'agentenv.fish') expect(text).not.toMatch(/\$\((?!\()/); // arithmetic $(( )) is fine
      expect(text).not.toContain('`');
    }
  });
});

for (const [name, shellPath, prompt] of [
  ['zsh', ZSH, ''],
  ['bash', BASH, '_agentenv_prompt'],
] as const) {
  describe.skipIf(!shellPath)(`${name} hook`, () => {
    const hook = () => path.join(sb.root, 'shell', `agentenv.${name}`);
    const interactive = (script: string, env: Record<string, string> = {}) =>
      sb.spawn(
        shellPath ?? '',
        name === 'zsh' ? ['-f', '-i', '-c', script] : ['--norc', '--noprofile', '-i', '-c', script],
        { cwd: sb.home, env: shellEnv(env) },
      );
    const cd = (dir: string) => `cd '${dir}'; ${prompt}`;

    it('exports the folder variables on cd and unsets only what it set', async () => {
      const r = await interactive(
        [`. '${hook()}'`, show('A'), cd(acme), show('B'), cd(plain), show('C'), 'printf "P:%s\\n" "$PATH"'].join('\n'),
        { ANTHROPIC_API_KEY: 'sk-secret-value' },
      );
      const o = lines(r.stdout);
      expect(o.A).toEqual(['', '', '', '']);
      expect(o.B).toEqual([work.claude, work.codex, 'work', '']);
      expect(o.C).toEqual(['', '', '', '']);
      expect(o.P?.[0]).toBe(sb.shims);
      expect(r.stderr).toContain(`agentenv: work (${acme}/.agentenv)`);
      // The credential note is init's and doctor's job: no note in every new shell.
      expect(r.stderr).not.toMatch(/ANTHROPIC_API_KEY/);
      expect(r.stdout + r.stderr).not.toContain('sk-secret-value');
    });

    it('leaves a hand-set variable alone', async () => {
      const r = await interactive(
        [`export CLAUDE_CONFIG_DIR=/hand/set`, `. '${hook()}'`, cd(acme), show('A'), cd(plain), show('B')].join('\n'),
      );
      const o = lines(r.stdout);
      expect(o.A).toEqual(['/hand/set', work.codex, 'work', '']);
      expect(o.B).toEqual(['/hand/set', '', '', '']);
    });

    it('makes "agentenv shell" work and rejects unknown names', async () => {
      const r = await interactive(
        [
          `. '${hook()}'`,
          cd(acme),
          'agentenv shell personal',
          show('A'),
          'agentenv shell nope; printf "S:%s\\n" "$?"',
          'agentenv shell --unset',
          show('B'),
        ].join('\n'),
      );
      const o = lines(r.stdout);
      expect(o.A).toEqual([personal, '', 'personal', 'personal']);
      expect(o.S).toEqual(['64']);
      expect(o.B).toEqual([work.claude, work.codex, 'work', '']);
    });

    it('re-sources itself after a config change', async () => {
      const r = await interactive(
        [
          `. '${hook()}'`,
          cd(plain),
          'agentenv local personal >/dev/null',
          show('A'),
          'agentenv local --unset >/dev/null',
          show('B'),
        ].join('\n'),
      );
      const o = lines(r.stdout);
      expect(o.A?.[0]).toBe(personal);
      expect(o.B?.[0]).toBe('');
    });

    it('is silent and exports nothing in non-interactive shells (but still puts the shims on PATH)', async () => {
      const r = await sb.spawn(
        shellPath ?? '',
        [
          '-c',
          [
            `. '${hook()}'`,
            `cd '${acme}'`,
            show('A'),
            'printf "P:%s\\n" "$PATH"',
            'type agentenv >/dev/null 2>&1 && echo F:function',
          ].join('\n'),
        ],
        {
          cwd: acme,
          env: shellEnv({ ANTHROPIC_API_KEY: 'x' }),
        },
      );
      const o = lines(r.stdout);
      expect(o.A).toEqual(['', '', '', '']);
      expect(o.P?.[0]).toBe(sb.shims);
      expect(r.stderr).toBe('');
    });

    it('moves the shims to the front of PATH only once', async () => {
      const r = await sb.spawn(shellPath ?? '', ['-c', `. '${hook()}'; . '${hook()}'; printf '%s\\n' "$PATH"`], {
        env: shellEnv(),
      });
      const parts = r.stdout.trim().split(':');
      expect(parts[0]).toBe(sb.shims);
      expect(parts.filter((p) => p === sb.shims)).toHaveLength(1);
    });
  });
}

/** Config changes made while a shell with the hook is open (each test gets its own sandbox). */
for (const [name, shellPath, prompt] of [
  ['zsh', ZSH, ''],
  ['bash', BASH, '_agentenv_prompt'],
] as const) {
  describe.skipIf(!shellPath)(`${name} hook after config changes`, () => {
    let s: Sandbox;
    let bin: string;
    let dirs: { acme: string; side: string; noted: string };
    let folders: { work: string; personal: string };
    beforeEach(async () => {
      s = await sandbox();
      dirs = {
        acme: await s.mkdir('home/Code/acme'),
        side: await s.mkdir('home/Code/side'),
        noted: await s.mkdir('home/Code/noted'),
      };
      bin = await s.mkdir('bin');
      await fs.writeFile(path.join(bin, 'agentenv'), `#!/bin/sh\nexec '${process.execPath}' '${CLI}' "$@"\n`, {
        mode: 0o755,
      });
      for (const args of [['init'], ['add', 'work', '--label', 'work'], ['add', 'personal'], ['global', 'personal']]) {
        const r = await s.run(args);
        expect(r.code, r.stderr).toBe(0);
      }
      expect((await s.run(['local', 'work'], { cwd: dirs.acme })).code).toBe(0);
      await fs.writeFile(path.join(dirs.noted, '.agentenv'), '# our client account\nwork\n');
      expect((await s.run(['trust'], { cwd: dirs.noted })).code).toBe(0);
      const cfg = JSON.parse(JSON.stringify(await loadSetup({ root: s.root })));
      folders = { work: cfg.profiles.work.tools.claude.dir, personal: cfg.profiles.personal.tools.claude.dir };
    });
    afterEach(() => s?.cleanup());

    const run = (script: string[], env: Record<string, string> = {}) =>
      s.spawn(
        shellPath ?? '',
        name === 'zsh'
          ? ['-f', '-i', '-c', script.join('\n')]
          : ['--norc', '--noprofile', '-i', '-c', script.join('\n')],
        { cwd: s.home, env: { PATH: `${bin}:${s.env.PATH}`, ANTHROPIC_API_KEY: 'sk-kept-out', ...env } },
      );
    const src = () => `. '${path.join(s.root, 'shell', `agentenv.${name}`)}'`;
    const go = (dir: string) => `cd '${dir}'; ${prompt}`;

    it('rename: the hook takes back what it exported, and claude follows the folder again', async () => {
      const r = await run([
        src(),
        go(dirs.acme),
        show('A'),
        'agentenv rename work job >/dev/null',
        show('B'),
        go(dirs.side),
        show('C'),
        'claude',
      ]);
      const o = lines(r.stdout);
      expect(o.A?.slice(0, 1).concat(o.A?.slice(2, 3) ?? [])).toEqual([folders.work, 'work']);
      expect(o.B?.[2]).toBe('job'); // the pin agentenv wrote was renamed too
      expect(o.C?.[0]).toBe(folders.personal);
      expect(o.C?.[2]).toBe('personal');
      const tool = fakeOutput(r.stdout);
      expect(tool.env.CLAUDE_CONFIG_DIR).toBe(folders.personal);
      expect(tool.env).not.toHaveProperty('ANTHROPIC_API_KEY');
      expect(r.stderr).toContain(`agentenv: personal (${s.root}/profile)`);
    });

    it('remove: values the hook exported for a removed profile are not treated as hand-set', async () => {
      const r = await run([src(), go(dirs.acme), 'agentenv remove work >/dev/null', show('A'), 'claude']);
      const o = lines(r.stdout);
      expect(o.A?.[0]).toBe(folders.personal);
      const tool = fakeOutput(r.stdout);
      expect(tool.env.CLAUDE_CONFIG_DIR).toBe(folders.personal);
      expect(tool.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    });

    it('a shell opened before the rename (old values inherited) gets the right folder from the shims', async () => {
      // An IDE or a nested shell started earlier: it still has the old values and marker.
      const r1 = await s.run(['rename', 'work', 'job']);
      expect(r1.code, r1.stderr).toBe(0);
      const tool = fakeOutput(
        (
          await s.spawn('/bin/sh', ['-c', 'claude'], {
            cwd: dirs.side,
            env: { CLAUDE_CONFIG_DIR: folders.work, AGENTENV_ACTIVE: 'work', ANTHROPIC_API_KEY: 'k' },
          })
        ).stdout,
      );
      expect(tool.env.CLAUDE_CONFIG_DIR).toBe(folders.personal);
      expect(tool.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    });

    it('a folder whose profile is unknown unsets what the hook exported', async () => {
      // The pin has a comment, so rename leaves it alone; with --no-alias the old name no longer exists.
      const r = await run([
        src(),
        go(dirs.acme),
        'agentenv rename work job --no-alias >/dev/null',
        go(dirs.noted),
        show('A'),
        'export CLAUDE_CONFIG_DIR=/hand/set',
        go(dirs.side),
        go(dirs.noted),
        show('B'),
      ]);
      const o = lines(r.stdout);
      expect(o.A).toEqual(['', '', '', '']);
      expect(o.B?.[0]).toBe('/hand/set'); // a hand-set value is still left alone
      expect(r.stderr).toMatch(/unknown profile "work" here/);
    });

    it('re-sourcing keeps track of what it exported (no "hand-set" after a config change)', async () => {
      const r = await run([src(), go(dirs.acme), src(), src(), go(dirs.side), show('A')]);
      expect(lines(r.stdout).A?.[0]).toBe(folders.personal);
    });

    it('still loads when an alias named agentenv exists (the README used to suggest one)', async () => {
      const r = await run([`alias agentenv='echo via-alias'`, src(), go(dirs.acme), show('A')]);
      expect(r.stderr).not.toMatch(/parse error|syntax error/);
      expect(lines(r.stdout).A?.[0]).toBe(folders.work);
    });

    it('follows a symlinked folder to its pin without an "untrusted" warning', async () => {
      const link = path.join(s.home, 'acme-link');
      await fs.symlink(dirs.acme, link);
      const r = await run([src(), go(link), show('A')]);
      expect(lines(r.stdout).A?.[0]).toBe(folders.work);
      expect(r.stderr).not.toMatch(/untrusted/);
    });
  });
}

describe.skipIf(!FISH)('fish hook', () => {
  it('exports the folder variables on cd', async () => {
    const hook = path.join(sb.root, 'shell', 'agentenv.fish');
    const r = await sb.spawn(
      FISH ?? '',
      [
        '--no-config',
        '-i',
        '-c',
        [
          `source '${hook}'`,
          show('A', 'fish'),
          `cd '${acme}'`,
          show('B', 'fish'),
          `cd '${plain}'`,
          show('C', 'fish'),
          'agentenv shell personal',
          show('D', 'fish'),
        ].join('; '),
      ],
      { cwd: sb.home, env: shellEnv() },
    );
    const o = lines(r.stdout);
    expect(o.A, r.stderr).toEqual(['', '', '', '']);
    expect(o.B).toEqual([work.claude, work.codex, 'work', '']);
    expect(o.C).toEqual(['', '', '', '']);
    expect(o.D).toEqual([personal, '', 'personal', 'personal']);
  });

  it('clears the folder it exported when the profile here is unknown', async () => {
    const hook = path.join(sb.root, 'shell', 'agentenv.fish');
    const script = [
      `source '${hook}'`,
      `cd '${acme}'`,
      show('A', 'fish'),
      'set -gx AGENTENV_PROFILE gone',
      '_agentenv_hook',
      show('B', 'fish'),
    ].join('; ');
    const r = await sb.spawn(FISH ?? '', ['--no-config', '-i', '-c', script], { cwd: sb.home, env: shellEnv() });
    const o = lines(r.stdout);
    expect(o.A, r.stderr).toEqual([work.claude, work.codex, 'work', '']);
    expect(o.B, r.stderr).toEqual(['', '', '', 'gone']);
  });
});
