import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  BLOCK_END,
  BLOCK_START,
  findShellInit,
  initShell,
  removeShellInit,
  startupFileFor,
} from '../src/shell-init.ts';
import { POSIX } from './helpers/sandbox.ts';

/**
 * `agentenv init`'s marked block (L42): the file per shell, appended once, replaced in place, every other byte kept,
 * the mode kept, a symlinked file written at its target, an own line left alone, --remove taking out only the block,
 * a read-only file falling back to the line. A temp HOME only.
 */
let base: string;
let home: string;

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentenv-init-')));
  home = path.join(base, 'home');
  await fs.mkdir(home, { recursive: true });
});

afterEach(async () => {
  await fs.chmod(path.join(home, '.zshrc'), 0o644).catch(() => undefined);
  await fs.rm(base, { recursive: true, force: true });
});

describe('the startup file per shell', () => {
  it('zsh (and ZDOTDIR), bash on macOS and Linux, fish (and XDG_CONFIG_HOME)', async () => {
    expect(await startupFileFor('zsh', home)).toBe(path.join(home, '.zshrc'));
    expect(await startupFileFor('zsh', home, { ZDOTDIR: path.join(home, 'z') })).toBe(path.join(home, 'z', '.zshrc'));
    expect(await startupFileFor('bash', home, {}, 'linux')).toBe(path.join(home, '.bashrc'));
    expect(await startupFileFor('bash', home, {}, 'darwin')).toBe(path.join(home, '.bash_profile'));
    // A bash login shell never reads ~/.bashrc, and reads only the first of its own files.
    await fs.writeFile(path.join(home, '.bashrc'), '');
    expect(await startupFileFor('bash', home, {}, 'darwin')).toBe(path.join(home, '.bash_profile'));
    await fs.writeFile(path.join(home, '.profile'), '');
    expect(await startupFileFor('bash', home, {}, 'darwin')).toBe(path.join(home, '.profile'));
    await fs.writeFile(path.join(home, '.bash_login'), '');
    expect(await startupFileFor('bash', home, {}, 'darwin')).toBe(path.join(home, '.bash_login'));
    await fs.writeFile(path.join(home, '.bash_profile'), '');
    expect(await startupFileFor('bash', home, {}, 'darwin')).toBe(path.join(home, '.bash_profile'));
    expect(await startupFileFor('fish', home)).toBe(path.join(home, '.config', 'fish', 'config.fish'));
    expect(await startupFileFor('fish', home, { XDG_CONFIG_HOME: path.join(home, 'x') })).toBe(
      path.join(home, 'x', 'fish', 'config.fish'),
    );
  });
});

describe.skipIf(!POSIX)('initShell', () => {
  const rc = () => path.join(home, '.zshrc');

  it('appends the block once after one blank line, keeps every other byte, and a second run changes nothing', async () => {
    const original = 'export PATH="$HOME/.local/bin:$PATH"\nalias ll="ls -l"\n';
    await fs.writeFile(rc(), original, { mode: 0o640 });
    await fs.chmod(rc(), 0o640);
    const r = await initShell({ home, shell: '/bin/zsh' });
    expect(r).toEqual({ file: rc(), changed: true });
    const text = await fs.readFile(rc(), 'utf8');
    expect(text.startsWith(`${original}\n${BLOCK_START}\n`)).toBe(true);
    expect(text).toContain('[ -f "$HOME/.agentenv/shell/agentenv.zsh" ] && . "$HOME/.agentenv/shell/agentenv.zsh"');
    expect(text.endsWith(`${BLOCK_END}\n`)).toBe(true);
    expect((await fs.stat(rc())).mode & 0o777).toBe(0o640);
    expect(await initShell({ home, shell: 'zsh' })).toEqual({ file: rc(), changed: false, already: 'block' });
    expect(await fs.readFile(rc(), 'utf8')).toBe(text);
    expect(await findShellInit({ home, shell: 'zsh' })).toEqual({ file: rc(), state: 'block' });
    // --remove takes out the block (and the blank line before it) and nothing else.
    expect(await removeShellInit({ home, shell: 'zsh' })).toEqual({ file: rc(), changed: true });
    expect(await fs.readFile(rc(), 'utf8')).toBe(original);
    expect(await removeShellInit({ home, shell: 'zsh' })).toEqual({ file: rc(), changed: false });
  });

  it('replaces an out-of-date block in place, leaving the lines around it', async () => {
    const before = 'one\n';
    const after = 'two\n';
    await fs.writeFile(rc(), `${before}${BLOCK_START}\n. /old/place/agentenv.zsh\n${BLOCK_END}\n${after}`);
    const r = await initShell({ home, shell: 'zsh', root: path.join(home, '.agentenv') });
    expect(r.changed).toBe(true);
    const text = await fs.readFile(rc(), 'utf8');
    expect(text.startsWith(`${before}${BLOCK_START}\n`)).toBe(true);
    expect(text.endsWith(`${BLOCK_END}\n${after}`)).toBe(true);
    expect(text).not.toContain('/old/place');
  });

  it('a root outside your home is spelled in full; another root is spelled with $HOME', async () => {
    await initShell({ home, shell: 'bash', root: path.join(home, 'tools', 'agentenv') });
    const f = await startupFileFor('bash', home);
    expect(await fs.readFile(f, 'utf8')).toContain('"$HOME/tools/agentenv/shell/agentenv.bash"');
    await removeShellInit({ home, shell: 'bash' });
    await initShell({ home, shell: 'bash', root: path.join(base, 'elsewhere') });
    expect(await fs.readFile(f, 'utf8')).toContain(`'${path.join(base, 'elsewhere', 'shell', 'agentenv.bash')}'`);
  });

  it('--remove takes the block out of every bash startup file that has it', async () => {
    const block = `${BLOCK_START}\n. /x/agentenv.bash\n${BLOCK_END}\n`;
    for (const f of ['.bashrc', '.bash_profile']) await fs.writeFile(path.join(home, f), `one\n${block}two\n`);
    expect((await removeShellInit({ home, shell: 'bash' })).changed).toBe(true);
    for (const f of ['.bashrc', '.bash_profile'])
      expect(await fs.readFile(path.join(home, f), 'utf8')).toBe('one\ntwo\n');
  });

  it('fish gets its own syntax, and a missing config.fish is made', async () => {
    const r = await initShell({ home, shell: 'fish' });
    expect(r.changed).toBe(true);
    const text = await fs.readFile(path.join(home, '.config', 'fish', 'config.fish'), 'utf8');
    expect(text).toContain(
      'test -f "$HOME/.agentenv/shell/agentenv.fish"; and source "$HOME/.agentenv/shell/agentenv.fish"',
    );
  });

  it('leaves a file that loads the hook its own way alone', async () => {
    for (const line of [
      'source "$HOME/.agentenv/shell/agentenv.zsh"',
      'eval "$(agentenv init - zsh)"',
      'eval "$(agentenv init -)"',
    ]) {
      await fs.writeFile(rc(), `${line}\n`);
      expect(await initShell({ home, shell: 'zsh' })).toEqual({ file: rc(), changed: false, already: 'own-line' });
      expect(await fs.readFile(rc(), 'utf8')).toBe(`${line}\n`);
      expect((await findShellInit({ home, shell: 'zsh' })).state).toBe('own-line');
    }
    // A comment that mentions it doesn't count.
    await fs.writeFile(rc(), '# source ~/.agentenv/shell/agentenv.zsh\n');
    expect((await initShell({ home, shell: 'zsh' })).changed).toBe(true);
  });

  it('writes a symlinked startup file at its target (the link stays a link)', async () => {
    const target = path.join(base, 'dotfiles', 'zshrc');
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, 'mine\n');
    await fs.symlink(target, rc());
    expect((await initShell({ home, shell: 'zsh' })).changed).toBe(true);
    expect((await fs.lstat(rc())).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(target, 'utf8')).toContain(BLOCK_START);
  });

  it('falls back to the line for a file it can’t write, and for another shell', async () => {
    await fs.writeFile(rc(), 'locked\n');
    await fs.chmod(rc(), 0o444);
    const ro = await initShell({ home, shell: 'zsh' });
    if (process.getuid?.() !== 0) {
      expect(ro.changed).toBe(false);
      expect(ro.fallback).toContain('agentenv.zsh');
      expect(await fs.readFile(rc(), 'utf8')).toBe('locked\n');
    }
    const other = await initShell({ home, shell: '/usr/bin/tcsh' });
    expect(other).toMatchObject({ file: null, changed: false });
    expect(other.fallback).toBe('export PATH="$HOME/.agentenv/shims:$HOME/.agentenv/bin:$PATH"');
    expect(await findShellInit({ home, shell: 'tcsh' })).toEqual({ file: null, state: 'unsupported' });
  });

  it('leaves a startup file that links to a file that isn’t there alone, the link kept (review A2-TS-5)', async () => {
    await fs.symlink(path.join(base, 'dotfiles-not-mounted', 'zshrc'), rc());
    const r = await initShell({ home, shell: 'zsh' });
    expect(r.changed).toBe(false);
    expect(r.fallback).toContain('agentenv.zsh');
    expect((await fs.lstat(rc())).isSymbolicLink()).toBe(true);
    expect(await removeShellInit({ home, shell: 'zsh' })).toEqual({ file: rc(), changed: false });
    expect((await fs.lstat(rc())).isSymbolicLink()).toBe(true);
  });

  it('with ZDOTDIR: the block goes to $ZDOTDIR/.zshrc; --remove also finds one left in ~/.zshrc (review A2-TS-4)', async () => {
    const zdot = path.join(home, '.config', 'zsh');
    const env = { ZDOTDIR: zdot };
    expect(await initShell({ home, shell: 'zsh', env })).toEqual({ file: path.join(zdot, '.zshrc'), changed: true });
    expect(await fs.readFile(path.join(zdot, '.zshrc'), 'utf8')).toContain(BLOCK_START);
    await expect(fs.stat(rc())).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await removeShellInit({ home, shell: 'zsh', env })).changed).toBe(true);
    // A block written to ~/.zshrc before ZDOTDIR was known.
    await fs.writeFile(rc(), 'mine\n');
    await initShell({ home, shell: 'zsh' });
    expect(await removeShellInit({ home, shell: 'zsh', env })).toEqual({ file: rc(), changed: true });
    expect(await fs.readFile(rc(), 'utf8')).toBe('mine\n');
  });
});
