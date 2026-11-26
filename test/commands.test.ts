import fs from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fakeOutput, POSIX, sandbox, type Sandbox } from './helpers/sandbox.ts';

/**
 * The commands ported from rbenv (L30): profiles and other names, link, prefix, root, shims, whence, the profile-*
 * commands (and rbenv's version-* names), help, commands, completions, plugins, hooks, --debug, AGENTENV_DIR and
 * migrate. A sandboxed HOME, root and fake tools.
 */
let sb: Sandbox;
let acme: string;

beforeEach(async () => {
  sb = await sandbox();
  acme = await sb.mkdir('home/Code/acme');
});
afterEach(() => sb.cleanup());

async function ok(args: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}) {
  const r = await sb.run(args, opts);
  expect(r.code, `agentenv ${args.join(' ')}\n${r.stdout}\n${r.stderr}`).toBe(0);
  return r;
}

describe.skipIf(!POSIX)('profiles, link, prefix, whence', () => {
  beforeEach(async () => {
    await ok(['init']);
    await ok(['add', 'work', '--label', 'work']);
    await sb.mkdir('home/.claude-side');
    await ok(['link', 'side', '--claude', path.join(sb.home, '.claude-side')]);
    await fs.symlink('work', path.join(sb.root, 'profiles', 'w'));
    await ok(['rehash']);
  });

  it('profiles lists system first, aliases as "w -> work", the current one with where it was set', async () => {
    await ok(['local', 'work'], { cwd: acme });
    const r = await ok(['profiles'], { cwd: acme });
    const lines = r.stdout.split('\n');
    expect(lines[0]).toMatch(/^\s+system\s+your normal setup$/);
    expect(r.stdout).toMatch(
      new RegExp(`^\\*\\s+work\\s+\\(work\\)\\s+claude\\s+.*\\(set by ${acme}/\\.agentenv\\)`, 'm'),
    );
    expect(r.stdout).toMatch(/^\s+w -> work\s+another name for "work"$/m);
    expect(r.stdout).toMatch(/side\s+claude\s+.*\.claude-side\s+linked/);
    expect((await ok(['profiles', '--bare'])).stdout).toBe('side\nw\nwork\n');
    expect((await ok(['profiles', '--bare', '--skip-aliases'])).stdout).toBe('side\nwork\n');
    expect((await ok(['versions', '--bare'])).stdout).toBe('side\nw\nwork\n');
    const json = JSON.parse((await ok(['profiles', '--json'])).stdout) as {
      profiles: Array<{ name: string; aliasOf?: string; tools: Record<string, { kind: string }> }>;
    };
    expect(json.profiles.find((p) => p.name === 'w')?.aliasOf).toBe('work');
    expect(json.profiles.find((p) => p.name === 'side')?.tools.claude?.kind).toBe('link');
  });

  it('adopt is another name for link; link refuses a folder another profile uses', async () => {
    const r = await sb.run(['adopt', 'twin', '--claude', path.join(sb.home, '.claude-side')]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/already uses/);
  });

  it('prefix gives a profile folder or the exact folder a tool gets; root, shims, whence', async () => {
    expect((await ok(['prefix', 'work'])).stdout.trim()).toBe(path.join(sb.root, 'profiles', 'work'));
    expect((await ok(['prefix', 'side', '--tool', 'claude'])).stdout.trim()).toBe(path.join(sb.home, '.claude-side'));
    expect((await sb.run(['prefix', 'side', '--tool', 'codex'])).code).toBe(65);
    expect((await ok(['prefix', 'system', '--tool', 'codex'])).stdout.trim()).toBe(path.join(sb.home, '.codex'));
    expect((await sb.run(['prefix', 'nope'])).code).toBe(64);
    expect((await ok(['root'])).stdout.trim()).toBe(sb.root);
    expect((await ok(['shims', '--short'])).stdout).toBe('claude\ncodex\n');
    expect((await ok(['whence', 'codex'])).stdout).toBe('w\nwork\n');
    expect((await ok(['whence', '--path', 'claude'])).stdout).toContain(path.join(sb.home, '.claude-side'));
  });

  it('which and explain say a folder is linked; exec --profile for a tool the profile has not got stops (65)', async () => {
    const ex = await ok(['explain', 'claude'], { env: { AGENTENV_PROFILE: 'side' } });
    expect(ex.stdout).toMatch(new RegExp(`linked +${path.join(sb.home, '.claude-side')}`));
    const r = await sb.run(['exec', '--profile', 'side', 'codex']);
    expect(r.code).toBe(65);
    expect(r.stderr).toMatch(/profile "side" has no codex folder/);
    // An alias runs as its profile.
    const viaAlias = await ok(['exec', '-p', 'w', 'claude']);
    expect(fakeOutput(viaAlias.stdout).env.CLAUDE_CONFIG_DIR).toMatch(/profiles\/work\/claude$/);
  });
});

describe.skipIf(!POSIX)('profile-name, profile-origin, profile-file (and rbenv names)', () => {
  beforeEach(async () => {
    await ok(['init']);
    await ok(['add', 'work']);
  });

  it('answer like rbenv’s version-* commands', async () => {
    await ok(['local', 'work'], { cwd: acme });
    expect((await ok(['profile-name'], { cwd: acme })).stdout).toBe('work\n');
    expect((await ok(['version-name'], { cwd: acme })).stdout).toBe('work\n');
    expect((await ok(['profile-origin'], { cwd: acme })).stdout).toBe(`${acme}/.agentenv\n`);
    expect((await ok(['version-origin'], { env: { AGENTENV_PROFILE: 'work' } })).stdout).toBe(
      'AGENTENV_PROFILE environment variable\n',
    );
    expect((await ok(['profile-file'], { cwd: acme })).stdout).toBe(`${acme}/.agentenv\n`);
    expect((await ok(['profile-file'], { cwd: sb.home })).stdout).toBe(`${path.join(sb.root, 'profile')}\n`);
    expect((await ok(['profile-file-read', path.join(acme, '.agentenv')])).stdout).toBe('work\n');
    const unknown = await sb.run(['profile-name'], { env: { AGENTENV_PROFILE: 'nope' } });
    expect(unknown.code).toBe(64);
    expect(unknown.stderr).toMatch(/"nope" is not set up \(set by AGENTENV_PROFILE\)/);
    const other = await sb.mkdir('home/Code/other');
    expect((await sb.run(['profile-file-write', path.join(other, '.agentenv'), 'nope'])).code).toBe(64);
    const w = await ok(['profile-file-write', path.join(other, '.agentenv'), 'work']);
    expect(w.stderr).toMatch(/isn't approved yet/);
    expect(await fs.readFile(path.join(other, '.agentenv'), 'utf8')).toBe('work\n');
  });

  it('AGENTENV_DIR picks the folder to start from; one that is not a folder stops (64); --debug shows the step', async () => {
    await ok(['local', 'work'], { cwd: acme });
    expect((await ok(['profile-name'], { cwd: sb.home, env: { AGENTENV_DIR: acme } })).stdout).toBe('work\n');
    expect((await ok(['profile-name'], { cwd: path.dirname(acme), env: { AGENTENV_DIR: 'acme' } })).stdout).toBe(
      'work\n',
    );
    expect((await sb.run(['current'], { env: { AGENTENV_DIR: path.join(sb.home, 'nope') } })).code).toBe(64);
    const dbg = await ok(['--debug', 'current'], { cwd: acme, env: { ANTHROPIC_API_KEY: 'sk-ant-decoy' } });
    expect(dbg.stderr).toContain(`agentenv: debug: set by ${acme}/.agentenv: "work"`);
    expect(dbg.stderr + dbg.stdout).not.toContain('sk-ant-decoy');
    expect((await ok(['current'], { cwd: acme, env: { AGENTENV_DEBUG: '1' } })).stderr).toContain('debug:');
  });
});

describe.skipIf(!POSIX)('help, commands, completions, plugins and hooks', () => {
  beforeEach(async () => {
    await ok(['init']);
    await ok(['add', 'work']);
  });

  it('help --usage, commands, completions', async () => {
    expect((await ok(['help', '--usage', 'local'])).stdout).toBe(
      'usage: agentenv local [<name>] [--no-file] [--unset]\n',
    );
    expect((await ok(['help', 'prefix'])).stdout).toMatch(/^usage: agentenv prefix .*\n\nA profile's folder/);
    const cmds = (await ok(['commands'])).stdout.split('\n');
    for (const c of ['init', 'link', 'profiles', 'migrate', 'prefix', 'whence', 'profile-name', 'hooks'])
      expect(cmds).toContain(c);
    expect((await ok(['commands', '--sh'])).stdout).toBe('shell\n');
    expect((await ok(['commands', '--no-sh'])).stdout).not.toMatch(/^shell$/m);
    expect((await ok(['completions', 'global'])).stdout).toBe('--help\nsystem\nwork\n');
    expect((await ok(['completions', 'which'])).stdout).toBe('--help\nclaude\ncodex\n');
  });

  it('a plugin runs as a command (built-ins win), with its help and completions; an sh- plugin is listed for the hook', async () => {
    const bin = path.join(sb.root, 'plugins', 'greet', 'bin');
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(
      path.join(bin, 'agentenv-hello'),
      '#!/bin/sh\n# Summary: Say hello\n# Usage: agentenv hello [<name>]\n# Provide agentenv completions\nif [ "$1" = --complete ]; then echo world; exit 0; fi\necho "hello ${1-you} from $AGENTENV_ROOT"\n',
      { mode: 0o755 },
    );
    await fs.writeFile(path.join(bin, 'agentenv-current'), '#!/bin/sh\necho not me\n', { mode: 0o755 });
    await fs.writeFile(path.join(bin, 'agentenv-sh-hop'), '#!/bin/sh\necho "export HOPPED=1"\n', { mode: 0o755 });
    expect((await ok(['hello', 'there'])).stdout).toBe(`hello there from ${sb.root}\n`);
    expect((await ok(['current'])).stdout).not.toContain('not me');
    expect((await ok(['help', 'hello'])).stdout).toBe('usage: agentenv hello [<name>]\n\nSay hello\n');
    expect((await ok(['completions', 'hello'])).stdout).toBe('--help\nworld\n');
    expect((await ok(['commands'])).stdout.split('\n')).toContain('hello');
    expect((await ok(['commands', '--sh'])).stdout).toBe('hop\nshell\n');
    await ok(['rehash']);
    expect(await fs.readFile(path.join(sb.root, 'shell', 'agentenv.zsh'), 'utf8')).toContain("'hop')");
    expect((await sb.run(['nothing-here'])).code).toBe(2);
  });

  it('a hook runs before exec (and after rehash) with the command named, and a failing one stops it', async () => {
    const dir = path.join(sb.root, 'agentenv.d', 'exec');
    await fs.mkdir(dir, { recursive: true });
    const log = path.join(sb.logs, 'hook.log');
    await fs.writeFile(
      path.join(dir, '10-log'),
      `#!/bin/sh\nprintf '%s %s %s\\n' "$AGENTENV_COMMAND" "$AGENTENV_PROFILE" "$AGENTENV_COMMAND_PATH" >> '${log}'\n`,
      { mode: 0o755 },
    );
    expect((await ok(['hooks', 'exec'])).stdout).toBe(`${path.join(dir, '10-log')}\n`);
    await ok(['exec', '-p', 'work', 'claude']);
    expect(await fs.readFile(log, 'utf8')).toBe(`claude work ${path.join(sb.fakeBin, 'claude')}\n`);
    await fs.writeFile(path.join(dir, '20-stop'), '#!/bin/sh\nexit 3\n', { mode: 0o755 });
    const r = await sb.run(['exec', '-p', 'work', 'claude']);
    expect(r.code).toBe(3);
    expect(r.stderr).toMatch(/the exec hook .*20-stop stopped it/);
    const extra = await sb.mkdir('more-hooks/rehash');
    await fs.writeFile(path.join(extra, 'ran'), `#!/bin/sh\necho rehash >> '${log}'\n`, { mode: 0o755 });
    await ok(['rehash'], { env: { AGENTENV_HOOK_PATH: path.dirname(extra) } });
    expect(await fs.readFile(log, 'utf8')).toMatch(/rehash\n$/);
  });
});

describe.skipIf(!POSIX)('migrate', () => {
  it('--dry-run shows the plan; migrate moves it; reads before never migrate', async () => {
    await fs.mkdir(sb.root, { recursive: true });
    const side = await sb.mkdir('home/.claude-side');
    const text = JSON.stringify({
      version: 1,
      profiles: { side: { adopted: true, tools: { claude: { dir: side } } } },
    });
    await fs.writeFile(path.join(sb.root, 'config.json'), text);
    const read = await ok(['profiles']);
    expect(read.stderr).toMatch(/moves to folders at its next change/);
    expect(await fs.readFile(path.join(sb.root, 'config.json'), 'utf8')).toBe(text);
    const dry = await ok(['migrate', '--dry-run']);
    expect(dry.stdout).toMatch(/^The plan \(nothing is changed\):$/m);
    expect(dry.stdout).toMatch(/^ {2}profiles\/side\/claude -> /m);
    const r = await ok(['migrate']);
    expect(r.stdout).toContain('Moved your setup to folders');
    expect(await fs.readlink(path.join(sb.root, 'profiles', 'side', 'claude'))).toBe(side);
    expect((await ok(['migrate'])).stdout).toMatch(/Nothing to move/);
  });
});
