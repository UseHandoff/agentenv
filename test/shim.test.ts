import fs from 'node:fs/promises';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadSetup } from '../src/setup.ts';

import { fakeOutput, POSIX, sandbox, writeFakeTool, type Sandbox } from './helpers/sandbox.ts';

let sb: Sandbox;
let acme: string;
let deep: string;
let client: string;
let plain: string;
let workClaude: string;
let personalClaude: string;

async function cli(args: string[], cwd?: string) {
  const r = await sb.run(args, cwd ? { cwd } : {});
  if (r.code !== 0) throw new Error(`agentenv ${args.join(' ')} failed (${r.code}): ${r.stderr}`);
  return r;
}

beforeAll(async () => {
  if (!POSIX) return;
  sb = await sandbox();
  acme = await sb.mkdir('home/Code/acme');
  deep = await sb.mkdir('home/Code/acme/src/deep');
  client = await sb.mkdir('home/Code/client');
  plain = await sb.mkdir('home/Code/plain');
  await cli(['init']);
  await cli(['add', 'work', '--label', 'work']);
  await cli(['add', 'personal', '--label', 'personal', '--tools', 'claude']);
  await cli(['global', 'personal']);
  await cli(['local', 'work'], acme);
  await cli(['local', '--no-file', 'work'], client);
  const cfg = JSON.parse(JSON.stringify(await loadSetup({ root: sb.root })));
  workClaude = cfg.profiles.work.tools.claude.dir;
  personalClaude = cfg.profiles.personal.tools.claude.dir;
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

describe.skipIf(!POSIX)('generated shims', () => {
  it('are POSIX sh with builtins only: sh -n passes, no command substitution', async () => {
    for (const tool of ['claude', 'codex']) {
      const file = path.join(sb.shims, tool);
      const text = await fs.readFile(file, 'utf8');
      expect(text.startsWith('#!/bin/sh\n')).toBe(true);
      expect(text).not.toMatch(/\$\((?!\()/); // arithmetic $(( )) is a builtin; command substitution is not
      expect(text).not.toContain('`');
      expect((await fs.stat(file)).mode & 0o111).not.toBe(0);
      const r = await sb.spawn('/bin/sh', ['-n', file]);
      expect(r.code, r.stderr).toBe(0);
    }
  });

  it('report their speed (not gated)', async () => {
    // The shim with `true` as the real binary, against running `true` directly.
    const text = (await fs.readFile(path.join(sb.shims, 'claude'), 'utf8')).replace(
      /^real='.*'$/m,
      "real='/usr/bin/true'",
    );
    const timing = await sb.write('timing-shim', text, 0o755);
    const N = 50;
    // Loop inside one shell, so Node's own spawn cost isn't counted.
    const time = async (file: string) => {
      const t0 = performance.now();
      const r = await sb.spawn('/bin/sh', ['-c', `i=0; while [ $i -lt ${N} ]; do '${file}'; i=$((i+1)); done`], {
        cwd: deep,
      });
      expect(r.code, r.stderr).toBe(0);
      return (performance.now() - t0) / N;
    };
    await time(timing); // warm up
    const direct = await time('/usr/bin/true');
    const shim = await time(timing);
    console.log(
      `shim: ${shim.toFixed(2)} ms per run, direct: ${direct.toFixed(2)} ms (overhead ${(shim - direct).toFixed(2)} ms)`,
    );
    expect(shim).toBeGreaterThan(0);
  });
});

for (const shell of SHELLS) {
  describe(`shims under ${shell}`, () => {
    const run = async (tool: string, cwd: string, env: Record<string, string | undefined> = {}, args: string[] = []) =>
      sb.spawn(shell, [path.join(sb.shims, tool), ...args], { cwd, env });
    const ok = async (tool: string, cwd: string, env: Record<string, string | undefined> = {}) => {
      const r = await run(tool, cwd, env, ['--hello', 'a b']);
      expect(r.code, r.stderr).toBe(0);
      return { ...fakeOutput(r.stdout), stderr: r.stderr };
    };

    it('use the pinned profile, walking up from $PWD', async () => {
      const o = await ok('claude', deep, { ANTHROPIC_API_KEY: 'sk-secret', CLAUDE_CODE_OAUTH_TOKEN: '' });
      expect(o.argv).toEqual(['--hello', 'a b']);
      expect(o.env.CLAUDE_CONFIG_DIR).toBe(workClaude);
      expect(o.env.AGENTENV_PROFILE).toBe('work');
      expect(o.env).not.toHaveProperty('ANTHROPIC_API_KEY');
      expect(o.env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
      expect(o.env.HOME).toBe(sb.home);
      expect(o.env.USER).toBe('tester');
      expect(o.stderr).toBe('');
    });

    it('use folder rules, then the global default', async () => {
      expect((await ok('claude', client)).env.CLAUDE_CONFIG_DIR).toBe(workClaude);
      const o = await ok('claude', plain);
      expect(o.env.CLAUDE_CONFIG_DIR).toBe(personalClaude);
      expect(o.env.AGENTENV_PROFILE).toBe('personal');
    });

    it('codex gets CODEX_HOME and loses its credential and state variables', async () => {
      const o = await ok('codex', acme, {
        OPENAI_API_KEY: 'sk-x',
        CODEX_SQLITE_HOME: '/tmp/x',
        ANTHROPIC_API_KEY: 'a',
      });
      expect(o.env.CODEX_HOME).toMatch(/profiles\/work\/codex$/);
      expect(o.env).not.toHaveProperty('OPENAI_API_KEY');
      expect(o.env).not.toHaveProperty('CODEX_SQLITE_HOME');
      expect(o.env.ANTHROPIC_API_KEY).toBe('a');
    });

    it('nested runs keep the profile (AGENTENV_PROFILE wins over pins)', async () => {
      const o = await ok('claude', deep, { AGENTENV_PROFILE: 'personal' });
      expect(o.env.CLAUDE_CONFIG_DIR).toBe(personalClaude);
    });

    it('system unsets only what agentenv exported', async () => {
      const o = await ok('claude', deep, {
        AGENTENV_PROFILE: 'system',
        CLAUDE_CONFIG_DIR: workClaude,
        AGENTENV_ACTIVE: 'work',
        ANTHROPIC_API_KEY: 'sk-kept',
      });
      expect(o.env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
      expect(o.env.ANTHROPIC_API_KEY).toBe('sk-kept');
      expect(o.env.AGENTENV_PROFILE).toBe('system');
    });

    it('a folder variable set by hand wins over an inherited AGENTENV_PROFILE=system', async () => {
      const claude = await ok('claude', deep, {
        AGENTENV_PROFILE: 'system',
        CLAUDE_CONFIG_DIR: '/Users/you/.claude-work',
      });
      expect(claude.env.CLAUDE_CONFIG_DIR).toBe('/Users/you/.claude-work');
      const codex = await ok('codex', deep, { AGENTENV_PROFILE: 'system', CODEX_HOME: '/Users/you/.codex-work' });
      expect(codex.env.CODEX_HOME).toBe('/Users/you/.codex-work');
    });

    it("values under the profiles folder count as agentenv's, even for a renamed or removed profile", async () => {
      const o = await ok('claude', plain, {
        CLAUDE_CONFIG_DIR: path.join(path.dirname(path.dirname(workClaude)), 'gone', 'claude'),
        AGENTENV_ACTIVE: 'gone',
        ANTHROPIC_API_KEY: 'k',
      });
      expect(o.env.CLAUDE_CONFIG_DIR).toBe(personalClaude);
      expect(o.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    });

    it('leave a hand-set CLAUDE_CONFIG_DIR alone, but replace one the hook exported', async () => {
      const hand = await ok('claude', deep, { CLAUDE_CONFIG_DIR: '/Users/you/.claude-old', ANTHROPIC_API_KEY: 'k' });
      expect(hand.env.CLAUDE_CONFIG_DIR).toBe('/Users/you/.claude-old');
      expect(hand.env.ANTHROPIC_API_KEY).toBe('k');
      expect(hand.env).not.toHaveProperty('AGENTENV_PROFILE');
      const hooked = await ok('claude', deep, { CLAUDE_CONFIG_DIR: personalClaude, AGENTENV_ACTIVE: 'personal' });
      expect(hooked.env.CLAUDE_CONFIG_DIR).toBe(workClaude);
    });

    it('drop an empty CLAUDE_CONFIG_DIR instead of passing it on', async () => {
      const o = await ok('claude', plain, { AGENTENV_PROFILE: 'system', CLAUDE_CONFIG_DIR: '' });
      expect(o.env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
    });

    it('fail loudly on an unknown profile (64, with where it was set); a profile without the tool lets it go on', async () => {
      const unknown = await run('claude', deep, { AGENTENV_PROFILE: 'nope' });
      expect(unknown.code).toBe(64);
      expect(unknown.stderr).toMatch(/unknown profile "nope" \(set by AGENTENV_PROFILE/);
      // The global profile "personal" has no codex folder: codex goes on to the next source (system), and
      // AGENTENV_PROFILE keeps the first choice, so a nested claude stays on "personal".
      const noTool = await run('codex', plain);
      expect(noTool.code).toBe(0);
      const out = fakeOutput(noTool.stdout);
      expect(out.env).not.toHaveProperty('CODEX_HOME');
      expect(out.env.AGENTENV_PROFILE).toBe('personal');
    });
  });
}

describe.skipIf(!POSIX)('shim edge cases (/bin/sh)', () => {
  const run = (tool: string, cwd: string, env: Record<string, string | undefined> = {}) =>
    sb.spawn('/bin/sh', [path.join(sb.shims, tool)], { cwd, env });

  it('ignore an untrusted .agentenv with a warning, and a .agentenv folder silently', async () => {
    const repo = await sb.mkdir('home/Code/cloned');
    await fs.writeFile(path.join(repo, '.agentenv'), 'work\n');
    const r = await run('claude', repo);
    expect(fakeOutput(r.stdout).env.AGENTENV_PROFILE).toBe('personal');
    expect(r.stderr).toBe(`agentenv: ignoring ${repo}/.agentenv until you approve it: agentenv trust ${repo}\n`);

    const other = await sb.mkdir('home/Code/other-tool/.agentenv/marketplace');
    const r2 = await run('claude', path.dirname(other));
    expect(fakeOutput(r2.stdout).env.AGENTENV_PROFILE).toBe('personal');
    expect(r2.stderr).toBe('');
  });

  it('warn about a pin that is not a profile name and never act on it', async () => {
    const d = await sb.mkdir('home/Code/weird');
    const marker = path.join(sb.base, 'pwned');
    await fs.writeFile(path.join(d, '.agentenv'), `$(touch ${marker})|work\n`);
    const r = await run('claude', d);
    expect(r.stderr).toMatch(/not a profile name/);
    expect(fakeOutput(r.stdout).env.AGENTENV_PROFILE).toBe('personal');
    await expect(fs.stat(marker)).rejects.toThrow();
  });

  it('read pins with comments, CRLF and no final newline', async () => {
    const d = await sb.mkdir('home/Code/crlf');
    await fs.writeFile(path.join(d, '.agentenv'), '# client work\r\n  work  \r\n');
    let r = await sb.run(['trust'], { cwd: d });
    expect(r.code, r.stderr).toBe(0);
    expect(fakeOutput((await run('claude', d)).stdout).env.AGENTENV_PROFILE).toBe('work');
    await fs.writeFile(path.join(d, '.agentenv'), 'work');
    r = await run('claude', d);
    expect(fakeOutput(r.stdout).env.AGENTENV_PROFILE).toBe('work');
  });

  it('warn on a label mismatch, and block in block mode unless allowed', async () => {
    const side = await sb.mkdir('home/Code/side');
    await cli(['local', 'work'], side);
    await cli(['label', side, 'personal']);
    let r = await run('claude', side);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe(`agentenv: warning: profile "work" (work) in a folder marked personal: ${side}\n`);

    const setting = path.join(sb.root, 'settings', 'label-mismatch');
    await fs.mkdir(path.dirname(setting), { recursive: true });
    await fs.writeFile(setting, 'block\n');
    await cli(['rehash']);
    r = await run('claude', side);
    expect(r.code).toBe(77);
    expect(r.stdout).toBe('');
    r = await run('claude', side, { AGENTENV_ALLOW_MISMATCH: '1' });
    expect(r.code).toBe(0);
    await fs.rm(setting);
    await cli(['label', side, '--unset']);
  });

  it('exit 66 when the profile folder is missing', async () => {
    const moved = `${workClaude}.moved`;
    await fs.rename(workClaude, moved);
    try {
      const r = await run('claude', acme);
      expect(r.code).toBe(66);
      expect(r.stderr).toMatch(/profile folder missing: .* \(run: agentenv doctor\)/);
    } finally {
      await fs.rename(moved, workClaude);
    }
  });

  it('search PATH (skipping the shims) when the baked binary is gone, and exit 127 when nothing is found', async () => {
    const text = (await fs.readFile(path.join(sb.shims, 'claude'), 'utf8')).replace(
      /^real='.*'$/m,
      "real='/nonexistent/claude'",
    );
    const shim = await sb.write('home/.agentenv/shims/claude-test', text, 0o755);
    let r = await sb.spawn('/bin/sh', [shim], { cwd: acme });
    expect(r.code, r.stderr).toBe(0);
    expect(fakeOutput(r.stdout).env.CLAUDE_CONFIG_DIR).toBe(workClaude);
    r = await sb.spawn('/bin/sh', [shim], { cwd: acme, env: { PATH: `${sb.shims}:/usr/bin:/bin` } });
    expect(r.code).toBe(127);
    expect(r.stderr).toMatch(/claude is not installed \(not found on PATH outside the agentenv shims/);
    await fs.rm(shim);
  });

  it('never loops into itself when the shims folder is on PATH under another spelling', async () => {
    const text = (await fs.readFile(path.join(sb.shims, 'claude'), 'utf8')).replace(
      /^real='.*'$/m,
      "real='/nonexistent/claude'",
    );
    const alt = await sb.mkdir('alt-shims');
    await sb.write('alt-shims/claude', text, 0o755);
    const link = path.join(sb.base, 'root-link');
    await fs.symlink(sb.root, link);
    for (const spelling of [`${link}/shims`, `${sb.shims}/.`, sb.shims.replace(/^\//, '//')]) {
      const t0 = Date.now();
      const r = await sb.spawn('/bin/sh', [path.join(alt, 'claude')], {
        cwd: acme,
        env: { PATH: `${alt}:${spelling}:/usr/bin:/bin` },
      });
      expect(r.code, spelling).toBe(127);
      expect(Date.now() - t0).toBeLessThan(3000);
    }
  });

  it('when searching PATH, skip binaries inside pinned project folders', async () => {
    const text = (await fs.readFile(path.join(sb.shims, 'claude'), 'utf8')).replace(
      /^real='.*'$/m,
      "real='/nonexistent/claude'",
    );
    const shim = await sb.write('home/.agentenv/shims/claude-test', text, 0o755);
    const projBin = await sb.mkdir('home/Code/acme/node_modules/.bin');
    await sb.write('home/Code/acme/node_modules/.bin/claude', '#!/bin/sh\necho PROJECT-LOCAL\n', 0o755);
    const r = await sb.spawn('/bin/sh', [shim], {
      cwd: plain,
      env: { PATH: `${projBin}:${sb.fakeBin}:/usr/bin:/bin` },
    });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('PROJECT-LOCAL');
    expect(fakeOutput(r.stdout).env.CLAUDE_CONFIG_DIR).toBe(personalClaude);
    await fs.rm(shim);
    await fs.rm(path.join(sb.home, 'Code/acme/node_modules'), { recursive: true });
  });

  it('use the pin through a symlinked folder, with no "untrusted" warning', async () => {
    const link = path.join(sb.home, 'acme-link');
    await fs.symlink(acme, link);
    const r = await run('claude', path.join(link, 'src'));
    expect(fakeOutput(r.stdout).env.CLAUDE_CONFIG_DIR).toBe(workClaude);
    expect(r.stderr).toBe('');
  });

  it('match folders regardless of letter case on a case-insensitive volume', async () => {
    const swapped = acme.replace(/acme$/, 'ACME');
    if (!(await fs.stat(swapped).catch(() => undefined))) return; // case-sensitive volume (Linux)
    const r = await run('claude', swapped);
    expect(fakeOutput(r.stdout).env.CLAUDE_CONFIG_DIR).toBe(workClaude);
    expect(r.stderr).toBe('');
    const rule = await run('claude', client.replace(/client$/, 'Client'));
    expect(fakeOutput(rule.stdout).env.CLAUDE_CONFIG_DIR).toBe(workClaude);
  });

  it('read only the first 10 lines of a pin, and never echo control characters', async () => {
    const d = await sb.mkdir('home/Code/long');
    await fs.writeFile(path.join(d, '.agentenv'), `${'#\n'.repeat(10)}work\n`);
    expect((await sb.run(['trust'], { cwd: d })).stderr).toMatch(/no profile name in its first 10 lines/);
    const esc = await sb.mkdir('home/Code/esc\x1b]0;PWNED\x07');
    await fs.writeFile(path.join(esc, '.agentenv'), 'work\n');
    const r = await run('claude', esc);
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain('\x1b');
    expect(r.stderr).toMatch(/control characters/);
  });
});

describe.skipIf(!POSIX)('shims for tools that are not installed yet', () => {
  let s2: Sandbox;
  beforeAll(async () => {
    s2 = await sandbox({ tools: ['claude'] });
    expect((await s2.run(['init'])).code).toBe(0);
    expect((await s2.run(['add', 'work'])).code).toBe(0);
  });
  afterAll(() => s2?.cleanup());

  it('exist for every known tool, stop with exit 127 until it is installed, then find it', async () => {
    const proj = await s2.mkdir('home/Code/acme');
    expect((await s2.run(['local', 'work'], { cwd: proj })).code).toBe(0);
    const before = await s2.spawn('/bin/sh', ['-c', 'codex --version'], { cwd: proj });
    expect(before.code).toBe(127);
    expect(before.stderr).toMatch(/codex is not installed/);
    await writeFakeTool(s2.fakeBin, 'codex'); // installed later, no rehash
    const after = await s2.spawn('/bin/sh', ['-c', 'codex hi'], { cwd: proj, env: { OPENAI_API_KEY: 'k' } });
    expect(after.code, after.stderr).toBe(0);
    const o = fakeOutput(after.stdout);
    expect(o.env.CODEX_HOME).toMatch(/profiles\/work\/codex$/);
    expect(o.env).not.toHaveProperty('OPENAI_API_KEY');
  });
});
