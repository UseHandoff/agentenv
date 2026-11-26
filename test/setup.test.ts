import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { envFor } from '../src/env.ts';
import { pinFolder, trustedPin } from '../src/local.ts';
import { createProfile } from '../src/profiles.ts';
import { resolveProfile } from '../src/resolve.ts';
import {
  keepsCredentials,
  linkProfile,
  listProfiles,
  loadSetup,
  namedBy,
  removeProfile,
  renameProfile,
  toolFolder,
  unlinkTool,
} from '../src/setup.ts';
import { configOf } from '../src/setup-model.ts';

/**
 * The library's setup API over the folder layout: read your setup, the exact folder a tool gets, link a
 * folder kept elsewhere, take a link out only while it's still the one expected, see what names a profile, and the
 * async remove and rename. Everything happens in a temp HOME and root.
 */
let base: string;
let home: string;
let root: string;
let project: string;
let env: Record<string, string>;

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentenv-setup-')));
  home = path.join(base, 'home');
  root = path.join(home, '.agentenv');
  project = path.join(home, 'Code', 'acme');
  await fs.mkdir(project, { recursive: true });
  env = { HOME: home };
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

describe('loadSetup', () => {
  it('reads an empty setup when there is none, and writes nothing', async () => {
    const s = await loadSetup({ root, env });
    expect(s).toMatchObject({ format: 'folders', root, profiles: {}, trusted: {}, rules: {}, labels: {} });
    expect(s.settings).toEqual({ labelMismatch: 'warn', respectHandSetEnv: true });
    await expect(fs.stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('lists profiles with each tool’s folder exactly as the tool gets it', async () => {
    await createProfile('work', { root, env, tools: ['claude', 'codex'], label: 'work' });
    const s = await loadSetup({ root, env });
    expect(listProfiles(s).map((p) => p.name)).toEqual(['work']);
    expect(toolFolder(s, 'work', 'claude')).toEqual({
      dir: path.join(s.realRoot, 'profiles', 'work', 'claude'),
      kind: 'real',
    });
    expect(s.profiles.work?.label).toBe('work');
    expect(keepsCredentials(s, 'work', 'claude')).toBe(false);
    expect(toolFolder(s, 'nobody', 'claude')).toBeUndefined();
  });

  it('reads a key profile as keeping that tool’s credential variables', async () => {
    await createProfile('keyed', { root, env, tools: ['claude'], auth: 'api-key' });
    const s = await loadSetup({ root, env });
    expect(keepsCredentials(s, 'keyed', 'claude')).toBe(true);
    expect(keepsCredentials(s, 'keyed', 'codex')).toBe(false);
    expect(s.profiles.keyed?.keepEnv).toContain('ANTHROPIC_API_KEY');
  });

  it('feeds resolveProfile, envFor and trustedPin the same answers as the config did', async () => {
    await createProfile('work', { root, env, tools: ['claude'] });
    await pinFolder(project, 'work', { root, env });
    const setup = await loadSetup({ root, env });
    expect((await resolveProfile(project, { env: {}, root, setup })).profile).toBe('work');
    expect(await trustedPin(project, { root, setup })).toBe('work');
    const plan = await envFor('work', 'claude', { base: { HOME: home }, root, setup, announceProfile: false });
    expect(plan.env.CLAUDE_CONFIG_DIR).toBe(toolFolder(setup, 'work', 'claude')?.dir);
    // A Setup built by hand (not read) goes back to an equivalent config.
    const copy = { ...setup, profiles: { ...setup.profiles } };
    expect(configOf(copy).profiles.work?.tools.claude?.dir).toBe(toolFolder(setup, 'work', 'claude')?.dir);
  });
});

describe('linkProfile', () => {
  it('links a folder kept elsewhere, keeping its spelling byte for byte', async () => {
    const side = path.join(home, '.claude-side');
    await fs.mkdir(side);
    // A second spelling of the same folder through a link: kept as given, never resolved.
    const alias = path.join(home, 'side-link');
    await fs.symlink(side, alias);
    const { setup } = await linkProfile('side', { claude: alias }, { root, env });
    expect(toolFolder(setup, 'side', 'claude')).toEqual({ dir: alias, kind: 'link' });
    expect(toolFolder(await loadSetup({ root, env }), 'side', 'claude')?.dir).toBe(alias);
    const plan = await envFor('side', 'claude', { base: { HOME: home }, root, announceProfile: false });
    expect(plan.env.CLAUDE_CONFIG_DIR).toBe(alias);
  });

  it('refuses a folder that isn’t there and your normal folder', async () => {
    await expect(linkProfile('side', { claude: path.join(home, '.nope') }, { root, env })).rejects.toMatchObject({
      code: 'missing-folder',
    });
    await fs.mkdir(path.join(home, '.claude'));
    await expect(linkProfile('mine', { claude: path.join(home, '.claude') }, { root, env })).rejects.toMatchObject({
      code: 'system-folder',
    });
  });

  it('refuses to link onto a removed profile’s held folder that still has that tool, changing nothing', async () => {
    await createProfile('claude-2', { root, env, tools: ['claude'] });
    await removeProfile('claude-2', { root, env });
    const pdir = path.join(root, 'profiles', 'claude-2');
    expect((await fs.readdir(pdir)).sort()).toEqual(['claude', 'held']);
    const side = path.join(home, '.claude-2');
    await fs.mkdir(side);
    await expect(linkProfile('claude-2', { claude: side }, { root, env })).rejects.toMatchObject({
      code: 'tool-exists',
    });
    // Still held: the removed profile doesn't come back with its old folder.
    expect((await fs.readdir(pdir)).sort()).toEqual(['claude', 'held']);
    expect(listProfiles(await loadSetup({ root, env })).map((p) => p.name)).not.toContain('claude-2');
  });
});

describe('unlinkTool', () => {
  it('takes a link out only while its text is the one expected, then the empty profile', async () => {
    const side = path.join(home, '.claude-side');
    await fs.mkdir(side);
    await linkProfile('side', { claude: side }, { root, env });
    const changed = await unlinkTool('side', 'claude', { root, env, expect: `${side}/` });
    expect(changed).toMatchObject({ removed: false, why: 'not-expected' });
    expect(toolFolder(changed.setup, 'side', 'claude')?.dir).toBe(side);
    const done = await unlinkTool('side', 'claude', { root, env, expect: side });
    expect(done.removed).toBe(true);
    expect(done.setup.profiles.side).toBeUndefined();
    // The folder it pointed at stays.
    expect((await fs.stat(side)).isDirectory()).toBe(true);
    expect(await unlinkTool('side', 'claude', { root, env, expect: side })).toMatchObject({
      removed: false,
      why: 'unknown',
    });
  });

  it('never takes out a folder the profile holds itself', async () => {
    const work = await createProfile('work', { root, env, tools: ['claude'] });
    const dir = toolFolder(work.setup, 'work', 'claude')?.dir ?? '';
    expect(await unlinkTool('work', 'claude', { root, env, expect: dir })).toMatchObject({
      removed: false,
      why: 'real-folder',
    });
    expect(toolFolder(await loadSetup({ root, env }), 'work', 'claude')?.dir).toBe(dir);
  });

  it('keeps a profile that still has something in it', async () => {
    const side = path.join(home, '.claude-side');
    const sideCodex = path.join(home, '.codex-side');
    await fs.mkdir(side);
    await fs.mkdir(sideCodex);
    await linkProfile('side', { claude: side, codex: sideCodex }, { root, env });
    const done = await unlinkTool('side', 'claude', { root, env, expect: side });
    expect(done.removed).toBe(true);
    expect(toolFolder(done.setup, 'side', 'codex')?.dir).toBe(sideCodex);
    expect(toolFolder(done.setup, 'side', 'claude')).toBeUndefined();
  });
});

describe('namedBy', () => {
  it('lists an approval, a rule, the global profile and the profile’s own entries', async () => {
    await createProfile('work', { root, env, tools: ['claude'], label: 'work' });
    await pinFolder(project, 'work', { root, env });
    // A rule and the global profile, written by hand as plain files.
    await fs.writeFile(path.join(root, 'rules'), `# a comment\nwork ${path.join(home, 'work')}\n`);
    await fs.writeFile(path.join(root, 'profile'), 'work\n');
    const s = await loadSetup({ root, env });
    const named = namedBy(s, 'work');
    expect(named.trusted).toContain(project);
    expect(named.rules).toEqual([path.join(home, 'work')]);
    expect(named.global).toBe(true);
    expect(named.label).toBe(true);
    expect(named.otherEntries).toEqual(['claude']);
    expect(named.aliases).toEqual([]);
    expect(namedBy(s, 'nobody')).toMatchObject({ otherEntries: [], trusted: [], rules: [], global: false });
  });
});

describe('removeProfile and renameProfile (async)', () => {
  it('removes a profile with its approvals, rules and global, keeping its folders on disk', async () => {
    const work = await createProfile('work', { root, env, tools: ['claude'] });
    await pinFolder(project, 'work', { root, env });
    const dir = toolFolder(work.setup, 'work', 'claude')?.dir ?? '';
    const res = await removeProfile('work', { root, env });
    expect(res.setup.profiles.work).toBeUndefined();
    expect(res.kept).toEqual([dir]);
    expect(res.removedApprovals).toContain(project);
    expect(res.wasGlobal).toBe(false);
    expect((await fs.stat(dir)).isDirectory()).toBe(true);
    await expect(removeProfile('work', { root, env })).rejects.toMatchObject({ code: 'unknown-profile' });
  });

  it('renames a profile and the .agentenv files it wrote, keeping its folders', async () => {
    const work = await createProfile('work', { root, env, tools: ['claude'] });
    await pinFolder(project, 'work', { root, env });
    const dir = toolFolder(work.setup, 'work', 'claude')?.dir;
    const res = await renameProfile('work', 'job', { root, env });
    expect(toolFolder(res.setup, 'job', 'claude')?.dir).toBe(dir);
    // The real folder stays where it was, held; the old name keeps working as another name for the new one.
    expect(res.setup.profiles.work?.aliasOf).toBe('job');
    expect(res.rewritten).toEqual([path.join(project, '.agentenv')]);
    expect(await fs.readFile(path.join(project, '.agentenv'), 'utf8')).toBe('job\n');
    expect((await resolveProfile(project, { env: {}, root })).profile).toBe('job');
  });
});
