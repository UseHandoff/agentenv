import fs from 'node:fs/promises';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { keychainNames } from '../src/keychain.ts';
import { loadSetup } from '../src/setup.ts';
import { TOOLS } from '../src/tools.ts';
import { REVIEWED } from './helpers/reviewed-env.ts';
import { POSIX, sandbox, which, type Sandbox } from './helpers/sandbox.ts';

/** Names matching `extract` anywhere in a (large) binary, read in chunks. */
async function namesIn(file: string, extract: RegExp): Promise<Set<string>> {
  const fh = await fs.open(file, 'r');
  const names = new Set<string>();
  try {
    const buf = Buffer.alloc(16 << 20);
    let pos = 0;
    let tail = '';
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const text = tail + buf.subarray(0, bytesRead).toString('latin1');
      for (const m of text.matchAll(extract)) names.add(m[0]);
      tail = text.slice(-256);
    }
  } finally {
    await fh.close();
  }
  return names;
}

/**
 * Opt-in (AGENTENV_REAL_TOOLS=1): runs the real `claude` and `codex` from your PATH inside a temp
 * HOME. Never signs in. Claude's Keychain lookups go to a stand-in `security` that answers
 * "not found"; Codex runs in file-storage mode through the seeded config.toml.
 */
const ENABLED = process.env.AGENTENV_REAL_TOOLS === '1' && POSIX;

let sb: Sandbox;
let dirs: { claude: string; codex: string };
let project: string;
const real: { claude?: string; codex?: string } = {};

beforeAll(async () => {
  if (!ENABLED) return;
  real.claude = await which('claude');
  real.codex = await which('codex');
  sb = await sandbox({ tools: [] });
  // Symlinks to the real binaries, so the sandbox PATH holds nothing else of yours.
  for (const t of ['claude', 'codex'] as const) {
    const r = real[t];
    if (r) await fs.symlink(r, path.join(sb.fakeBin, t));
  }
  for (const args of [['init'], ['add', 'work', '--label', 'work']]) {
    const r = await sb.run(args);
    expect(r.code, r.stderr).toBe(0);
  }
  const cfg = JSON.parse(JSON.stringify(await loadSetup({ root: sb.root })));
  dirs = { claude: cfg.profiles.work.tools.claude.dir, codex: cfg.profiles.work.tools.codex.dir };
  project = await sb.mkdir('home/Code/acme');
  const pin = await sb.run(['local', 'work'], { cwd: project });
  expect(pin.code, pin.stderr).toBe(0);
});
afterAll(() => sb?.cleanup());

describe.skipIf(!ENABLED)('real tools (opt-in)', () => {
  it('claude --version runs through the shim and through exec', async () => {
    if (!real.claude) return;
    const viaShim = await sb.spawn('/bin/sh', ['-c', 'claude --version'], { cwd: project });
    expect(viaShim.code, viaShim.stderr).toBe(0);
    expect(viaShim.stdout).toMatch(/\d+\.\d+\.\d+ \(Claude Code\)/);
    const viaExec = await sb.run(['exec', 'claude', '--version'], { cwd: project });
    expect(viaExec.code, viaExec.stderr).toBe(0);
    expect(viaExec.stdout).toBe(viaShim.stdout);
  });

  it("claude auth status --json asks only for this profile's Keychain entries, and writes only in its folder", async () => {
    if (!real.claude) return;
    const r = await sb.spawn('/bin/sh', ['-c', 'claude auth status --json'], { cwd: project });
    const json = JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
    expect(json.loggedIn).toBe(false);
    const log = await fs.readFile(path.join(sb.logs, 'security.log'), 'utf8').catch(() => '');
    const { services } = keychainNames(dirs.claude, 'tester');
    const asked = [...log.matchAll(/ -s (.+)$/gm)].map((m) => m[1]);
    expect(asked.length).toBeGreaterThan(0);
    for (const s of asked) expect(services).toContain(s); // never the unsuffixed (system) entries
    const entries = (await fs.readdir(dirs.claude)).sort();
    for (const e of entries) expect(['.claude.json', '.claude.json.lock', 'backups']).toContain(e);
  });

  it('codex login status says "Not logged in" and writes only tmp/ in its folder', async () => {
    if (!real.codex) return;
    const r = await sb.spawn('/bin/sh', ['-c', 'codex login status'], { cwd: project });
    expect(r.code).toBe(1);
    expect(r.stdout + r.stderr).toMatch(/Not logged in/);
    const entries = (await fs.readdir(dirs.codex)).sort();
    for (const e of entries) expect(['config.toml', 'tmp', 'log', '.tmp']).toContain(e);
  });

  it('every credential-like variable in the installed tools is reviewed (src/tools.ts, test/helpers/reviewed-env.ts)', async () => {
    for (const id of ['claude', 'codex'] as const) {
      const bin = real[id];
      if (!bin) continue;
      const r = REVIEWED[id];
      const version = await sb.spawn(bin, ['--version'], { env: { DISABLE_AUTOUPDATER: '1' } });
      if (!version.stdout.includes(TOOLS[id].testedVersion)) {
        console.log(`${id}: ${version.stdout.trim()} is not the tested ${r.version}; review its variables`);
      }
      const found = [...(await namesIn(await fs.realpath(bin), r.extract))].filter((n) => r.candidate.test(n));
      const known = new Set([...r.removed, ...r.flagged, ...Object.keys(r.ignored)]);
      expect(
        found.filter((n) => !known.has(n)),
        `${id}: names nobody reviewed`,
      ).toEqual([]);
      for (const n of r.removed) expect(found, `${id}: ${n} is no longer in the binary`).toContain(n);
    }
  });

  it('status and doctor report signed-out profiles and tested versions', async () => {
    const st = await sb.run(['status']);
    expect(st.code, st.stderr).toBe(0);
    if (real.claude) expect(st.stdout).toMatch(/work +claude +signed out/);
    if (real.codex) expect(st.stdout).toMatch(/codex +signed out/);
    const doc = await sb.run(['doctor']);
    expect([0, 1]).toContain(doc.code);
    if (real.claude) expect(doc.stdout).toMatch(/claude \d+\.\d+\.\d+/);
  });
});
