import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pinFolder, trustedPin, unpinFolder } from '../src/local.ts';
import { createProfile } from '../src/profiles.ts';
import { resolveProfile } from '../src/resolve.ts';
import { loadSetup } from '../src/setup.ts';

/**
 * The library side of `agentenv local`: pin and approve a folder (the file plus its line in `<root>/trusted`), take it
 * away again without touching folder rules, and refuse a setup from a newer agentenv. Everything happens in a temp
 * HOME and root.
 */
let base: string;
let home: string;
let root: string;
let project: string;
let env: Record<string, string>;

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentenv-local-')));
  home = path.join(base, 'home');
  root = path.join(home, '.agentenv');
  project = path.join(home, 'Code', 'acme');
  await fs.mkdir(project, { recursive: true });
  env = { HOME: home };
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

const trustedText = () => fs.readFile(path.join(root, 'trusted'), 'utf8').catch(() => '');

describe('pinFolder', () => {
  it('writes .agentenv, approves it in <root>/trusted, and agentenv then answers that profile for the folder', async () => {
    await createProfile('work', { root, env, tools: ['claude'] });
    const { file } = await pinFolder(project, 'work', { root, env });
    expect(file).toBe(path.join(project, '.agentenv'));
    expect(await fs.readFile(file, 'utf8')).toBe('work\n');
    expect(await trustedText()).toContain(`work ${project}\n`);
    const r = await resolveProfile(project, { env: {}, root });
    expect(r.profile).toBe('work');
    expect(r.source.kind).toBe('pin');
    expect(await trustedPin(project, { root })).toBe('work');
  });

  it('pins system too (your normal sign-in)', async () => {
    await createProfile('work', { root, env, tools: ['claude'] });
    await pinFolder(project, 'system', { root, env });
    expect(await trustedPin(project, { root })).toBe('system');
    expect((await resolveProfile(project, { env: {}, root })).profile).toBe('system');
  });

  it('refuses an unknown profile, a tool folder and a profile folder, writing nothing', async () => {
    const work = await createProfile('work', { root, env, tools: ['claude'] });
    const before = await trustedText();
    await expect(pinFolder(project, 'nobody', { root, env })).rejects.toMatchObject({ code: 'unknown-profile' });
    const tool = path.join(home, '.claude');
    await fs.mkdir(tool, { recursive: true });
    await expect(pinFolder(tool, 'work', { root, env })).rejects.toMatchObject({ code: 'protected-folder' });
    const dir = work.setup.profiles.work?.tools.claude?.dir ?? '';
    await expect(pinFolder(dir, 'work', { root, env })).rejects.toMatchObject({ code: 'protected-folder' });
    expect(await trustedText()).toBe(before);
    await expect(fs.stat(path.join(project, '.agentenv'))).rejects.toThrow();
  });

  it('keeps folder rules', async () => {
    await createProfile('work', { root, env, tools: ['claude'] });
    await fs.writeFile(path.join(root, 'rules'), `work ${project}\n`);
    await pinFolder(project, 'work', { root, env });
    expect((await loadSetup({ root })).rules[project]).toBe('work');
  });

  it('refuses a setup from a newer agentenv, for every write, and changes nothing', async () => {
    await fs.mkdir(root, { recursive: true });
    const newer = JSON.stringify({ version: 3, layout: 'something-else' });
    await fs.writeFile(path.join(root, 'config.json'), newer);
    await expect(pinFolder(project, 'system', { root, env })).rejects.toMatchObject({ code: 'newer-config' });
    await expect(createProfile('work', { root, env, tools: ['claude'] })).rejects.toMatchObject({
      code: 'newer-config',
    });
    expect(await fs.readFile(path.join(root, 'config.json'), 'utf8')).toBe(newer);
    await expect(fs.stat(path.join(root, 'profiles'))).rejects.toThrow();
  });

  it('a bad line in a root file stops every write and every read, naming the file and line', async () => {
    await createProfile('work', { root, env, tools: ['claude'] });
    await fs.writeFile(path.join(root, 'trusted'), `work ${project}\nnot-a-path\n`);
    await expect(loadSetup({ root })).rejects.toThrow(/trusted:2/);
    await expect(pinFolder(project, 'work', { root, env })).rejects.toMatchObject({ code: 'bad-config' });
  });
});

describe('unpinFolder', () => {
  it('removes the approval and the file, never the folder rules', async () => {
    await createProfile('work', { root, env, tools: ['claude'] });
    await pinFolder(project, 'work', { root, env });
    await fs.writeFile(path.join(root, 'rules'), `work ${project}\n`);
    const r = await unpinFolder(project, 'work', { root, env });
    expect(r).toMatchObject({ changed: true, removedFile: true });
    await expect(fs.stat(path.join(project, '.agentenv'))).rejects.toThrow();
    expect(r.setup.rules[project]).toBe('work');
    expect(await trustedPin(project, { root })).toBeNull();
  });

  it('leaves a pin for another profile alone', async () => {
    await createProfile('work', { root, env, tools: ['claude'] });
    await createProfile('side', { root, env, tools: ['claude'] });
    await pinFolder(project, 'side', { root, env });
    const r = await unpinFolder(project, 'work', { root, env });
    expect(r.changed).toBe(false);
    expect(await trustedPin(project, { root })).toBe('side');
  });

  it('removes the approval but not a file that was changed by hand to name another profile', async () => {
    await createProfile('work', { root, env, tools: ['claude'] });
    await pinFolder(project, 'work', { root, env });
    await fs.writeFile(path.join(project, '.agentenv'), 'side\n');
    const r = await unpinFolder(project, 'work', { root, env });
    expect(r).toMatchObject({ changed: true, removedFile: false });
    expect(await fs.readFile(path.join(project, '.agentenv'), 'utf8')).toBe('side\n');
  });
});
