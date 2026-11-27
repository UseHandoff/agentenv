import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as library from '../src/index.ts';
import { createProfile, linkProfile } from '../src/profiles.ts';
import { loadSetup, profileFor, renameProfile } from '../src/setup.ts';

/**
 * `profileFor`: the profile a name runs as, the way every command reads it: a profile itself, and an alias (the old
 * name a rename leaves, a link or a held folder) as the profile it stands for. Temp HOME and root only.
 */
let base: string;
let home: string;
let root: string;
let env: Record<string, string>;

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentenv-profile-for-')));
  home = path.join(base, 'home');
  root = path.join(home, '.agentenv');
  await fs.mkdir(home, { recursive: true });
  env = { HOME: home };
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

describe('profileFor', () => {
  it('is exported by the library', () => {
    expect(library.profileFor).toBe(profileFor);
  });

  it('answers a profile as itself, and an unknown name or `system` as nothing', async () => {
    const side = path.join(home, '.claude-side');
    await fs.mkdir(side);
    await linkProfile('side', { claude: side }, { root, env });
    const s = await loadSetup({ root, env });
    expect(profileFor(s, 'side')?.name).toBe('side');
    expect(profileFor(s, 'side')?.tools.claude).toEqual({ dir: side, kind: 'link' });
    expect(profileFor(s, 'nobody')).toBeUndefined();
    expect(profileFor(s, 'system')).toBeUndefined();
    // Never a name inherited from Object's prototype.
    expect(profileFor(s, 'constructor')).toBeUndefined();
  });

  it('answers the old name a rename leaves (an alias) as the renamed profile, with the same link text', async () => {
    const side = path.join(home, '.claude-side');
    await fs.mkdir(side);
    await linkProfile('claude-side', { claude: side }, { root, env });
    const r = await renameProfile('claude-side', 'side', { root, env });
    expect(r.setup.profiles['claude-side']?.aliasOf).toBe('side');
    const s = await loadSetup({ root, env });
    expect(profileFor(s, 'claude-side')?.name).toBe('side');
    expect(profileFor(s, 'claude-side')?.tools.claude).toEqual({ dir: side, kind: 'link' });
    expect(profileFor(s, 'side')?.name).toBe('side');
  });

  it('answers a held folder’s old name (a profile with real folders, renamed) as the renamed profile', async () => {
    await createProfile('work', { root, env, tools: ['claude'] });
    await renameProfile('work', 'job', { root, env });
    const s = await loadSetup({ root, env });
    expect(s.profiles.work?.aliasOf).toBe('job');
    expect(profileFor(s, 'work')?.name).toBe('job');
  });

  it('answers nothing for a rename without an old name; an alias that stands for nothing reads as broken', async () => {
    const side = path.join(home, '.codex-side');
    await fs.mkdir(side);
    await linkProfile('l1', { codex: side }, { root, env });
    await renameProfile('l1', 'l2', { root, env, alias: false });
    const s = await loadSetup({ root, env });
    expect(profileFor(s, 'l1')).toBeUndefined();
    expect(profileFor(s, 'l2')?.name).toBe('l2');
    // A link in profiles/ to a profile that isn't there: a broken entry of its own name, never another profile.
    await fs.symlink('gone', path.join(root, 'profiles', 'dangling'));
    const t = await loadSetup({ root, env });
    expect(profileFor(t, 'dangling')?.name).toBe('dangling');
    expect(profileFor(t, 'dangling')?.tools.claude?.broken).toBeDefined();
  });
});
