import fs from 'node:fs/promises';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { keychainNames } from '../src/keychain.ts';
import { fakeOutput, POSIX, sandbox, type Sandbox } from './helpers/sandbox.ts';

/**
 * Shims on the folder layout (L33, L34), under every POSIX shell found: aliases run as their profile, a linked folder
 * keeps its text byte for byte, a broken entry stops (66), a profile that has no folder for a tool lets the choice go
 * on (and AGENTENV_PROFILE keeps the first choice for nested runs), AGENTENV_DIR and AGENTENV_DEBUG.
 */
let sb: Sandbox;
let pinned: string;
let inner: string;
let side: string;

beforeAll(async () => {
  if (!POSIX) return;
  sb = await sandbox();
  const outer = await sb.mkdir('home/Code');
  pinned = await sb.mkdir('home/Code/claude-only');
  inner = await sb.mkdir('home/Code/claude-only/src');
  side = await sb.mkdir('home/my claude side');
  const run = async (args: string[], cwd?: string) => {
    const r = await sb.run(args, cwd ? { cwd } : {});
    if (r.code !== 0) throw new Error(`agentenv ${args.join(' ')}: ${r.stderr}`);
  };
  await run(['init']);
  await run(['add', 'work']);
  await run(['add', 'cl', '--tools', 'claude']);
  await run(['add', 'outer', '--tools', 'codex']);
  await run(['link', 'side', '--claude', side]);
  await fs.symlink('work', path.join(sb.root, 'profiles', 'w'));
  await fs.mkdir(path.join(sb.root, 'profiles', 'bad'));
  await fs.symlink(path.join(sb.home, 'gone'), path.join(sb.root, 'profiles', 'bad', 'claude'));
  await run(['local', '--no-file', 'outer'], outer);
  await run(['local', 'cl'], pinned);
  await run(['rehash']);
});
afterAll(() => sb?.cleanup());

const CANDIDATES = ['/bin/sh', '/bin/bash', '/bin/zsh', '/bin/dash', '/usr/bin/dash', '/usr/bin/zsh'];
const SHELLS: string[] = [];
if (POSIX) {
  const seen = new Set<string>();
  for (const s of CANDIDATES) {
    const real = await fs.realpath(s).catch(() => undefined);
    if (real && !seen.has(path.basename(s))) {
      seen.add(path.basename(s));
      SHELLS.push(s);
    }
  }
}

describe.skipIf(!POSIX)('shims on the folder layout', () => {
  it('stay builtins-only (sh -n, no command substitution) and name their version', async () => {
    for (const tool of ['claude', 'codex']) {
      const text = await fs.readFile(path.join(sb.shims, tool), 'utf8');
      expect(text).not.toMatch(/\$\((?!\()/);
      expect(text).not.toContain('`');
      expect(text.split('\n')[2]).toMatch(/^# agentenv-version: \d+\.\d+\.\d+$/);
      expect((await sb.spawn('/bin/sh', ['-n', path.join(sb.shims, tool)])).code).toBe(0);
    }
  });

  for (const shell of SHELLS) {
    describe(shell, () => {
      const run = (tool: string, cwd: string, env: Record<string, string | undefined> = {}) =>
        sb.spawn(shell, [path.join(sb.shims, tool)], { cwd, env });

      it('an alias runs as its profile', async () => {
        const r = await run('codex', sb.home, { AGENTENV_PROFILE: 'w' });
        expect(r.code, r.stderr).toBe(0);
        expect(fakeOutput(r.stdout).env.CODEX_HOME).toBe(
          path.join(await fs.realpath(sb.root), 'profiles', 'work', 'codex'),
        );
      });

      it('a linked folder reaches the tool byte for byte (the same Keychain names)', async () => {
        const r = await run('claude', sb.home, { AGENTENV_PROFILE: 'side' });
        expect(r.code, r.stderr).toBe(0);
        const dir = fakeOutput(r.stdout).env.CLAUDE_CONFIG_DIR;
        expect(dir).toBe(side);
        expect(keychainNames(dir)).toEqual(keychainNames(side));
      });

      it('a broken entry stops with 66', async () => {
        const r = await run('claude', sb.home, { AGENTENV_PROFILE: 'bad' });
        expect(r.code).toBe(66);
        expect(r.stderr).toMatch(/profile "bad".s claude folder can.t be used: .*run: agentenv doctor/);
      });

      it('a Claude-only profile pinned here leaves codex to the folder rule above; nested runs keep the first choice', async () => {
        const claude = await run('claude', inner);
        expect(fakeOutput(claude.stdout).env.AGENTENV_PROFILE).toBe('cl');
        const codex = await run('codex', inner);
        expect(codex.code, codex.stderr).toBe(0);
        const o = fakeOutput(codex.stdout);
        expect(o.env.CODEX_HOME).toMatch(/profiles\/outer\/codex$/);
        expect(o.env.AGENTENV_PROFILE).toBe('cl');
        // Claude running codex (AGENTENV_PROFILE=cl): codex goes on the same way, and a claude it runs stays on cl.
        const nested = await run('codex', inner, { AGENTENV_PROFILE: 'cl' });
        expect(fakeOutput(nested.stdout).env.CODEX_HOME).toMatch(/profiles\/outer\/codex$/);
        expect(fakeOutput(nested.stdout).env.AGENTENV_PROFILE).toBe('cl');
      });

      it('AGENTENV_DIR picks where the choice starts; one that is not a folder stops (64)', async () => {
        const r = await run('claude', sb.home, { AGENTENV_DIR: inner });
        expect(fakeOutput(r.stdout).env.AGENTENV_PROFILE).toBe('cl');
        const rel = await run('claude', path.dirname(pinned), { AGENTENV_DIR: 'claude-only' });
        expect(fakeOutput(rel.stdout).env.AGENTENV_PROFILE).toBe('cl');
        const bad = await run('claude', sb.home, { AGENTENV_DIR: path.join(sb.home, 'nope') });
        expect(bad.code).toBe(64);
        expect(bad.stderr).toMatch(/AGENTENV_DIR is not a folder/);
      });

      it('AGENTENV_DEBUG shows each step with names and folders, never another variable’s value', async () => {
        const r = await run('codex', inner, { AGENTENV_DEBUG: '1', OPENAI_API_KEY: 'sk-openai-decoy' });
        expect(r.code).toBe(0);
        expect(r.stderr).toMatch(/debug: .*\.agentenv says "cl", which has no codex folder; going on/);
        expect(r.stderr).toMatch(/debug: folder rule for .* chose "outer"/);
        expect(r.stderr).toMatch(/debug: running .*codex with CODEX_HOME=/);
        expect(r.stderr).not.toContain('sk-openai-decoy');
      });

      it('an unknown profile stops (64) with where it was set', async () => {
        await fs.writeFile(path.join(sb.root, 'unused'), '');
        const r = await run('claude', sb.home, { AGENTENV_PROFILE: 'nope' });
        expect(r.code).toBe(64);
        expect(r.stderr).toMatch(/unknown profile "nope" \(set by AGENTENV_PROFILE; see: agentenv profiles\)/);
      });
    });
  }
});
