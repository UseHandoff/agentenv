import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { envFor } from '../src/env.ts';
import { keychainNames } from '../src/keychain.ts';
import { pinFolder } from '../src/local.ts';
import { withLock } from '../src/lock.ts';
import { createProfile, linkProfile } from '../src/profiles.ts';
import { resolveProfile } from '../src/resolve.ts';
import {
  listProfiles,
  loadSetup,
  namedBy,
  removeProfile,
  renameProfile,
  toolFolder,
  unlinkTool,
} from '../src/setup.ts';
import { layoutOf } from '../src/store.ts';
import { diffFingerprints, fingerprint, POSIX } from './helpers/sandbox.ts';

/**
 * Profiles are folders, like rbenv's versions: what the reader makes of each kind of entry, the exact spelling a
 * linked folder keeps (Claude keys a sign-in to it), the changes (add, link, remove, rename, unlink) and a profile
 * that speaks only for the tools it has. Temp HOME and root only.
 */
let base: string;
let home: string;
let root: string;
let project: string;
let env: Record<string, string>;

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentenv-layout-')));
  home = path.join(base, 'home');
  root = path.join(home, '.agentenv');
  project = path.join(home, 'Code', 'acme');
  await fs.mkdir(project, { recursive: true });
  env = { HOME: home };
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

const p = (...parts: string[]) => path.join(root, 'profiles', ...parts);

async function mkdirs(...dirs: string[]) {
  for (const d of dirs) await fs.mkdir(d, { recursive: true });
}

describe('the reader', () => {
  it('reads each entry kind: real, link, alias by name and by path, held with and without a name, broken', async () => {
    const side = path.join(home, '.claude-side');
    await mkdirs(p('work', 'claude'), p('work', 'codex'), side, p('old', 'claude'), p('left', 'codex'));
    await fs.writeFile(p('work', 'label'), 'work\n');
    await fs.writeFile(p('work', 'keep-env'), '# keys this profile lets through\nANTHROPIC_API_KEY\n');
    await fs.mkdir(p('side'));
    await fs.symlink(side, p('side', 'claude'));
    await fs.symlink('work', p('w'));
    await fs.symlink(p('work'), p('w2'));
    await fs.writeFile(p('old', 'held'), 'work\n');
    await fs.writeFile(p('left', 'held'), '');
    await fs.mkdir(p('bad'));
    await fs.symlink('relative/claude', p('bad', 'claude'));
    await fs.symlink(path.join(home, 'gone'), p('bad', 'codex'));
    await fs.mkdir(p('dots'));
    await fs.symlink(`${home}/x/../.claude-side`, p('dots', 'claude'));
    await fs.symlink('nobody', p('lost'));

    const s = await loadSetup({ root });
    const rr = await fs.realpath(root);
    expect(s.format).toBe('folders');
    expect(s.profiles.work).toMatchObject({
      label: 'work',
      keepEnv: ['ANTHROPIC_API_KEY'],
      tools: { claude: { dir: path.join(rr, 'profiles', 'work', 'claude'), kind: 'real' } },
    });
    expect(toolFolder(s, 'side', 'claude')).toEqual({ dir: side, kind: 'link' });
    expect(s.profiles.w?.aliasOf).toBe('work');
    expect(s.profiles.w2?.aliasOf).toBe('work');
    expect(toolFolder(s, 'w', 'codex')?.dir).toBe(path.join(rr, 'profiles', 'work', 'codex'));
    expect(s.profiles.old?.aliasOf).toBe('work'); // a held folder kept for "work" is another name for it
    expect(s.profiles.left).toBeUndefined(); // held, left by remove: not a profile
    expect(layoutOf(s)?.held.left).toMatchObject({ name: 'left', dirs: [path.join(rr, 'profiles', 'left', 'codex')] });
    expect(s.profiles.bad?.tools.claude?.broken).toMatch(/not an absolute path/);
    expect(s.profiles.bad?.tools.codex?.broken).toMatch(/isn't there/);
    // Windows itself takes the ".." out of a link's text when it is made, so only POSIX can hold such a link.
    if (POSIX) expect(s.profiles.dots?.tools.claude?.broken).toMatch(/\.\./);
    expect(s.profiles.lost?.tools.claude?.broken).toMatch(/isn't a profile/);
    expect(listProfiles(s, { skipAliases: true }).map((e) => e.name)).toEqual(['bad', 'dots', 'lost', 'side', 'work']);
  });

  it('reads root files with comments, and stops on a bad line (naming file and line)', async () => {
    await mkdirs(p('work', 'claude'));
    await fs.writeFile(path.join(root, 'profile'), '# the global profile\nwork\n');
    await fs.writeFile(path.join(root, 'rules'), `# rules\nwork ${home}/Code\n`);
    await fs.writeFile(path.join(root, 'labels'), `work ${home}/Code\n`);
    await fs.mkdir(path.join(root, 'settings'));
    await fs.writeFile(path.join(root, 'settings', 'label-mismatch'), 'block\n');
    await fs.writeFile(path.join(root, 'settings', 'hand-set'), 'ignore\n');
    const s = await loadSetup({ root });
    expect(s).toMatchObject({
      global: 'work',
      rules: { [`${home}/Code`]: 'work' },
      labels: { [`${home}/Code`]: 'work' },
      settings: { labelMismatch: 'block', respectHandSetEnv: false },
    });
    await fs.writeFile(path.join(root, 'labels'), `work ${home}/Code\nWork relative\n`);
    await expect(loadSetup({ root })).rejects.toThrow(/labels:2/);
    await fs.writeFile(path.join(root, 'labels'), '');
    await fs.writeFile(path.join(root, 'settings', 'hand-set'), 'maybe\n');
    await expect(loadSetup({ root })).rejects.toThrow(/hand-set: must be respect or ignore/);
  });

  it('reads an old config.json as it is (config-v1), writing nothing', async () => {
    await fs.mkdir(root, { recursive: true });
    const side = path.join(home, '.claude-side');
    await fs.mkdir(side);
    await fs.writeFile(
      path.join(root, 'config.json'),
      JSON.stringify({ version: 1, profiles: { side: { adopted: true, tools: { claude: { dir: side } } } } }),
    );
    const before = await fingerprint(base);
    const s = await loadSetup({ root });
    expect(s.format).toBe('config-v1');
    expect(toolFolder(s, 'side', 'claude')?.dir).toBe(side);
    expect((await resolveProfile(project, { env: { AGENTENV_PROFILE: 'side' }, root })).profile).toBe('side');
    expect(diffFingerprints(before, await fingerprint(base))).toEqual([]);
  });
});

describe('the spelling of a linked folder (Claude keys its sign-in to it)', () => {
  for (const [what, make] of [
    ['a space', (h: string) => path.join(h, 'my claude')],
    ['NFD letters', (h: string) => path.join(h, '.claude-café')],
    ['NFC letters', (h: string) => path.join(h, '.claude-café')],
    ['a trailing slash', (h: string) => `${path.join(h, '.claude-slash')}/`],
  ] as const) {
    // Windows drops a trailing slash from a link's text; Claude's sign-in is keyed to the text only on macOS.
    it.skipIf(!POSIX && what === 'a trailing slash')(
      `keeps ${what} byte for byte, through loadSetup and envFor`,
      async () => {
        const dir = make(home);
        await fs.mkdir(dir.replace(/\/$/, ''), { recursive: true });
        await linkProfile('side', { claude: dir }, { root, env });
        const s = await loadSetup({ root });
        expect(toolFolder(s, 'side', 'claude')?.dir).toBe(dir);
        const plan = await envFor('side', 'claude', { base: {}, root, setup: s, announceProfile: false });
        expect(Buffer.from(plan.env.CLAUDE_CONFIG_DIR ?? '')).toEqual(Buffer.from(dir));
        expect(keychainNames(plan.env.CLAUDE_CONFIG_DIR)).toEqual(keychainNames(dir));
      },
    );
  }

  it('keeps a symlinked folder inside the path as typed, and spells real folders under the real root', async () => {
    const real = path.join(base, 'real-home-claude');
    await fs.mkdir(real);
    const via = path.join(home, 'linked-dir');
    await fs.symlink(base, via);
    const typed = path.join(via, 'real-home-claude');
    await linkProfile('side', { claude: typed }, { root, env });
    expect(toolFolder(await loadSetup({ root }), 'side', 'claude')?.dir).toBe(typed);
    // A root that is itself a symlink (a dotfiles setup): real folders are spelled under its real path.
    const realRoot = path.join(base, 'dotfiles-agentenv');
    await fs.mkdir(realRoot);
    const linkedRoot = path.join(home, '.agentenv-linked');
    await fs.symlink(realRoot, linkedRoot);
    const made = await createProfile('work', { root: linkedRoot, env, tools: ['claude'] });
    expect(toolFolder(made.setup, 'work', 'claude')?.dir).toBe(path.join(realRoot, 'profiles', 'work', 'claude'));
  });
});

describe('a profile speaks only for the tools it has', () => {
  it('a Claude-only profile pinned in a folder leaves codex there to the next source; system decides every tool', async () => {
    await createProfile('work', { root, env, tools: ['claude'] });
    await createProfile('outer', { root, env, tools: ['codex'] });
    await fs.writeFile(path.join(root, 'rules'), `outer ${home}/Code\n`);
    await pinFolder(project, 'work', { root, env });
    expect((await resolveProfile(project, { env: {}, root, tool: 'claude' })).profile).toBe('work');
    const codex = await resolveProfile(project, { env: {}, root, tool: 'codex' });
    expect(codex).toMatchObject({ profile: 'outer', source: { kind: 'rule' } });
    expect(codex.passedOver).toEqual([
      { profile: 'work', source: { kind: 'pin', file: path.join(project, '.agentenv') } },
    ]);
    await pinFolder(project, 'system', { root, env });
    expect((await resolveProfile(project, { env: {}, root, tool: 'codex' })).profile).toBe('system');
    // With no tool asked about, the folder's own choice is the answer.
    await pinFolder(project, 'work', { root, env });
    expect((await resolveProfile(project, { env: {}, root })).profile).toBe('work');
  });

  it('an unknown profile and a broken entry still stop the tool', async () => {
    await fs.mkdir(p('bad'), { recursive: true });
    await fs.symlink('relative', p('bad', 'claude'));
    const s = await loadSetup({ root });
    expect(
      (await resolveProfile(project, { env: { AGENTENV_PROFILE: 'nope' }, root, setup: s, tool: 'codex' })).known,
    ).toBe(false);
    expect(
      (await resolveProfile(project, { env: { AGENTENV_PROFILE: 'bad' }, root, setup: s, tool: 'claude' })).profile,
    ).toBe('bad');
    await expect(envFor('bad', 'claude', { base: {}, root, setup: s })).rejects.toMatchObject({ exitCode: 66 });
  });
});

describe('changes', () => {
  it('link refuses a missing folder, your normal folder, a folder inside the root and one another profile uses', async () => {
    const side = path.join(home, '.claude-side');
    await mkdirs(side, path.join(home, '.claude'));
    await linkProfile('side', { claude: side }, { root, env });
    await expect(linkProfile('x', { claude: path.join(home, 'nope') }, { root, env })).rejects.toMatchObject({
      code: 'missing-folder',
    });
    await expect(linkProfile('x', { claude: path.join(home, '.claude') }, { root, env })).rejects.toMatchObject({
      code: 'system-folder',
    });
    await expect(linkProfile('x', { claude: p('side') }, { root, env })).rejects.toMatchObject({ code: 'inside-root' });
    await expect(linkProfile('x', { claude: side }, { root, env })).rejects.toMatchObject({ code: 'folder-in-use' });
    await expect(linkProfile('x', { claude: '~/.claude-side' }, { root, env })).rejects.toMatchObject({
      code: 'bad-path',
    });
    const twin = path.join(home, 'twin');
    await fs.symlink(side, twin);
    const r = await linkProfile('y', { claude: twin }, { root, env });
    expect(r.warnings.map((w) => w.code)).toContain('same-folder');
  });

  it('remove never deletes a real folder: it is held, and its links, label, aliases, approvals and rules go', async () => {
    const side = path.join(home, '.codex-side');
    await fs.mkdir(side);
    const work = await createProfile('work', { root, env, tools: ['claude'], label: 'work' });
    await linkProfile('work', { codex: side }, { root, env });
    await fs.symlink('work', p('w'));
    await pinFolder(project, 'w', { root, env });
    await fs.writeFile(path.join(root, 'rules'), `work ${home}/Code\n`);
    await fs.writeFile(path.join(root, 'profile'), 'work\n');
    const claude = toolFolder(work.setup, 'work', 'claude')?.dir ?? '';
    const r = await removeProfile('work', { root, env });
    expect(r.kept).toEqual([claude]);
    expect(r.wasGlobal).toBe(true);
    expect(r.removedRules).toEqual([`${home}/Code`]);
    expect(r.removedApprovals.length).toBeGreaterThan(0);
    expect(r.setup.profiles.work).toBeUndefined();
    expect(r.setup.profiles.w).toBeUndefined();
    expect((await fs.stat(claude)).isDirectory()).toBe(true);
    expect(await fs.readFile(p('work', 'held'), 'utf8')).toBe('\n');
    await expect(fs.lstat(p('work', 'codex'))).rejects.toThrow();
    expect((await fs.stat(side)).isDirectory()).toBe(true);
    // `add` uses the held folder again, with a warning about its sign-in.
    const again = await createProfile('work', { root, env, tools: ['claude'] });
    expect(again.warnings.map((w) => w.code)).toContain('reused-folder');
  });

  it('rename never moves a real folder; the old name keeps working, or not with alias: false', async () => {
    const side = path.join(home, '.codex-side');
    await fs.mkdir(side);
    const work = await createProfile('work', { root, env, tools: ['claude'], label: 'work' });
    await linkProfile('work', { codex: side }, { root, env });
    const claude = toolFolder(work.setup, 'work', 'claude')?.dir ?? '';
    const r = await renameProfile('work', 'job', { root, env });
    expect(toolFolder(r.setup, 'job', 'claude')).toEqual({ dir: claude, kind: 'link' });
    expect(toolFolder(r.setup, 'job', 'codex')).toEqual({ dir: side, kind: 'link' });
    expect(r.setup.profiles.job?.label).toBe('work');
    expect(r.setup.profiles.work?.aliasOf).toBe('job');
    expect((await fs.stat(claude)).isDirectory()).toBe(true);
    // A profile with only links leaves an alias behind (or nothing).
    await linkProfile('l1', { codex: path.join(home, '.codex-l1') }, { root, env }).catch(() => undefined);
    await fs.mkdir(path.join(home, '.codex-l1'));
    await linkProfile('l1', { codex: path.join(home, '.codex-l1') }, { root, env });
    const a = await renameProfile('l1', 'l2', { root, env });
    expect(await fs.readlink(p('l1'))).toBe('l2');
    expect(a.setup.profiles.l1?.aliasOf).toBe('l2');
    const b = await renameProfile('l2', 'l3', { root, env, alias: false });
    expect(b.setup.profiles.l2).toBeUndefined();
    await expect(fs.lstat(p('l2'))).rejects.toThrow();
    // The alias "l1" now stands for l3.
    expect(b.setup.profiles.l1?.aliasOf).toBe('l3');
  });

  it('unlinkTool refuses a real folder and a changed text, removes the empty profile folder, and waits for the lock', async () => {
    const side = path.join(home, '.claude-side');
    await fs.mkdir(side);
    await linkProfile('side', { claude: side }, { root, env });
    const work = await createProfile('work', { root, env, tools: ['claude'] });
    expect(
      (await unlinkTool('work', 'claude', { root, env, expect: toolFolder(work.setup, 'work', 'claude')?.dir ?? '' }))
        .why,
    ).toBe('real-folder');
    expect((await unlinkTool('side', 'claude', { root, env, expect: `${side}x` })).why).toBe('not-expected');
    // A second writer waits while another holds the lock.
    let released = false;
    const holder = withLock(root, async () => {
      await new Promise((r) => setTimeout(r, 200));
      released = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    const done = await unlinkTool('side', 'claude', { root, env, expect: side });
    await holder;
    expect(released).toBe(true);
    expect(done.removed).toBe(true);
    await expect(fs.lstat(p('side'))).rejects.toThrow();
    expect((await fs.stat(side)).isDirectory()).toBe(true);
  });

  it('namedBy lists every kind of name: entries, Console, label, keep-env, approvals, rules, aliases, global', async () => {
    await createProfile('work', { root, env, tools: ['claude', 'codex'], label: 'work', auth: 'api-key' });
    await fs.mkdir(p('work', 'anthropic'));
    await fs.symlink('work', p('w'));
    await pinFolder(project, 'work', { root, env });
    await fs.writeFile(path.join(root, 'rules'), `work ${home}/Code\n`);
    await fs.writeFile(path.join(root, 'profile'), 'work\n');
    expect(namedBy(await loadSetup({ root }), 'work')).toMatchObject({
      otherEntries: ['claude', 'codex'],
      console: true,
      label: true,
      keepEnv: true,
      rules: [`${home}/Code`],
      aliases: ['w'],
      global: true,
    });
  });

  // agentenv makes no shims on Windows yet.
  it.skipIf(!POSIX)('every change regenerates shims only when the root has shims', async () => {
    await createProfile('work', { root, env, tools: ['claude'] });
    await expect(fs.stat(path.join(root, 'shims'))).rejects.toThrow();
    await fs.mkdir(path.join(root, 'shims'));
    await createProfile('more', { root, env: { ...env, PATH: '/usr/bin:/bin' }, tools: ['claude'] });
    const shim = await fs.readFile(path.join(root, 'shims', 'claude'), 'utf8');
    expect(shim).toContain("'more')");
    // A newer agentenv's shim is never written over.
    const newer = shim.replace(/^# agentenv-version: .*$/m, '# agentenv-version: 99.0.0');
    await fs.writeFile(path.join(root, 'shims', 'claude'), newer);
    await createProfile('third', { root, env: { ...env, PATH: '/usr/bin:/bin' }, tools: ['claude'] });
    expect(await fs.readFile(path.join(root, 'shims', 'claude'), 'utf8')).toBe(newer);
  });
});
