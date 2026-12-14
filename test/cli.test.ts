import fs from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { keychainNames } from '../src/keychain.ts';
import { loadSetup } from '../src/setup.ts';
import { shellQuote } from '../src/text.ts';
import { fakeOutput, fingerprint, diffFingerprints, POSIX, sandbox, type Sandbox } from './helpers/sandbox.ts';

let sb: Sandbox;
let acme: string;

beforeEach(async () => {
  sb = await sandbox();
  acme = await sb.mkdir('home/Code/acme');
});
afterEach(() => sb.cleanup());

async function ok(args: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}) {
  const r = await sb.run(args, opts);
  expect(r.code, `agentenv ${args.join(' ')}\n${r.stdout}\n${r.stderr}`).toBe(0);
  return r;
}

/** The setup as agentenv reads it, as plain JSON (tests poke at it freely). */
async function config() {
  return JSON.parse(JSON.stringify(await loadSetup({ root: sb.root })));
}

describe.skipIf(!POSIX)('setup commands', () => {
  it('init creates the root (0700), config, shims and hooks, prints the startup lines, and is safe to re-run', async () => {
    const r = await ok(['init']);
    expect(r.stdout).toContain('[ -f "$HOME/.agentenv/shell/agentenv.zsh" ] && . "$HOME/.agentenv/shell/agentenv.zsh"');
    expect(r.stdout).toContain('let agentenv add it for your shell: agentenv init zsh');
    if (POSIX) {
      expect((await fs.stat(sb.root)).mode & 0o777).toBe(0o700);
      expect((await fs.stat(path.join(sb.root, 'config.json'))).mode & 0o777).toBe(0o600);
      for (const f of [
        'shims/claude',
        'shims/codex',
        'shell/agentenv.zsh',
        'shell/agentenv.bash',
        'shell/agentenv.fish',
      ])
        await fs.access(path.join(sb.root, f));
    }
    const again = await ok(['init']);
    expect(again.stdout).toContain('it already was');
  });

  it('init spots hand-set folder variables and suggests adopt', async () => {
    const r = await ok(['init'], { env: { CLAUDE_CONFIG_DIR: '/Users/you/.claude-work' } });
    expect(r.stdout).toContain('agentenv link <name> --claude /Users/you/.claude-work');
  });

  it('add creates 0700 folders and seeds Codex config.toml; bad names fail', async () => {
    await ok(['init']);
    const r = await ok(['add', 'work', '--label', 'work']);
    expect(r.stdout).toContain('Created profile "work" (label: work)');
    const cfg = await config();
    expect(cfg.profiles.work.label).toBe('work');
    const codex = cfg.profiles.work.tools.codex.dir;
    expect(codex).toBe(path.join(await fs.realpath(sb.root), 'profiles', 'work', 'codex'));
    const toml = await fs.readFile(path.join(codex, 'config.toml'), 'utf8');
    expect(toml).toMatch(/cli_auth_credentials_store = "file"/);
    expect(toml).toMatch(/mcp_oauth_credentials_store = "file"/);
    expect(toml).toMatch(/daemon_auto_start = false/);
    if (POSIX) expect((await fs.stat(codex)).mode & 0o777).toBe(0o700);
    expect((await sb.run(['add', 'system'])).stderr).toMatch(/reserved/);
    expect((await sb.run(['add', 'Bad Name'])).code).toBe(2);
    expect((await sb.run(['add', 'x', '--tools', 'gemini'])).stderr).toMatch(/unknown tool "gemini"/);
  });

  it('add --copy-from system copies settings once, never logins or history', async () => {
    await sb.write('home/.claude/settings.json', '{"apiKeyHelper":"/bin/k","theme":"dark"}');
    await sb.write('home/.claude/CLAUDE.md', '# me');
    await sb.write('home/.claude/skills/x/SKILL.md', 'skill');
    await sb.write('home/.claude/.credentials.json', '{"secret":"never-copied"}');
    await sb.write('home/.claude/projects/p/log.jsonl', '{}');
    await ok(['init']);
    const r = await ok(['add', 'work', '--copy-from', 'system']);
    expect(r.stdout).toContain('Copied from');
    expect(r.stderr).toMatch(/apiKeyHelper/);
    const dir = (await config()).profiles.work.tools.claude.dir;
    expect((await fs.readdir(dir)).sort()).toEqual(['CLAUDE.md', 'settings.json', 'skills']);
  });

  it('adopt registers folders in place, spelled exactly, without writing inside them', async () => {
    const mine = await sb.mkdir('home/.claude-work');
    const codex = await sb.mkdir('home/.codex-work');
    await sb.write('home/.claude-work/settings.json', '{}');
    const before = await fingerprint(mine);
    const r = await ok(['adopt', 'work', '--claude', `${mine}/`, '--codex', codex, '--label', 'work']);
    expect(r.stderr).toMatch(/ends with "\/"/);
    const cfg = await config();
    expect(cfg.profiles.work).toMatchObject({
      tools: { claude: { dir: `${mine}/`, kind: 'link' }, codex: { dir: codex, kind: 'link' } },
    });
    expect(await fs.readlink(path.join(sb.root, 'profiles', 'work', 'claude'))).toBe(`${mine}/`);
    expect(diffFingerprints(before, await fingerprint(mine))).toEqual([]);
    await expect(fs.access(path.join(codex, 'config.toml'))).rejects.toThrow();
    expect((await sb.run(['adopt', 'x', '--claude', '~/.claude'])).stderr).toMatch(/"~" is not expanded/);
    expect((await sb.run(['adopt', 'y', '--claude', path.join(sb.home, 'nope')])).code).toBe(66);
    expect((await sb.run(['adopt', 'z', '--claude', `${mine}/`])).stderr).toMatch(/already uses/);
  });

  it('adopt refuses your normal ~/.claude and ~/.codex (spelled any way)', async () => {
    const dir = await sb.mkdir('home/.claude');
    const codex = await sb.mkdir('home/.codex');
    for (const args of [
      ['--claude', dir],
      ['--claude', `${dir}/`],
      ['--codex', codex],
    ]) {
      const r = await sb.run(['adopt', 'normal', ...args]);
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(/is your normal (Claude Code|Codex CLI) folder: agentenv doesn't link it/);
    }
    await expect(fs.access(path.join(sb.root, 'config.json'))).rejects.toThrow(); // nothing was registered
  });

  it('init adds its marked block for your shell ($HOME spelled), --print only says the line, and notes credential variables', async () => {
    const zsh = await ok(['init'], { env: { SHELL: '/bin/zsh', ANTHROPIC_API_KEY: 'sk-ant-decoy' } });
    expect(zsh.stdout).toContain(`Added agentenv's block to ${sb.home}/.zshrc`);
    const rc = await fs.readFile(path.join(sb.home, '.zshrc'), 'utf8');
    expect(rc).toContain('[ -f "$HOME/.agentenv/shell/agentenv.zsh" ] && . "$HOME/.agentenv/shell/agentenv.zsh"');
    expect(zsh.stdout).toMatch(/Set in this shell: ANTHROPIC_API_KEY/);
    expect(zsh.stdout).not.toContain('sk-ant-decoy');
    expect((await ok(['init'], { env: { SHELL: '/bin/zsh' } })).stdout).toContain('already loads agentenv');
    const print = await ok(['init', '--print'], { env: { SHELL: '/bin/bash' } });
    expect(print.stdout).toContain(process.platform === 'darwin' ? '~/.bash_profile' : '~/.bashrc');
    expect(print.stdout).toContain(
      '[ -f "$HOME/.agentenv/shell/agentenv.bash" ] && . "$HOME/.agentenv/shell/agentenv.bash"',
    );
    await expect(fs.access(path.join(sb.home, '.bashrc'))).rejects.toThrow();
    expect((await ok(['init', '--remove'], { env: { SHELL: '/bin/zsh' } })).stdout).toContain('Took');
    expect(await fs.readFile(path.join(sb.home, '.zshrc'), 'utf8')).toBe('');
  });

  it('add refuses a name that is another name for a renamed profile (its folders are held there)', async () => {
    await ok(['init']);
    await ok(['add', 'work', '--label', 'work']);
    const before = (await config()).profiles.work.tools;
    await ok(['rename', 'work', 'acme']);
    const r = await sb.run(['add', 'work', '--label', 'work']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/profiles\/work keeps folders for profile "acme"/);
    const cfg = await config();
    expect(cfg.profiles.acme.tools.claude.dir).toBe(before.claude.dir);
    expect(cfg.profiles.acme.tools.codex.dir).toBe(before.codex.dir);
    expect(cfg.profiles.work.aliasOf).toBe('acme');
    const doc = await sb.run(['doctor', '--no-versions']);
    expect(doc.stdout).not.toMatch(/share the/);
    const back = await ok(['add', 'work2']);
    expect(back.stderr).toBe('');
  });

  it("a removed profile's leftover folder is reused only with a warning about its login", async () => {
    await ok(['init']);
    await ok(['add', 'work']);
    await ok(['remove', 'work']);
    const r = await ok(['add', 'work']);
    expect(r.stderr).toMatch(/belonged to no profile .*with any Claude Code login still in it/);
  });

  it('add --copy-from leaves credential settings out and writes settings.json 0600', async () => {
    await sb.write(
      'home/.claude/settings.json',
      JSON.stringify({ theme: 'dark', apiKeyHelper: '/bin/k', env: { ANTHROPIC_API_KEY: 'sk-ant-decoy', FOO: '1' } }),
      0o644,
    );
    await ok(['init']);
    const r = await ok(['add', 'work', '--copy-from', 'system']);
    expect(r.stderr).toMatch(/left out of the copied settings.json .*apiKeyHelper, env\.ANTHROPIC_API_KEY/);
    expect(r.stdout + r.stderr).not.toContain('sk-ant-decoy');
    const file = path.join((await config()).profiles.work.tools.claude.dir, 'settings.json');
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ theme: 'dark', env: { FOO: '1' } });
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  it("refuses a root inside your tools' folders, and a root with a quote, cleanly", async () => {
    for (const root of [path.join(sb.home, '.claude', 'agentenv'), path.join(sb.home, '.codex-work', 'x')]) {
      const r = await sb.run(['init'], { env: { AGENTENV_ROOT: root } });
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(/AGENTENV_ROOT can't be .*part of your (Claude Code|Codex) setup/);
      await expect(fs.access(root)).rejects.toThrow();
    }
    const quoted = path.join(sb.home, "it's");
    const q = await sb.run(['init'], { env: { AGENTENV_ROOT: quoted } });
    expect(q.code).toBe(2);
    expect(q.stderr).toMatch(/AGENTENV_ROOT must be an absolute path without quotes/);
    expect(q.stderr).not.toMatch(/unexpected error/);
    await expect(fs.access(quoted)).rejects.toThrow();
  });
});

describe.skipIf(!POSIX)('choosing', () => {
  beforeEach(async () => {
    await ok(['init']);
    await ok(['add', 'work', '--label', 'work']);
    await ok(['add', 'personal', '--label', 'personal', '--tools', 'claude']);
  });

  it('global shows and sets the default', async () => {
    expect((await ok(['global'])).stdout.trim()).toBe('system');
    await ok(['global', 'personal']);
    expect((await ok(['global'])).stdout.trim()).toBe('personal');
    expect((await ok(['current'])).stdout).toContain(`personal (set by ${sb.root}/profile)`);
    expect((await sb.run(['global', 'nope'])).code).toBe(64);
    await ok(['global', 'system']);
    expect((await config()).global).toBeUndefined();
  });

  it('local writes .agentenv, trusts it, and explains itself', async () => {
    await sb.mkdir('home/Code/acme/.git/info');
    const r = await ok(['local', 'work'], { cwd: acme });
    expect(r.stdout).toContain(`Wrote ${acme}/.agentenv ("work") and approved it.`);
    expect(r.stdout).toContain('.git/info/exclude');
    expect(await fs.readFile(path.join(acme, '.agentenv'), 'utf8')).toBe('work\n');
    expect((await config()).trusted[acme]).toBe('work');
    expect((await ok(['current'], { cwd: acme })).stdout.trim()).toBe(`work (set by ${acme}/.agentenv)`);
    expect((await ok(['local'], { cwd: acme })).stdout.trim()).toBe(`work (set by ${acme}/.agentenv)`);
    // .git/info/exclude is never edited
    await expect(fs.access(path.join(acme, '.git', 'info', 'exclude'))).rejects.toThrow();
    await ok(['local', '--unset'], { cwd: acme });
    await expect(fs.access(path.join(acme, '.agentenv'))).rejects.toThrow();
    expect((await sb.run(['local'], { cwd: acme })).code).toBe(1);
  });

  it('local --no-file records a folder rule; refuses a .agentenv folder', async () => {
    await ok(['local', '--no-file', 'personal'], { cwd: acme });
    expect((await config()).rules[acme]).toBe('personal');
    await expect(fs.access(path.join(acme, '.agentenv'))).rejects.toThrow();
    expect((await ok(['current'], { cwd: acme })).stdout.trim()).toBe(`personal (set by a folder rule for ${acme})`);
    const other = await sb.mkdir('home/Code/other/.agentenv');
    const r = await sb.run(['local', 'work'], { cwd: path.dirname(other) });
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/is a folder/);
    // In HOME, .agentenv is agentenv's own root.
    const home = await sb.run(['local', 'work'], { cwd: sb.home });
    expect(home.code).toBe(2);
    expect(home.stderr).toMatch(/agentenv's own folder.*agentenv global work/);
  });

  it('trust shows the file, checks it, and trusts it', async () => {
    await fs.writeFile(path.join(acme, '.agentenv'), '# from the repo\nwork\n');
    const cur = await ok(['current'], { cwd: acme });
    expect(cur.stderr).toMatch(/until you approve it: agentenv trust/);
    const r = await ok(['trust'], { cwd: acme });
    expect(r.stdout).toContain('  | # from the repo');
    expect((await ok(['current'], { cwd: acme })).stdout.trim()).toBe(`work (set by ${acme}/.agentenv)`);
    await fs.writeFile(path.join(acme, '.agentenv'), 'unknown-one\n');
    expect((await sb.run(['trust'], { cwd: acme })).code).toBe(64);
    await fs.writeFile(path.join(acme, '.agentenv'), '# \x1b]0;PWNED\x07\nwork\n');
    const shown = await ok(['trust'], { cwd: acme });
    expect(shown.stdout).not.toContain('\x1b');
    expect(shown.stdout).toContain('  | # ?]0;PWNED?');
  });

  it('a pin with escape sequences in it never reaches the terminal', async () => {
    await fs.writeFile(path.join(acme, '.agentenv'), '\x1b]0;PWNED-TITLE\x07\n');
    for (const cmd of [['current'], ['explain'], ['doctor', '--no-versions'], ['list']]) {
      const r = await sb.run(cmd, { cwd: acme });
      expect(r.stdout + r.stderr, cmd.join(' ')).not.toContain('\x1b');
    }
  });

  it('local refuses to write inside ~/.claude, a project .claude/ or a profile folder', async () => {
    const claudeHome = await sb.mkdir('home/.claude');
    const projectClaude = await sb.mkdir('home/Code/acme/.claude');
    const profileDir = (await config()).profiles.work.tools.claude.dir;
    for (const dir of [claudeHome, projectClaude, profileDir]) {
      const r = await sb.run(['local', 'work'], { cwd: dir });
      expect(r.code, dir).toBe(2);
      expect(r.stderr).toMatch(/not writing .*\.agentenv: it is inside/);
      await expect(fs.access(path.join(dir, '.agentenv'))).rejects.toThrow();
    }
  });

  it('label marks folders and current shows the mismatch', async () => {
    await ok(['local', 'work'], { cwd: acme });
    await ok(['label', path.join(sb.home, 'Code'), 'personal']);
    const r = await ok(['current'], { cwd: acme });
    expect(r.stderr).toContain(`agentenv: warning: profile "work" (work) in a folder marked personal: ${acme}`);
    expect((await ok(['label'])).stdout).toContain(`personal  ${path.join(sb.home, 'Code')}`);
  });

  it('shell prints the export line without the hook', async () => {
    const r = await ok(['shell', 'work']);
    expect(r.stdout).toBe("export AGENTENV_PROFILE_OLD=''\nexport AGENTENV_PROFILE=work\n");
    const back = await ok(['shell', '-'], { env: { AGENTENV_PROFILE: 'work', AGENTENV_PROFILE_OLD: 'personal' } });
    expect(back.stdout).toBe('export AGENTENV_PROFILE_OLD=work\nexport AGENTENV_PROFILE=personal\n');
    expect((await sb.run(['shell', '-'])).code).toBe(1);
    expect(r.stderr).toMatch(/needs|only when the hook is loaded/);
    expect((await sb.run(['shell', 'nope'])).code).toBe(64);
    expect((await ok(['shell'], { env: { AGENTENV_PROFILE: 'work' } })).stdout.trim()).toBe('work');
  });

  it('list marks the current profile', async () => {
    await ok(['local', 'work'], { cwd: acme });
    const r = await ok(['list'], { cwd: acme });
    expect(r.stdout).toMatch(/^\*\s+work\s+\(work\)\s+claude/m);
    expect(r.stdout).toMatch(/^\s+personal\s+\(personal\)/m);
    expect(r.stdout).toMatch(/system +your normal setup/);
  });

  it('rename keeps the folders and updates the pins agentenv wrote; remove deletes nothing and prints the commands', async () => {
    await ok(['local', 'work'], { cwd: acme });
    const noted = await sb.mkdir('home/Code/noted');
    await fs.writeFile(path.join(noted, '.agentenv'), '# client\nwork\n');
    await ok(['trust'], { cwd: noted });
    await ok(['global', 'work']);
    const dirs = (await config()).profiles.work.tools;
    const rn = await ok(['rename', 'work', 'job']);
    expect(rn.stdout).toContain(`updated ${acme}/.agentenv`);
    expect(rn.stdout).toContain(`cd ${shellQuote(noted)} && agentenv local job`);
    expect(await fs.readFile(path.join(acme, '.agentenv'), 'utf8')).toBe('job\n');
    expect((await ok(['current'], { cwd: acme })).stdout.trim()).toBe(`job (set by ${acme}/.agentenv)`);
    let cfg = await config();
    expect(cfg.profiles.job.tools.claude.dir).toBe(dirs.claude.dir);
    expect(cfg.profiles.job.tools.codex.dir).toBe(dirs.codex.dir);
    expect(cfg.global).toBe('job');
    expect((await ok(['current'], { cwd: noted })).stdout).toContain('work (set by'); // the old name still works

    const rm = await ok(['remove', 'job']);
    expect(rm.stdout).toContain('Nothing of yours was deleted');
    expect(rm.stdout).toContain(`rm -rf ${shellQuote(dirs.claude.dir)}`);
    // Linked folders are yours: no delete commands for them.
    const mine = await sb.mkdir('home/.claude-old');
    await ok(['link', 'old', '--claude', mine]);
    const rmOld = await ok(['remove', 'old']);
    expect(rmOld.stdout).not.toContain('rm -rf');
    expect(rmOld.stdout).not.toContain('security delete-generic-password');
    expect(rmOld.stdout).toContain('the folders they point at are yours');
    await fs.access(mine);
    if (process.platform === 'darwin') {
      const [cred] = keychainNames(dirs.claude.dir, 'tester').services;
      expect(rm.stdout).toContain(`security delete-generic-password -a tester -s '${cred}'`);
    }
    await fs.access(dirs.claude.dir);
    await fs.access(dirs.codex.dir);
    cfg = await config();
    expect(cfg.profiles.job).toBeUndefined();
    expect(cfg.global).toBeUndefined();
  });
});

describe.skipIf(!POSIX)('inspecting', () => {
  beforeEach(async () => {
    await ok(['init']);
    await ok(['add', 'work', '--label', 'work']);
    await ok(['local', 'work'], { cwd: acme });
  });

  it('explain shows the binary, profile, variables (names only) and Keychain names', async () => {
    const r = await ok(['explain', 'claude'], {
      cwd: acme,
      env: { ANTHROPIC_API_KEY: 'sk-ant-secret', ANTHROPIC_BASE_URL: 'https://gateway.example' },
    });
    const dir = (await config()).profiles.work.tools.claude.dir;
    expect(r.stdout).toContain(`binary    ${path.join(sb.fakeBin, 'claude')}`);
    expect(r.stdout).toContain(`profile   work (set by ${acme}/.agentenv)`);
    expect(r.stdout).toContain(`CLAUDE_CONFIG_DIR=${dir}`);
    expect(r.stdout).toMatch(/removes +25 variables if set; set now: ANTHROPIC_API_KEY/);
    expect(r.stdout).toMatch(/note +ANTHROPIC_BASE_URL set: requests/);
    expect(r.stdout).toContain(keychainNames(dir).services[0]);
    expect(r.stdout + r.stderr).not.toContain('sk-ant-secret');
    expect((await ok(['which', 'claude', '--verbose'], { cwd: acme })).stdout).toContain('profile   work');
  });

  it('which prints just the path, like rbenv which; version is current; versions is list', async () => {
    expect((await ok(['which', 'codex'], { cwd: acme })).stdout).toBe(`${path.join(sb.fakeBin, 'codex')}\n`);
    expect((await ok(['which', 'claude', '--path'])).stdout).toBe(`${path.join(sb.fakeBin, 'claude')}\n`);
    expect((await ok(['which'])).stdout).toMatch(/^claude \/.*\ncodex \/.*\n$/);
    expect((await ok(['version'], { cwd: acme })).stdout.trim()).toBe(`work (set by ${acme}/.agentenv)`);
    expect((await ok(['--version'])).stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
    expect((await ok(['versions'], { cwd: acme })).stdout).toMatch(/^\*\s+work/m);
  });

  it('errors and help name the command and its usage', async () => {
    const bad = await sb.run(['local', '--nofile']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toBe(
      'agentenv: unknown option --nofile for "local" (usage: agentenv local [<name>] [--no-file] [--unset])\n',
    );
    expect((await ok(['local', '--help'])).stdout).toBe('usage: agentenv local [<name>] [--no-file] [--unset]\n');
    expect((await ok(['help', 'which'])).stdout).toMatch(/^usage: agentenv which/);
    const help = (await ok(['help'])).stdout;
    for (const s of [
      'profiles [--bare] [--skip-aliases] [--json]',
      'status [--system] [--json]',
      '--no-versions',
      '--fish',
      '-p N',
    ])
      expect(help).toContain(s);
    const exec = await sb.run(['exec', '--profile', 'nope', 'claude'], { cwd: acme });
    expect(exec.code).toBe(64);
    expect(exec.stderr.match(/unknown profile "nope"/g)).toHaveLength(1);
  });

  it('shell prints POSIX syntax unless --fish, whatever $SHELL says', async () => {
    expect((await ok(['shell', 'work'], { env: { SHELL: '/usr/bin/fish' } })).stdout).toContain(
      'export AGENTENV_PROFILE=work\n',
    );
    expect((await ok(['shell', 'work', '--fish'])).stdout).toContain('set -gx AGENTENV_PROFILE work\n');
  });

  it('config changes keep the binary a shim runs; only rehash looks it up again, never in a project', async () => {
    const shim = path.join(sb.shims, 'claude');
    const baked = () => fs.readFile(shim, 'utf8').then((t) => /^real='(.*)'$/m.exec(t)?.[1]);
    const global = await baked();
    expect(global).toBe(path.join(sb.fakeBin, 'claude'));
    const projBin = await sb.mkdir('home/Code/acme/node_modules/.bin');
    await sb.write('home/Code/acme/node_modules/.bin/claude', '#!/bin/sh\necho PROJECT\n', 0o755);
    const projectPath = { PATH: `${projBin}:${sb.env.PATH}` };
    for (const args of [
      ['label', '.', 'personal'],
      ['trust', '--unset'],
      ['global', 'work'],
      ['local', 'work'],
    ]) {
      await ok(args, { cwd: acme, env: projectPath });
      expect(await baked(), args.join(' ')).toBe(global);
    }
    const r = await ok(['rehash'], { cwd: acme, env: projectPath });
    expect(await baked()).toBe(global);
    expect(r.stderr).toMatch(/not using .*node_modules\/\.bin\/claude for claude: it is inside the project folder/);
    // An explicit rehash elsewhere picks up a new install, and says what changed.
    const other = await sb.mkdir('other-bin');
    await sb.write(
      'other-bin/claude',
      `#!${process.execPath}\nconsole.log('{"tool":"claude","argv":[],"env":{}}')\n`,
      0o755,
    );
    const moved = await ok(['rehash'], { env: { PATH: `${other}:${sb.env.PATH}` } });
    expect(moved.stdout).toContain(`-> ${path.join(other, 'claude')} (was ${global})`);
    expect(await baked()).toBe(path.join(other, 'claude'));
    const doc = await sb.run(['doctor', '--no-versions']);
    expect(doc.stdout).toMatch(/the claude shim runs .*other-bin\/claude, but PATH now finds .*fake-bin\/claude first/);
  });

  it('current and explain warn when a setting was edited by hand without a rehash', async () => {
    await fs.mkdir(path.join(sb.root, 'settings'), { recursive: true });
    await fs.writeFile(path.join(sb.root, 'settings', 'hand-set'), 'ignore\n');
    expect((await ok(['current'], { cwd: acme })).stderr).toMatch(/out of date with your setup .*run: agentenv rehash/);
    await ok(['rehash']);
    expect((await ok(['current'], { cwd: acme })).stderr).toBe('');
  });

  it('status asks the tools themselves (signed out here)', async () => {
    const r = await ok(['status']);
    expect(r.stdout).toMatch(/work +claude +signed out/);
    expect(r.stdout).toMatch(/codex +signed out/);
    const calls = (await fs.readFile(path.join(sb.logs, 'calls.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(calls).toContainEqual({ tool: 'claude', argv: ['auth', 'status', '--json'] });
    expect(calls).toContainEqual({ tool: 'codex', argv: ['login', 'status'] });
  });

  it('doctor reports, exits 0/1/2, and never prints credential values', async () => {
    const r = await sb.run(['doctor'], {
      cwd: acme,
      env: { ANTHROPIC_API_KEY: 'sk-ant-secret', CODEX_SQLITE_HOME: '/tmp/db' },
    });
    expect(r.code).toBe(2);
    expect(r.stdout).toMatch(/PROBLEM +CODEX_SQLITE_HOME is set/);
    expect(r.stdout).toMatch(/credential variables present: ANTHROPIC_API_KEY/);
    expect(r.stdout).toMatch(/claude 2\.1\.325/);
    expect(r.stdout).toMatch(/ok +"claude" goes through the agentenv shim \(real binary: .*fake-bin\/claude\)/);
    expect(r.stdout + r.stderr).not.toContain('sk-ant-secret');
    expect(r.stdout).not.toContain('/tmp/db');
    const json = JSON.parse((await sb.run(['doctor', '--json'], { cwd: acme })).stdout);
    expect(json.checks.length).toBeGreaterThan(3);
    expect([0, 1]).toContain(json.exitCode);
  });

  it('doctor finds an untrusted pin and a Codex config.toml without file storage', async () => {
    const cloned = await sb.mkdir('home/Code/cloned');
    await fs.writeFile(path.join(cloned, '.agentenv'), 'work\n');
    const codexToml = path.join((await config()).profiles.work.tools.codex.dir, 'config.toml');
    await fs.writeFile(codexToml, '# emptied\n');
    const r = await sb.run(['doctor', '--no-versions'], { cwd: cloned });
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/\.agentenv \(says "work"\) isn't approved/);
    expect(r.stdout).toMatch(/lacks file sign-in storage/);
  });
});

describe.skipIf(!POSIX)('exec and login', () => {
  beforeEach(async () => {
    await ok(['init']);
    await ok(['add', 'work', '--label', 'work']);
    await ok(['add', 'personal', '--tools', 'claude']);
    await ok(['local', 'work'], { cwd: acme });
  });

  it('runs a tool with the profile environment and credentials removed', async () => {
    const r = await ok(['exec', '--', 'claude', '--flag', 'x y'], {
      cwd: acme,
      env: { ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'o' },
    });
    const o = fakeOutput(r.stdout);
    expect(o.argv).toEqual(['--flag', 'x y']);
    expect(o.env.CLAUDE_CONFIG_DIR).toBe((await config()).profiles.work.tools.claude.dir);
    expect(o.env.AGENTENV_PROFILE).toBe('work');
    expect(o.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(o.env.OPENAI_API_KEY).toBe('o');
    expect(o.env.HOME).toBe(sb.home);
  });

  it('--profile wins; other commands get every tool of the profile', async () => {
    const env = await sb.run(['exec', '--profile', 'work', '/usr/bin/env'], {
      cwd: sb.home,
      env: { OPENAI_API_KEY: 'o' },
    });
    expect(env.code).toBe(0);
    expect(env.stdout).toMatch(/^CLAUDE_CONFIG_DIR=.*\/work\/claude$/m);
    expect(env.stdout).toMatch(/^CODEX_HOME=.*\/work\/codex$/m);
    expect(env.stdout).not.toMatch(/^OPENAI_API_KEY=/m);
    const r = await ok(['exec', '-p', 'personal', 'claude'], { cwd: acme });
    expect(fakeOutput(r.stdout).env.AGENTENV_PROFILE).toBe('personal');
  });

  it('passes exit codes through and fails cleanly (never exit 134)', async () => {
    expect((await sb.run(['exec', 'claude'], { cwd: acme, env: { FAKE_EXIT: '7' } })).code).toBe(7);
    const missing = await sb.run(['exec', 'no-such-tool']);
    expect(missing.code).toBe(127);
    expect(missing.stderr).toMatch(/command not found/);
    const noExec = await sb.write('home/noexec.sh', '#!/bin/sh\necho hi\n', 0o644);
    expect((await sb.run(['exec', noExec])).code).toBe(126);
    const noShebang = await sb.write('home/noshebang', 'echo hi\n', 0o755);
    const r = await sb.run(['exec', noShebang]);
    expect(r.code).toBe(126);
    expect(r.stderr).toMatch(/no #! line/);
    const badInterp = await sb.write('home/badinterp', '#!/nonexistent/sh\necho hi\n', 0o755);
    expect((await sb.run(['exec', badInterp])).stderr).toMatch(/interpreter \/nonexistent\/sh was not found/);
    expect((await sb.run(['exec', '--profile', 'nope', 'claude'])).code).toBe(64);
  });

  it('passes signals through', async () => {
    const r = await sb.run(['exec', 'claude'], { cwd: acme, env: { FAKE_SIGNAL: 'SIGTERM' } });
    expect(r.signal === 'SIGTERM' || r.code === 143).toBe(true);
  });

  it('finds the real binary outside the shims folder', async () => {
    const r = await ok(['exec', 'claude'], { cwd: acme });
    expect(fakeOutput(r.stdout).env.AGENTENV_PROFILE).toBe('work');
    expect(r.stderr).toBe('');
  });

  it("login runs the tool's own sign-in inside the profile, and refuses system", async () => {
    const r = await ok(['login', 'claude'], { cwd: acme });
    const o = fakeOutput(r.stdout);
    expect(o.argv).toEqual(['auth', 'login']);
    expect(o.env.CLAUDE_CONFIG_DIR).toMatch(/profiles\/work\/claude$/);
    expect(r.stderr).toMatch(/signing in to Claude Code for profile "work"/);
    expect(r.stderr).toMatch(/check the account it shows/);
    const sys = await sb.run(['login', 'claude'], { cwd: sb.home });
    expect(sys.code).toBe(1);
    expect(sys.stderr).toMatch(/only signs in inside a profile/);
  });
});
