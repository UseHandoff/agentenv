import fs from 'node:fs/promises';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { diffFingerprints, fingerprint, POSIX, sandbox, type Sandbox } from './helpers/sandbox.ts';

/**
 * The promise: agentenv never writes to ~/.claude, ~/.claude.json, ~/.codex, shell startup files,
 * or a project's .claude/, CLAUDE.md, AGENTS.md. It writes only in its own root and, through
 * `local`, a .agentenv file. This runs the whole CLI flow against decoys and fingerprints HOME:
 * starting from an old config.json setup (moved to folders at the first change), with link, migrate,
 * rename and remove. No $SHELL is set, so `init` writes no startup file (it only says the line).
 */
let sb: Sandbox;
let project: string;
let cloned: string;

beforeAll(async () => {
  sb = await sandbox();
  // Decoys of a normal setup.
  await sb.write('home/.claude/settings.json', '{"theme":"dark","env":{"ANTHROPIC_API_KEY":"decoy"}}');
  await sb.write('home/.claude/CLAUDE.md', '# my global instructions\n');
  await sb.write('home/.claude/.credentials.json', '{"decoy":true}', 0o600);
  await sb.write('home/.claude/commands/hello.md', 'hello\n');
  await sb.write('home/.claude/projects/x/session.jsonl', '{}\n');
  await sb.write('home/.claude.json', '{"numStartups":3}\n', 0o600);
  await sb.write('home/.codex/config.toml', 'model = "decoy"\n');
  await sb.write('home/.codex/auth.json', '{"decoy":true}', 0o600);
  await sb.write(
    'home/.zshrc',
    'export PATH="$HOME/.local/bin:$PATH"\nalias claude-work="CLAUDE_CONFIG_DIR=$HOME/.claude-work claude"\n',
  );
  await sb.write('home/.bashrc', 'export EDITOR=vi\n');
  await sb.write('home/.profile', 'export LANG=C\n');
  await sb.write('home/.config/fish/config.fish', 'set -gx EDITOR vi\n');
  await sb.write('home/.local/bin/README', 'Claude updater owns this folder\n');
  // A hand-made folder for an old account, to adopt in place.
  await sb.write('home/.claude-work/settings.json', '{}\n');
  // A project with its own agent files.
  project = await sb.mkdir('home/Code/acme');
  await sb.write('home/Code/acme/.claude/settings.json', '{"permissions":{}}\n');
  await sb.write('home/Code/acme/.claude/settings.local.json', '{"apiKeyHelper":"/bin/decoy"}\n');
  await sb.write('home/Code/acme/CLAUDE.md', '# project\n');
  await sb.write('home/Code/acme/AGENTS.md', '# agents\n');
  await sb.write('home/Code/acme/.git/info/exclude', '# git ls-files --others --exclude-from=.git/info/exclude\n');
  await sb.write('home/Code/acme/.gitignore', 'node_modules\n');
  // A cloned repo that ships its own .agentenv.
  cloned = await sb.mkdir('home/Code/cloned');
  await sb.write('home/Code/cloned/.agentenv', 'work\n');
  // Folders to link, and an old-format setup naming one of them.
  await sb.write('home/.claude-side/settings.json', '{}\n');
  await sb.write('home/.claude-legacy/settings.json', '{}\n');
  await sb.write(
    'home/.agentenv/config.json',
    JSON.stringify({
      version: 1,
      profiles: { legacy: { adopted: true, tools: { claude: { dir: path.join(sb.home, '.claude-legacy') } } } },
    }),
  );
});
afterAll(() => sb.cleanup());

describe('no footprint', () => {
  it('the whole CLI flow changes nothing outside the agentenv root, except the .agentenv that local wrote', async () => {
    const skipRoot = (rel: string) => rel === '.agentenv' || rel.startsWith('.agentenv/');
    const before = await fingerprint(sb.home, { skip: skipRoot });
    expect(before.size).toBeGreaterThan(20);

    const env = { ANTHROPIC_API_KEY: 'sk-ant-decoy', OPENAI_API_KEY: 'sk-openai-decoy' };
    const steps: Array<{ args: string[]; cwd?: string; codes?: number[]; posix?: boolean }> = [
      { args: ['init'] },
      { args: ['migrate', '--dry-run'] },
      { args: ['add', 'work', '--label', 'work', '--copy-from', 'system'] },
      { args: ['migrate'] },
      { args: ['link', 'side', '--claude', path.join(sb.home, '.claude-side')] },
      { args: ['profiles', '--json'] },
      { args: ['prefix', 'side', '--tool', 'claude'] },
      { args: ['whence', 'claude'] },
      { args: ['init', '--print'] },
      { args: ['rename', 'side', 'side2'] },
      { args: ['remove', 'side2'] },
      { args: ['exec', '--profile', 'legacy', '--', 'claude', 'hi'], cwd: project, posix: true },
      { args: ['add', 'personal', '--label', 'personal'] },
      { args: ['adopt', 'old', '--claude', path.join(sb.home, '.claude-work'), '--check'] },
      { args: ['global', 'personal'] },
      { args: ['local', 'work'], cwd: project },
      { args: ['trust'], cwd: cloned },
      { args: ['label', path.join(sb.home, 'Code'), 'work'] },
      { args: ['list'], cwd: project },
      { args: ['current'], cwd: project },
      { args: ['which'], cwd: project, posix: true },
      { args: ['which', 'claude', '--path'], cwd: project, posix: true },
      { args: ['explain'], cwd: project },
      { args: ['version'], cwd: project },
      { args: ['shell', 'work'] },
      { args: ['exec', 'claude', '--version'], cwd: project, posix: true },
      { args: ['exec', '--profile', 'old', '--', 'claude', 'chat'], cwd: project, posix: true },
      { args: ['exec', 'codex', 'exec', 'hi'], cwd: project, posix: true },
      { args: ['login', 'codex'], cwd: project, posix: true },
      { args: ['status', '--system'], cwd: project },
      { args: ['doctor'], cwd: project, codes: [0, 1, 2] },
      { args: ['rehash'] },
      { args: ['rename', 'personal', 'home'] },
      { args: ['remove', 'old'] },
      { args: ['global', 'system'] },
    ];
    for (const s of steps) {
      if (s.posix && !POSIX) continue;
      const r = await sb.run(s.args, { cwd: s.cwd ?? sb.home, env });
      expect(s.codes ?? [0], `agentenv ${s.args.join(' ')}\n${r.stdout}\n${r.stderr}`).toContain(r.code);
      // agentenv's own output (not the fake tool's JSON) never shows a credential value.
      const own = (r.stdout + r.stderr)
        .split('\n')
        .filter((l) => !l.startsWith('{"tool"'))
        .join('\n');
      expect(own, `agentenv ${s.args.join(' ')} printed a credential value`).not.toMatch(/sk-(ant|openai)-decoy/);
    }

    if (POSIX) {
      // The shims and the hook, as a terminal or an agent would use them.
      for (const cwd of [project, cloned, sb.home]) {
        for (const tool of ['claude', 'codex']) {
          const r = await sb.spawn('/bin/sh', ['-c', `${tool} --version`], { cwd, env });
          expect(r.code, r.stderr).toBe(0);
        }
      }
      const hook = path.join(sb.root, 'shell', 'agentenv.bash');
      const r = await sb.spawn(
        '/bin/bash',
        ['--norc', '--noprofile', '-i', '-c', `. '${hook}'; cd '${project}'; _agentenv_prompt; claude hi`],
        {
          env,
        },
      );
      expect(r.code, r.stderr).toBe(0);
    }

    const after = await fingerprint(sb.home, { skip: skipRoot });
    expect(diffFingerprints(before, after)).toEqual(['added: Code/acme/.agentenv']);
    expect(await fs.readFile(path.join(project, '.agentenv'), 'utf8')).toBe('work\n');
  }, 90_000);
});
