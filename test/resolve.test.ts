import fs from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { emptyConfig, type Config } from '../src/config.js';
import { envFor } from '../src/env.js';
import { createProfile } from '../src/profiles.js';
import { HAND_SET, resolveProfile } from '../src/resolve.js';
import { POSIX, sandbox, type Sandbox } from './helpers/sandbox.js';

let sb: Sandbox;
let project: string;
let sub: string;
let cfg: Config;

beforeEach(async () => {
  sb = await sandbox();
  project = await sb.mkdir('home/Code/acme');
  sub = await sb.mkdir('home/Code/acme/src/deep');
  cfg = emptyConfig();
  cfg.profiles.work = { label: 'work', tools: { claude: { dir: path.join(sb.root, 'work-claude') } } };
  cfg.profiles.personal = { label: 'personal', tools: { claude: { dir: path.join(sb.root, 'personal-claude') } } };
  cfg.global = 'personal';
});
afterEach(() => sb.cleanup());

const resolve = (dir: string, env: Record<string, string> = {}, tool?: 'claude' | 'codex') =>
  resolveProfile(dir, { env, config: cfg, ...(tool ? { tool } : {}) });

async function pin(dir: string, text: string, mode = 0o644) {
  const f = path.join(dir, '.agentenv');
  await fs.writeFile(f, text);
  await fs.chmod(f, mode);
}

describe('precedence', () => {
  it('5. system when nothing matches and there is no global', async () => {
    delete cfg.global;
    expect(await resolve(sub)).toMatchObject({ profile: 'system', source: { kind: 'default' } });
  });

  it('4. the global default', async () => {
    expect(await resolve(sub)).toMatchObject({ profile: 'personal', source: { kind: 'global' } });
  });

  it('3. a trusted .agentenv, found walking up', async () => {
    await pin(project, 'work\n');
    cfg.trusted[project] = 'work';
    expect(await resolve(sub)).toMatchObject({
      profile: 'work',
      source: { kind: 'pin', file: path.join(project, '.agentenv') },
    });
  });

  it('3. a folder rule needs no file', async () => {
    cfg.rules[project] = 'work';
    expect(await resolve(sub)).toMatchObject({ profile: 'work', source: { kind: 'rule', folder: project } });
  });

  it('3. the nearest folder wins, and a pin beats a rule on the same folder', async () => {
    cfg.rules[project] = 'work';
    const src = path.dirname(sub);
    cfg.rules[src] = 'personal';
    expect((await resolve(sub)).profile).toBe('personal');
    await pin(src, 'work');
    cfg.trusted[src] = 'work';
    expect(await resolve(sub)).toMatchObject({ profile: 'work', source: { kind: 'pin' } });
  });

  it('2. a hand-set tool variable is used as-is', async () => {
    cfg.rules[project] = 'work';
    const res = await resolve(sub, { CLAUDE_CONFIG_DIR: '/Users/you/.claude-old' }, 'claude');
    expect(res).toMatchObject({ profile: HAND_SET, source: { kind: 'hand-set', variable: 'CLAUDE_CONFIG_DIR' } });
    // It only applies to that tool, and an empty value counts as unset.
    expect((await resolve(sub, { CLAUDE_CONFIG_DIR: '/x' }, 'codex')).profile).toBe('work');
    expect((await resolve(sub, { CLAUDE_CONFIG_DIR: '' }, 'claude')).profile).toBe('work');
  });

  it('2. a value the hook exported (AGENTENV_ACTIVE marker) is not hand-set', async () => {
    cfg.rules[project] = 'work';
    const env = { CLAUDE_CONFIG_DIR: path.join(sb.root, 'personal-claude'), AGENTENV_ACTIVE: 'personal' };
    expect((await resolve(sub, env, 'claude')).profile).toBe('work');
    // Same value without the marker: hand-set, reported as the matching profile.
    const res = await resolve(sub, { CLAUDE_CONFIG_DIR: path.join(sb.root, 'personal-claude') }, 'claude');
    expect(res).toMatchObject({ profile: 'personal', source: { kind: 'hand-set' } });
  });

  it('2. respectHandSetEnv: false overrides hand-set values', async () => {
    cfg.rules[project] = 'work';
    cfg.settings.respectHandSetEnv = false;
    expect((await resolve(sub, { CLAUDE_CONFIG_DIR: '/x' }, 'claude')).profile).toBe('work');
  });

  it('2. a value exported before a rename or remove (under <root>/profiles/) is not hand-set', async () => {
    cfg.rules[project] = 'work';
    const env = { CLAUDE_CONFIG_DIR: path.join(sb.root, 'profiles', 'old', 'claude'), AGENTENV_ACTIVE: 'old' };
    expect((await resolveProfile(sub, { env, config: cfg, root: sb.root, tool: 'claude' })).profile).toBe('work');
  });

  it('1. AGENTENV_PROFILE=system loses to a hand-set folder variable (system = as if agentenv were not installed)', async () => {
    const res = await resolve(
      sub,
      { AGENTENV_PROFILE: 'system', CLAUDE_CONFIG_DIR: '/Users/you/.claude-work' },
      'claude',
    );
    expect(res.source.kind).toBe('hand-set');
  });

  it('1. AGENTENV_PROFILE beats everything, so nested runs never switch accounts', async () => {
    await pin(project, 'work\n');
    cfg.trusted[project] = 'work';
    const res = await resolve(sub, { AGENTENV_PROFILE: 'personal', CLAUDE_CONFIG_DIR: '/x' }, 'claude');
    expect(res).toMatchObject({ profile: 'personal', source: { kind: 'env' } });
  });

  it('flags unknown profiles instead of falling back', async () => {
    const res = await resolve(sub, { AGENTENV_PROFILE: 'nope' });
    expect(res.known).toBe(false);
    expect(res.warnings.map((w) => w.code)).toContain('unknown-profile');
  });
});

describe('.agentenv files', () => {
  it('ignores an untrusted file, with a warning', async () => {
    await pin(project, 'work\n');
    const res = await resolve(sub);
    expect(res.profile).toBe('personal');
    expect(res.warnings[0]?.message).toMatch(/ignoring untrusted .*\.agentenv \(run: agentenv trust/);
  });

  it('stops trusting a file whose name changed', async () => {
    await pin(project, 'personal\n');
    cfg.trusted[project] = 'work';
    expect((await resolve(sub)).source.kind).toBe('global');
  });

  it('ignores a directory named .agentenv silently', async () => {
    await fs.mkdir(path.join(project, '.agentenv', 'marketplace'), { recursive: true });
    cfg.trusted[project] = 'work';
    const res = await resolve(sub);
    expect(res.profile).toBe('personal');
    expect(res.warnings).toEqual([]);
  });

  it('reads only the first 10 lines (like the shims), and rejects invalid names', async () => {
    cfg.trusted[project] = 'work';
    await pin(project, `work\n${'#'.repeat(100_000)}\n`);
    expect((await resolve(sub)).profile).toBe('work'); // size doesn't matter
    await pin(project, `${'#\n'.repeat(10)}work\n`);
    expect((await resolve(sub)).warnings[0]?.message).toMatch(/no profile name in its first 10 lines/);
    await pin(project, 'not a name\n');
    expect((await resolve(sub)).warnings[0]?.message).toMatch(/not a profile name/);
    await pin(project, '\x1b]0;PWNED\x07\n');
    expect((await resolve(sub)).warnings[0]?.message).not.toContain('\x1b');
  });

  it.skipIf(!POSIX)('rejects symlinks; owner and mode do not matter (the shims agree)', async () => {
    cfg.trusted[project] = 'work';
    const elsewhere = await sb.write('elsewhere/.agentenv', 'work\n');
    await fs.symlink(elsewhere, path.join(project, '.agentenv'));
    expect((await resolve(sub)).warnings[0]?.message).toMatch(/symlink/);
    await fs.rm(path.join(project, '.agentenv'));
    await pin(project, 'work\n', 0o666);
    expect((await resolve(sub)).profile).toBe('work');
  });

  it.skipIf(!POSIX)('finds the same folder through a symlink or another letter case', async () => {
    await pin(project, 'work\n');
    cfg.trusted[project] = 'work';
    cfg.labels[project] = 'work';
    const link = path.join(sb.home, 'acme-link');
    await fs.symlink(project, link);
    const res = await resolve(path.join(link, 'src'));
    expect(res).toMatchObject({ profile: 'work', source: { kind: 'pin' }, folderLabel: 'work' });
    expect(res.warnings).toEqual([]);
    const swapped = project.replace(/acme$/, 'ACME');
    if (await fs.stat(swapped).catch(() => undefined)) {
      expect((await resolve(swapped)).profile).toBe('work');
      delete cfg.trusted[project];
      cfg.rules[project] = 'work';
      expect(await resolve(swapped)).toMatchObject({ profile: 'work', source: { kind: 'rule' } });
    }
  });
});

describe('labels', () => {
  beforeEach(() => {
    cfg.labels[path.join(sb.home, 'Code')] = 'work';
  });
  it('warns when the profile label differs from the folder label', async () => {
    const res = await resolve(sub);
    expect(res).toMatchObject({ mismatch: true, blocked: false, label: 'personal', folderLabel: 'work' });
    expect(res.warnings.find((w) => w.code === 'label-mismatch')?.message).toBe(
      `profile "personal" (personal) in a folder marked work: ${sub}`,
    );
  });
  it('blocks in block mode unless AGENTENV_ALLOW_MISMATCH=1', async () => {
    cfg.settings.labelMismatch = 'block';
    expect((await resolve(sub)).blocked).toBe(true);
    expect((await resolve(sub, { AGENTENV_ALLOW_MISMATCH: '1' })).blocked).toBe(false);
  });
  it('the nearest label wins; unlabelled profiles never mismatch', async () => {
    cfg.labels[project] = 'personal';
    expect((await resolve(sub)).mismatch).toBe(false);
    delete cfg.profiles.personal?.label;
    delete cfg.labels[project];
    expect((await resolve(sub)).mismatch).toBe(false);
  });
});

describe('library: createProfile and envFor', () => {
  it('creates 0700 folders under the root and seeds Codex config.toml', async () => {
    const env = { HOME: sb.home };
    const { profile, created } = await createProfile('work', { root: sb.root, env, label: 'work' });
    expect(created).toHaveLength(2);
    const codex = profile.tools.codex?.dir ?? '';
    expect(await fs.readFile(path.join(codex, 'config.toml'), 'utf8')).toMatch(/profile "work"/);
    if (POSIX) expect((await fs.stat(codex)).mode & 0o777).toBe(0o700);
    const plan = await envFor('work', 'codex', { base: { PATH: '/bin', OPENAI_API_KEY: 'k' }, root: sb.root });
    expect(plan.env).toEqual({ PATH: '/bin', CODEX_HOME: codex, AGENTENV_PROFILE: 'work' });
  });

  it('re-creates a missing created folder (with its seed), or fails when asked not to', async () => {
    const { profile } = await createProfile('work', { root: sb.root, env: { HOME: sb.home } });
    const codex = profile.tools.codex?.dir ?? '';
    await fs.rm(codex, { recursive: true });
    await expect(envFor('work', 'codex', { base: {}, root: sb.root, createMissing: false })).rejects.toMatchObject({
      exitCode: 66,
    });
    const plan = await envFor('work', 'codex', { base: {}, root: sb.root });
    expect(plan.warnings[0]?.code).toBe('recreated-folder');
    expect(await fs.readFile(path.join(codex, 'config.toml'), 'utf8')).toMatch(/cli_auth_credentials_store/);
  });
});
