import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseConfig } from '../src/legacy.ts';
import { pinFolder } from '../src/local.ts';
import { migrate, migrateFaults } from '../src/migrate.ts';
import { createProfile } from '../src/profiles.ts';
import { resolveProfile } from '../src/resolve.ts';
import { loadSetup, toolFolder } from '../src/setup.ts';
import { diffFingerprints, fingerprint, type Entry } from './helpers/sandbox.ts';

/**
 * Moving an old config.json setup to folders (L36): each mapping row, each stop case changing nothing, an interruption
 * after each journal step finished by the next run, idempotence, the backup's exact bytes, the stub an older agentenv
 * refuses, and nothing written inside any tool folder.
 */
let base: string;
let home: string;
let root: string;
let rr: string;
let project: string;
let env: Record<string, string>;
let side: string;
let consoleSide: string;

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentenv-migrate-')));
  home = path.join(base, 'home');
  root = path.join(home, '.agentenv');
  project = path.join(home, 'Code', 'acme');
  side = path.join(home, '.claude-side');
  consoleSide = path.join(home, '.anthropic-side');
  for (const d of [project, side, consoleSide, root]) await fs.mkdir(d, { recursive: true });
  await fs.writeFile(path.join(side, 'settings.json'), '{}\n');
  rr = await fs.realpath(root);
  env = { HOME: home };
});

afterEach(async () => {
  migrateFaults.failAfter = -1;
  await fs.rm(base, { recursive: true, force: true });
});

const cfgFile = () => path.join(root, 'config.json');

/** An old setup with every row of the mapping table. */
async function oldSetup(): Promise<string> {
  const created = (name: string, tool: string) => path.join(rr, 'profiles', name, tool);
  for (const d of [
    created('work', 'claude'),
    created('work', 'codex'),
    created('old', 'claude'), // a renamed profile's folder: "renamed" keeps it at profiles/old
    created('gone', 'codex'), // left by a removed profile
    created('iso', 'claude'),
  ])
    await fs.mkdir(d, { recursive: true });
  await fs.writeFile(path.join(created('work', 'codex'), 'config.toml'), 'cli_auth_credentials_store = "file"\n');
  const config = {
    version: 1,
    global: 'work',
    profiles: {
      work: {
        label: 'work',
        tools: {
          claude: { dir: created('work', 'claude') },
          codex: { dir: created('work', 'codex'), auth: 'api-key' },
        },
        keepEnv: ['MY_TOKEN'],
      },
      renamed: { tools: { claude: { dir: created('old', 'claude') } }, color: 'teal' },
      side: {
        adopted: true,
        label: 'personal',
        tools: { claude: { dir: side, isolateConsoleProfiles: true, consoleDir: consoleSide } },
      },
      iso: { tools: { claude: { dir: created('iso', 'claude'), isolateConsoleProfiles: true } } },
    },
    trusted: { [project]: 'work', [path.join(home, 'Code', 'ACME')]: 'work' },
    rules: { [path.join(home, 'Code')]: 'side' },
    labels: { [path.join(home, 'Code')]: 'personal' },
    settings: { labelMismatch: 'block', respectHandSetEnv: true, future: 1 },
    someApp: { kept: true },
  };
  const text = JSON.stringify(config, null, 2);
  await fs.writeFile(cfgFile(), text);
  await fs.writeFile(path.join(project, '.agentenv'), 'work\n');
  return text;
}

/** Fingerprints every tool folder (nothing inside them may change). */
async function toolFolders(): Promise<Map<string, Entry>> {
  const out = new Map<string, Entry>();
  for (const d of [
    side,
    consoleSide,
    path.join(rr, 'profiles', 'work', 'codex'),
    path.join(rr, 'profiles', 'old', 'claude'),
  ])
    for (const [k, v] of await fingerprint(d)) out.set(`${d}:${k}`, v);
  return out;
}

describe('migrate', () => {
  it('maps every row, keeps the old bytes in config-v1.json, and writes the stub last', async () => {
    const text = await oldSetup();
    const before = await toolFolders();
    const profileBefore = (await resolveProfile(project, { env: {}, root })).profile;
    const r = await migrate({ root, env });
    expect(r.migrated).toBe(true);
    expect(r.keptInBackup).toEqual(
      expect.arrayContaining(['"someApp"', '"settings.future"', '"profiles.renamed.color"']),
    );
    expect(await fs.readFile(path.join(root, 'config-v1.json'), 'utf8')).toBe(text);
    expect(r.steps.join('\n')).toMatch(/approvals carried over: 2/);
    const s = await loadSetup({ root });
    expect(s.format).toBe('folders');
    // created: stays where it is (a real folder)
    expect(toolFolder(s, 'work', 'claude')).toEqual({ dir: path.join(rr, 'profiles', 'work', 'claude'), kind: 'real' });
    // api-key + keepEnv
    expect([...(s.profiles.work?.keepEnv ?? [])].sort()).toEqual(
      expect.arrayContaining(['MY_TOKEN', 'OPENAI_API_KEY']),
    );
    // adopted: a link with the stored text, exactly; Console: a link
    expect(await fs.readlink(path.join(root, 'profiles', 'side', 'claude'))).toBe(side);
    expect(s.profiles.side?.console).toEqual({ dir: consoleSide, kind: 'link' });
    expect(s.profiles.side?.label).toBe('personal');
    // created under another name: a link to it, and that folder held for its profile
    expect(toolFolder(s, 'renamed', 'claude')).toEqual({
      dir: path.join(rr, 'profiles', 'old', 'claude'),
      kind: 'link',
    });
    expect((await fs.readFile(path.join(root, 'profiles', 'old', 'held'), 'utf8')).trim()).toBe('renamed');
    // a removed profile's folder: held, empty
    expect(await fs.readFile(path.join(root, 'profiles', 'gone', 'held'), 'utf8')).toBe('');
    expect(s.profiles.gone).toBeUndefined();
    // isolateConsoleProfiles on a created profile: the anthropic folder in place
    expect(s.profiles.iso?.console).toEqual({ dir: path.join(rr, 'profiles', 'iso', 'anthropic'), kind: 'real' });
    // root files
    expect(s).toMatchObject({
      global: 'work',
      trusted: { [project]: 'work', [path.join(home, 'Code', 'ACME')]: 'work' },
      rules: { [path.join(home, 'Code')]: 'side' },
      labels: { [path.join(home, 'Code')]: 'personal' },
      settings: { labelMismatch: 'block', respectHandSetEnv: true },
    });
    // The stub: an older agentenv refuses it.
    const stub = await fs.readFile(cfgFile(), 'utf8');
    expect(() => parseConfig(stub)).toThrow(/made by a newer agentenv/);
    expect((await resolveProfile(project, { env: {}, root })).profile).toBe(profileBefore);
    expect(diffFingerprints(before, await toolFolders())).toEqual([]);
    await expect(fs.stat(path.join(root, 'migrate.journal'))).rejects.toThrow();
    // A second run has nothing to do.
    expect(await migrate({ root, env })).toEqual({ migrated: false, steps: [], keptInBackup: [] });
  });

  it('--dry-run shows the plan and changes nothing', async () => {
    await oldSetup();
    const before = await fingerprint(base);
    const r = await migrate({ root, env, dryRun: true });
    expect(r.migrated).toBe(false);
    expect(r.steps.join('\n')).toMatch(/profiles\/side\/claude -> /);
    expect(diffFingerprints(before, await fingerprint(base))).toEqual([]);
  });

  for (const [what, setupStop] of [
    [
      'a created folder spelled under another root',
      async () => {
        await fs.writeFile(
          cfgFile(),
          JSON.stringify({
            version: 1,
            profiles: { work: { tools: { claude: { dir: '/elsewhere/profiles/work/claude' } } } },
          }),
        );
      },
    ],
    [
      'a folder that would be held for one profile and be another profile’s own',
      async () => {
        await fs.mkdir(path.join(rr, 'profiles', 'work', 'claude'), { recursive: true });
        await fs.writeFile(
          cfgFile(),
          JSON.stringify({
            version: 1,
            profiles: {
              work: { tools: { codex: { dir: path.join(rr, 'profiles', 'work-2', 'codex') } } },
              home: { tools: { claude: { dir: path.join(rr, 'profiles', 'work', 'claude') } } },
            },
          }),
        );
      },
    ],
    [
      'an anthropic folder present while isolation is off',
      async () => {
        await fs.mkdir(path.join(rr, 'profiles', 'work', 'anthropic'), { recursive: true });
        await fs.mkdir(path.join(rr, 'profiles', 'work', 'claude'), { recursive: true });
        await fs.writeFile(
          cfgFile(),
          JSON.stringify({
            version: 1,
            profiles: { work: { tools: { claude: { dir: path.join(rr, 'profiles', 'work', 'claude') } } } },
          }),
        );
      },
    ],
  ] as const) {
    it(`stops, changing nothing, for ${what}`, async () => {
      await setupStop();
      const before = await fingerprint(base);
      const r = await migrate({ root, env });
      expect(r.migrated).toBe(false);
      expect(r.stopped).toBeTruthy();
      expect(diffFingerprints(before, await fingerprint(base))).toEqual([]);
      // A write that needs the migration is refused the same way.
      await expect(createProfile('more', { root, env, tools: ['claude'] })).rejects.toMatchObject({
        code: 'migration-stopped',
      });
      expect(diffFingerprints(before, await fingerprint(base))).toEqual([]);
    });
  }

  it('refuses a broken or newer config.json without touching it', async () => {
    await fs.writeFile(cfgFile(), '{ not json');
    await expect(migrate({ root, env })).rejects.toMatchObject({ code: 'bad-config' });
    await fs.writeFile(cfgFile(), '{"version": 7}');
    await expect(migrate({ root, env })).rejects.toMatchObject({ code: 'newer-config' });
    expect(await fs.readFile(cfgFile(), 'utf8')).toBe('{"version": 7}');
  });

  it('an interruption after each journal step is undone and finished by the next run', async () => {
    const text = await oldSetup();
    const plan = await migrate({ root, env, dryRun: true });
    const steps = plan.steps.filter((s) => !s.startsWith('approvals') && !s.startsWith('config.json')).length;
    for (let n = 0; n <= steps; n++) {
      migrateFaults.failAfter = n;
      await expect(migrate({ root, env })).rejects.toThrow(/interrupted/);
      migrateFaults.failAfter = -1;
      expect(await fs.readFile(cfgFile(), 'utf8')).toBe(text);
      // Reads still work on the half-moved root (config.json is the old one).
      expect((await loadSetup({ root })).format).toBe('config-v1');
      const r = await migrate({ root, env });
      expect(r.migrated, `after step ${n}`).toBe(true);
      expect((await loadSetup({ root })).profiles.side?.tools.claude?.dir).toBe(side);
      // Put the old setup back for the next round.
      await fs.rm(base, { recursive: true, force: true });
      for (const d of [project, side, consoleSide, root]) await fs.mkdir(d, { recursive: true });
      await fs.writeFile(path.join(side, 'settings.json'), '{}\n');
      await oldSetup();
    }
  });

  it('runs by itself at the first change (a read never migrates), and the pin a write makes is approved', async () => {
    await oldSetup();
    const before = await fs.readFile(cfgFile(), 'utf8');
    await loadSetup({ root });
    await resolveProfile(project, { env: {}, root });
    expect(await fs.readFile(cfgFile(), 'utf8')).toBe(before);
    const other = path.join(home, 'Code', 'other');
    await fs.mkdir(other);
    await pinFolder(other, 'side', { root, env });
    expect((await loadSetup({ root })).format).toBe('folders');
    expect((await resolveProfile(other, { env: {}, root })).profile).toBe('side');
    expect((await resolveProfile(project, { env: {}, root })).profile).toBe('work');
  });
});
