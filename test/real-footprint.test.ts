import fs from 'node:fs/promises';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { diffFingerprints, fingerprint, POSIX, sandbox, which, type Sandbox } from './helpers/sandbox.ts';

/**
 * Opt-in (AGENTENV_REAL_TOOLS=1): the no-footprint check with your real `claude` and `codex`, in
 * a temp HOME, never signed in. Phase 1 runs the CLI flow and the shims: nothing may change
 * outside the agentenv root except the pin `local` wrote. Phase 2 runs the commands that start a
 * tool on a folder agentenv didn't create (`status --system`, `adopt --check`): only the tools
 * themselves may write there, and only inside their own folders; your settings, instructions and
 * logins stay byte for byte the same.
 */
const ENABLED = process.env.AGENTENV_REAL_TOOLS === '1' && POSIX;

let sb: Sandbox;
let project: string;
const real: { claude?: string; codex?: string } = {};

/** Files agentenv promises never to change (the tools may add files next to them). */
const PRECIOUS = [
  '.claude/settings.json',
  '.claude/CLAUDE.md',
  '.claude/.credentials.json',
  '.claude/commands/hello.md',
  '.codex/config.toml',
  '.codex/auth.json',
  '.claude-work/settings.json',
  '.zshrc',
  '.bashrc',
  '.profile',
  'Code/acme/CLAUDE.md',
  'Code/acme/AGENTS.md',
  'Code/acme/.claude/settings.json',
  'Code/acme/.gitignore',
];

beforeAll(async () => {
  if (!ENABLED) return;
  real.claude = await which('claude');
  real.codex = await which('codex');
  sb = await sandbox({ tools: [] });
  for (const t of ['claude', 'codex'] as const) {
    const r = real[t];
    if (r) await fs.symlink(r, path.join(sb.fakeBin, t));
  }
  await sb.write('home/.claude/settings.json', '{"theme":"dark"}\n');
  await sb.write('home/.claude/CLAUDE.md', '# my global instructions\n');
  await sb.write('home/.claude/.credentials.json', '{"decoy":true}', 0o600);
  await sb.write('home/.claude/commands/hello.md', 'hello\n');
  await sb.write('home/.codex/config.toml', 'model = "decoy"\n');
  await sb.write('home/.codex/auth.json', '{"decoy":true}', 0o600);
  await sb.write('home/.claude-work/settings.json', '{}\n');
  await sb.write('home/.zshrc', 'export EDITOR=vi\n');
  await sb.write('home/.bashrc', 'export EDITOR=vi\n');
  await sb.write('home/.profile', 'export LANG=C\n');
  project = await sb.mkdir('home/Code/acme');
  await sb.write('home/Code/acme/CLAUDE.md', '# project\n');
  await sb.write('home/Code/acme/AGENTS.md', '# agents\n');
  await sb.write('home/Code/acme/.claude/settings.json', '{"permissions":{}}\n');
  await sb.write('home/Code/acme/.gitignore', 'node_modules\n');
});
afterAll(() => sb?.cleanup());

describe.skipIf(!ENABLED)('no footprint with the real tools (opt-in)', () => {
  const skipRoot = (rel: string) => rel === '.agentenv' || rel.startsWith('.agentenv/');

  it('phase 1: the CLI flow and the shims write nothing outside the root but the pin', async () => {
    const before = await fingerprint(sb.home, { skip: skipRoot });
    const steps: Array<{ args: string[]; cwd?: string; codes?: number[] }> = [
      { args: ['init'] },
      { args: ['add', 'work', '--label', 'work', '--copy-from', 'system'] },
      { args: ['add', 'personal', '--label', 'personal'] },
      { args: ['adopt', 'old', '--claude', path.join(sb.home, '.claude-work')] },
      { args: ['local', 'work'], cwd: project },
      { args: ['global', 'personal'] },
      { args: ['current'], cwd: project },
      { args: ['which'], cwd: project },
      { args: ['explain'], cwd: project },
      { args: ['doctor'], cwd: project, codes: [0, 1, 2] },
      { args: ['rename', 'personal', 'home'] },
    ];
    if (real.claude) steps.push({ args: ['exec', 'claude', '--version'], cwd: project });
    if (real.codex) steps.push({ args: ['exec', 'codex', '--version'], cwd: project });
    for (const s of steps) {
      const r = await sb.run(s.args, { cwd: s.cwd ?? sb.home });
      expect(s.codes ?? [0], `agentenv ${s.args.join(' ')}\n${r.stdout}\n${r.stderr}`).toContain(r.code);
    }
    for (const tool of ['claude', 'codex'] as const) {
      if (!real[tool]) continue;
      for (const cwd of [project, sb.home]) {
        const r = await sb.spawn('/bin/sh', ['-c', `${tool} --version`], { cwd });
        expect(r.code, r.stderr).toBe(0);
      }
    }
    const changes = diffFingerprints(before, await fingerprint(sb.home, { skip: skipRoot }));
    expect(changes).toEqual(['added: Code/acme/.agentenv']);
  });

  it('phase 2: status (--system) and adopt --check let only the tools write, only in their own folders', async () => {
    const before = await fingerprint(sb.home, { skip: skipRoot });
    const precious = new Map(PRECIOUS.map((p) => [p, before.get(p)]));
    for (const args of [
      ['status'],
      ['status', '--system'],
      ['adopt', 'old2', '--codex', path.join(sb.home, '.codex'), '--check'],
    ]) {
      const r = await sb.run(args, { cwd: project });
      if (args[0] === 'status') {
        expect(r.code, r.stderr).toBe(0);
        if (args[1]) expect(r.stderr).toMatch(/--system runs claude and codex on your normal setup/);
      } else {
        expect(r.code).toBe(2); // your normal ~/.codex is refused before anything runs
      }
    }
    const mine = path.join(sb.home, '.claude-work');
    const check = await sb.run(['adopt', 'old3', '--claude', `${mine}/`, '--check'], { cwd: project });
    expect(check.code, check.stderr).toBe(0);
    expect(check.stderr).toMatch(/--check runs each tool's own status command/);

    const after = await fingerprint(sb.home, { skip: skipRoot });
    for (const [p, e] of precious) expect(after.get(p), p).toEqual(e);
    const changes = diffFingerprints(before, after);
    const toolOwned = (c: string) =>
      /^(added|changed|removed): (\.claude(\/|\.json|-work\/|$)|\.claude\.json|\.codex(\/|$))/.test(c);
    expect(changes.filter((c) => !toolOwned(c))).toEqual([]);
    console.log(`files the real tools wrote in their own folders:\n  ${changes.join('\n  ') || '(none)'}`);
  });
});
