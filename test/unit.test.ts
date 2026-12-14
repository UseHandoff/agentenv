import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { emptyConfig, parseConfig, type Config } from '../src/legacy.ts';
import { setupFromConfig, type Setup } from '../src/setup-model.ts';
import { compareVersions } from '../src/version.ts';
import { planEnv } from '../src/env.ts';
import { casePattern, walkKey, wrapWords } from '../src/gen/quote.ts';
import { keychainAccount, keychainNames } from '../src/keychain.ts';
import { assertProfileName, checkAdoptedPath, isShellSafePath, isValidName } from '../src/paths.ts';
import { parsePin } from '../src/pin.ts';
import { cleanClaudeSettings, settingsCredentialFindings } from '../src/profiles.ts';
import { parseClaudeAuthJson, parseCodexLoginText } from '../src/status.ts';
import { ACCOUNT_SELECTOR_ENV, CREDENTIAL_ENV, FLAGGED_ENV, TOOLS } from '../src/tools.ts';
import { VERSION } from '../src/version.ts';
import { REVIEWED } from './helpers/reviewed-env.ts';
import { POSIX, REPO } from './helpers/sandbox.ts';

const ROOT = '/r/.agentenv';

function config(): Config {
  const c = emptyConfig();
  c.profiles.work = {
    label: 'work',
    tools: { claude: { dir: `${ROOT}/profiles/work/claude` }, codex: { dir: `${ROOT}/profiles/work/codex` } },
  };
  c.profiles.keys = {
    tools: { claude: { dir: '/u/.claude-keys', auth: 'api-key' }, codex: { dir: '/u/.codex-keys' } },
    keepEnv: ['OPENAI_API_KEY'],
  };
  c.profiles.iso = { tools: { claude: { dir: `${ROOT}/profiles/iso/claude`, isolateConsoleProfiles: true } } };
  return c;
}

/** The same profiles as a Setup (what the folder layout reads), for planEnv. */
function setup(c: Config = config()): Setup {
  return setupFromConfig(c, ROOT, ROOT);
}

describe('names', () => {
  it('accepts lowercase names and rejects the rest', () => {
    for (const n of ['work', 'personal', 'a', '0', 'acme-2', 'my.work_x', 'a'.repeat(64)])
      expect(isValidName(n)).toBe(true);
    for (const n of ['', 'Work', '-x', '.x', '_x', 'a b', 'a/b', "a'b", 'a|b', 'a'.repeat(65), 'é']) {
      expect(isValidName(n)).toBe(false);
    }
  });
  it('reserves "system"', () => {
    expect(() => assertProfileName('system')).toThrow(/reserved/);
    expect(() => assertProfileName('Bad')).toThrow(/invalid profile name/);
  });
});

describe.skipIf(!POSIX)('adopted paths are kept exactly, problems are errors', () => {
  it.each([
    ['', /empty/],
    ['relative/dir', /absolute/],
    ['~/.claude-work', /"~"/],
    ['/a/../b', /\.\./],
    ["/a/it's", /quote/],
    ['/a/b\nc', /line break/],
  ])('rejects %j', (p, re) => {
    expect(checkAdoptedPath(p).errors.join('; ')).toMatch(re);
  });
  it('warns about a trailing slash, "./", "//" and non-NFC text', () => {
    expect(checkAdoptedPath('/Users/you/.claude-work/').warnings.join()).toMatch(/ends with/);
    expect(checkAdoptedPath('/a/./b').warnings.join()).toMatch(/\/\.\//);
    expect(checkAdoptedPath('/a//b').warnings.join()).toMatch(/\/\//);
    expect(checkAdoptedPath('/a/café').warnings.join()).toMatch(/NFC/);
    expect(checkAdoptedPath('/Users/you/.claude-work')).toEqual({ errors: [], warnings: [] });
  });
  it('only lets shell-safe absolute paths into generated code', () => {
    expect(isShellSafePath('/a b/c')).toBe(true);
    expect(isShellSafePath("/a'b")).toBe(false);
    expect(isShellSafePath('rel')).toBe(false);
    expect(walkKey('/')).toBe('');
    expect(walkKey('/a/b')).toBe('/a/b');
  });
});

describe('pin parsing (same rules as the shims)', () => {
  it.each([
    ['work\n', 'work'],
    ['work', 'work'],
    ['# my account\n\nwork\n', 'work'],
    ['  work  \r\n', 'work'],
    ['\twork\nother\n', 'work'],
    ['system\n', 'system'],
  ])('%j -> %s', (text, name) => {
    expect(parsePin(text)).toEqual({ name });
  });
  it('never echoes control characters from the file', () => {
    const r = parsePin('\x1b]0;PWNED\x07\u009b2J\n');
    expect('error' in r && r.error).toBe('"?]0;PWNED??2J" is not a profile name');
  });
  it.each([
    ['', 'no profile name'],
    ['# only\n', 'no profile name'],
    ['work extra\n', 'not a profile name'],
    ['/etc/passwd', 'not a profile name'],
    ['Work', 'not a profile name'],
  ])('rejects %j', (text, msg) => {
    const r = parsePin(text);
    expect('error' in r && r.error).toMatch(msg);
  });
});

describe('keychainNames', () => {
  // Vectors from: printf %s <path> | shasum -a 256 | cut -c1-8
  it.each([
    ['/Users/you/.claude-work', 'f7aef36f'],
    ['/Users/you/.claude-work/', 'b7a6f164'],
    ['/Users/you/.agentenv/profiles/work/claude', '0510366b'],
  ])('%s -> %s', (dir, h) => {
    expect(keychainNames(dir, 'you')).toEqual({
      services: [`Claude Code-credentials-${h}`, `Claude Code-${h}`],
      account: 'you',
    });
  });
  it('unset or empty gives the unsuffixed (system) names', () => {
    expect(keychainNames(undefined, 'you').services).toEqual(['Claude Code-credentials', 'Claude Code']);
    expect(keychainNames('', 'you').services).toEqual(['Claude Code-credentials', 'Claude Code']);
  });
  it('hashes the NFC form', () => {
    expect(keychainNames('/a/café', 'u')).toEqual(keychainNames('/a/café', 'u'));
  });
  it('uses claude-code-user for unusual user names', () => {
    expect(keychainAccount('jane.doe-1')).toBe('jane.doe-1');
    expect(keychainAccount('jane doe')).toBe('claude-code-user');
  });
});

describe('an old config.json (read-only)', () => {
  it('reads every field', () => {
    const c = config();
    c.global = 'work';
    c.trusted['/p/acme'] = 'work';
    c.rules['/p/client'] = 'keys';
    c.labels['/p'] = 'work';
    expect(parseConfig(JSON.stringify(c))).toEqual(c);
  });
  it('rejects bad input with the file name', () => {
    expect(() => parseConfig('{', 'x.json')).toThrow(/x\.json: not valid JSON/);
    expect(() => parseConfig('{"version":2}')).toThrow(/made by a newer agentenv/); // the folder layout's stub
    expect(() => parseConfig('{"version":"1"}')).toThrow(/unsupported "version"/);
    expect(() => parseConfig('{"version":1,"profiles":{"system":{"tools":{}}}}')).toThrow(/invalid profile name/);
    expect(() => parseConfig('{"version":1,"profiles":{"a":{"tools":{"gemini":{"dir":"/x"}}}}}')).toThrow(
      /unknown tool/,
    );
    expect(() => parseConfig('{"version":1,"profiles":{"a":{"tools":{"claude":{"dir":"rel"}}}}}')).toThrow(/absolute/);
    expect(() => parseConfig(`{"version":1,"trusted":{"/a'b":"work"}}`)).toThrow(/absolute folder path/);
    expect(() => parseConfig('{"version":1,"trusted":{"/a":"Bad Name"}}')).toThrow(/profile name/);
    expect(() => parseConfig('{"version":1,"settings":{"labelMismatch":"maybe"}}')).toThrow(/labelMismatch/);
  });
  it('does not confuse profile names with Object.prototype keys', () => {
    const c = parseConfig('{"version":1}');
    expect(c.profiles.constructor).toBe(Object); // plain object...
    expect(Object.hasOwn(c.profiles, 'constructor')).toBe(false); // ...but lookups use hasOwn
  });
});

describe('planEnv', () => {
  const base = {
    HOME: '/home/u',
    USER: 'u',
    PATH: '/usr/bin',
    ANTHROPIC_API_KEY: 'sk-secret',
    CLAUDE_CODE_OAUTH_TOKEN: '',
    OPENAI_API_KEY: 'sk-openai',
    CLAUDE_SECURESTORAGE_CONFIG_DIR: '/x',
    CODEX_SQLITE_HOME: '/y',
    CODEX_HOME: '',
    OTHER: 'kept',
  };

  it('sets the folder, removes (never blanks) credentials, keeps the rest', () => {
    const plan = planEnv(setup(), 'work', 'claude', base, { root: ROOT });
    expect(plan.set).toEqual({
      CLAUDE_CONFIG_DIR: `${ROOT}/profiles/work/claude`,
      AGENTENV_PROFILE: 'work',
      AGENTENV_ACTIVE: 'work',
    });
    expect(plan.env.CLAUDE_CONFIG_DIR).toBe(`${ROOT}/profiles/work/claude`);
    for (const k of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_SECURESTORAGE_CONFIG_DIR']) {
      expect(plan.env).not.toHaveProperty(k);
      expect(plan.unset).toContain(k);
    }
    expect(plan.env).toMatchObject({ HOME: '/home/u', USER: 'u', PATH: '/usr/bin', OTHER: 'kept' });
    expect(plan.env.OPENAI_API_KEY).toBe('sk-openai'); // another tool's variable: left alone
    expect(plan.env).not.toHaveProperty('CODEX_HOME'); // never an empty managed variable
    expect(Object.values(plan.env)).not.toContain('');
  });

  it('removes the Codex strip list and CODEX_SQLITE_HOME', () => {
    const plan = planEnv(setup(), 'work', ['codex'], base, { root: ROOT });
    expect(plan.env.CODEX_HOME).toBe(`${ROOT}/profiles/work/codex`);
    expect(plan.env).not.toHaveProperty('OPENAI_API_KEY');
    expect(plan.env).not.toHaveProperty('CODEX_SQLITE_HOME');
  });

  it('keepEnv and auth "api-key" let named variables through; account selectors are always removed', () => {
    const c = planEnv(setup(), 'keys', ['claude', 'codex'], base, { root: ROOT });
    expect(c.env.ANTHROPIC_API_KEY).toBe('sk-secret');
    expect(c.env.OPENAI_API_KEY).toBe('sk-openai');
    expect(c.kept.sort()).toEqual(['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY']);
    expect(c.env).not.toHaveProperty('CLAUDE_SECURESTORAGE_CONFIG_DIR');
    expect(c.env).not.toHaveProperty('CODEX_SQLITE_HOME');
  });

  it('sets ANTHROPIC_CONFIG_DIR only when isolateConsoleProfiles is on', () => {
    expect(planEnv(setup(), 'iso', 'claude', {}, { root: ROOT }).set.ANTHROPIC_CONFIG_DIR).toBe(
      path.join(ROOT, 'profiles', 'iso', 'anthropic'),
    );
    expect(planEnv(setup(), 'work', 'claude', {}, { root: ROOT }).set).not.toHaveProperty('ANTHROPIC_CONFIG_DIR');
  });

  it('system removes only what agentenv exported, and keeps what you set by hand', () => {
    const hooked = { ...base, CLAUDE_CONFIG_DIR: `${ROOT}/profiles/work/claude`, AGENTENV_ACTIVE: 'work' };
    const plan = planEnv(setup(), 'system', ['claude', 'codex'], hooked, { root: ROOT });
    expect(plan.env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
    expect(plan.env.ANTHROPIC_API_KEY).toBe('sk-secret');
    expect(plan.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe('/x');
    expect(plan.set).toEqual({ AGENTENV_PROFILE: 'system' });
    const hand = planEnv(setup(), 'system', [], { ...base, CLAUDE_CONFIG_DIR: '/u/.claude-old' }, { root: ROOT });
    expect(hand.env.CLAUDE_CONFIG_DIR).toBe('/u/.claude-old');
  });

  it('announceProfile: false leaves agentenv’s own state out, for apps that keep profiles in their own root', () => {
    const inherited = { ...base, AGENTENV_PROFILE: 'personal', AGENTENV_ACTIVE: 'personal' };
    const plan = planEnv(setup(), 'work', 'claude', inherited, { root: ROOT, announceProfile: false });
    expect(plan.set).toEqual({ CLAUDE_CONFIG_DIR: `${ROOT}/profiles/work/claude` });
    expect(plan.env).not.toHaveProperty('AGENTENV_PROFILE');
    expect(plan.env).not.toHaveProperty('AGENTENV_ACTIVE');
    expect(plan.unset).toEqual(expect.arrayContaining(['AGENTENV_PROFILE', 'AGENTENV_ACTIVE']));
    expect(plan.env).not.toHaveProperty('ANTHROPIC_API_KEY'); // everything else as before
    // The default still announces it.
    expect(planEnv(setup(), 'work', 'claude', inherited, { root: ROOT }).env.AGENTENV_PROFILE).toBe('work');
  });

  it('fails loudly for unknown profiles and missing tools', () => {
    expect(() => planEnv(setup(), 'nope', 'claude', {}, { root: ROOT })).toThrow(/unknown profile "nope"/);
    expect(() => planEnv(setup(), 'iso', 'codex', {}, { root: ROOT })).toThrow(/has no codex folder/);
  });
});

describe('tool data', () => {
  it('exports the shared lists apps import', () => {
    expect(CREDENTIAL_ENV.claude).toContain('ANTHROPIC_API_KEY');
    expect(CREDENTIAL_ENV.codex).toContain('CODEX_API_KEY');
    expect(ACCOUNT_SELECTOR_ENV).toContain('CLAUDE_SECURESTORAGE_CONFIG_DIR');
    expect(Object.isFrozen(TOOLS.claude.credentialEnv)).toBe(true);
    expect(TOOLS.codex.seed?.['config.toml']).toMatch(/cli_auth_credentials_store = "file"/);
  });
  it('match the variables reviewed in the tested tool versions', () => {
    for (const id of ['claude', 'codex'] as const) {
      const r = REVIEWED[id];
      expect(TOOLS[id].testedVersion).toBe(r.version);
      expect([...CREDENTIAL_ENV[id]].sort()).toEqual([...r.removed].sort());
      expect([...FLAGGED_ENV[id]].sort()).toEqual([...r.flagged].sort());
      for (const n of [...r.removed, ...r.flagged, ...Object.keys(r.ignored)])
        expect(n, `${id}: ${n}`).toMatch(r.candidate);
    }
    // Named in the review of Claude Code 2.1.325 and codex 0.169.0.
    for (const n of [
      'CLAUDE_CODE_USE_ANTHROPIC_AWS',
      'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
      'CLAUDE_CODE_USE_MANTLE',
      'AWS_BEARER_TOKEN_BEDROCK',
      'ANTHROPIC_FOUNDRY_API_KEY',
      'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
      'ANTHROPIC_AWS_API_KEY',
      'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
      'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
    ])
      expect(CREDENTIAL_ENV.claude).toContain(n);
    expect(CREDENTIAL_ENV.codex).toContain('OPENAI_WORKLOAD_IDENTITY_CONTEXT');
    expect(FLAGGED_ENV.claude).toEqual(
      expect.arrayContaining(['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_API_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS']),
    );
  });
  it('version matches package.json', () => {
    expect(JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8')).version).toBe(VERSION);
  });
});

describe('parsers', () => {
  it('reads claude auth status --json', () => {
    expect(parseClaudeAuthJson({ code: 1, stdout: '{"loggedIn":false,"authMethod":"none"}', stderr: '' })).toEqual({
      state: 'signed-out',
    });
    expect(
      parseClaudeAuthJson({
        code: 0,
        stdout: '{"loggedIn":true,"authMethod":"claude.ai","email":"you@work.example","apiKeySource":"none"}',
        stderr: '',
      }),
    ).toEqual({ state: 'signed-in', method: 'claude.ai', email: 'you@work.example' });
    expect(parseClaudeAuthJson({ code: 1, stdout: 'oops', stderr: '' }).state).toBe('unknown');
  });
  it('reads codex login status text, never echoing it', () => {
    expect(parseCodexLoginText({ code: 1, stdout: '', stderr: 'Not logged in\n' })).toEqual({ state: 'signed-out' });
    expect(parseCodexLoginText({ code: 0, stdout: '', stderr: 'Logged in using ChatGPT\n' })).toEqual({
      state: 'signed-in',
      method: 'chatgpt',
    });
    const key = parseCodexLoginText({ code: 0, stdout: 'Logged in using an API key - sk-proj-***abcd', stderr: '' });
    expect(key).toEqual({ state: 'signed-in', method: 'api-key' });
    expect(JSON.stringify(key)).not.toContain('sk-');
  });
  it('finds credential settings by name only', () => {
    const f = settingsCredentialFindings('{"apiKeyHelper":"/bin/k","env":{"ANTHROPIC_API_KEY":"sk-x","FOO":"1"}}');
    expect(f.join(' ')).toMatch(/apiKeyHelper/);
    expect(f.join(' ')).toMatch(/ANTHROPIC_API_KEY/);
    expect(f.join(' ')).not.toContain('sk-x');
  });
});

describe('Console folders', () => {
  it("an old setup's Console folder reads where it was: stored, next to a created folder, or derived", () => {
    const c = config();
    c.profiles.mine = { adopted: true, tools: { claude: { dir: '/u/.claude-mine', isolateConsoleProfiles: true } } };
    expect(planEnv(setup(c), 'mine', 'claude', {}, { root: ROOT }).set.ANTHROPIC_CONFIG_DIR).toBe(
      path.join(ROOT, 'profiles', 'mine', 'anthropic'),
    );
    c.profiles.kept = {
      adopted: true,
      tools: { claude: { dir: '/u/.claude-k', isolateConsoleProfiles: true, consoleDir: '/u/.anthropic-k' } },
    };
    expect(planEnv(setup(c), 'kept', 'claude', {}, { root: ROOT }).set.ANTHROPIC_CONFIG_DIR).toBe('/u/.anthropic-k');
  });
});

describe('folder patterns for the shims', () => {
  it('fold ASCII letter case only when asked, and quote everything else', () => {
    expect(casePattern('/a b/C*', false)).toBe("'/a b/C*'");
    expect(casePattern('/Ab-1', true)).toBe("'/'[aA][bB]'-1'");
    expect(casePattern('', true)).toBe("''");
    expect(casePattern('/é/x', true)).toBe("'/é/'[xX]");
  });
});

describe('copied settings', () => {
  it('leave out credential helpers and credential, account and endpoint variables', () => {
    const r = cleanClaudeSettings(
      JSON.stringify({
        theme: 'dark',
        apiKeyHelper: '/bin/k',
        forceLoginOrgUUID: 'x',
        env: { ANTHROPIC_API_KEY: 'sk-x', ANTHROPIC_BASE_URL: 'https://gw', CLAUDE_CONFIG_DIR: '/x', FOO: '1' },
      }),
    );
    expect(r?.removed.sort()).toEqual(
      [
        'apiKeyHelper',
        'forceLoginOrgUUID',
        'env.ANTHROPIC_API_KEY',
        'env.ANTHROPIC_BASE_URL',
        'env.CLAUDE_CONFIG_DIR',
      ].sort(),
    );
    expect(JSON.parse(r?.text ?? '{}')).toEqual({ theme: 'dark', env: { FOO: '1' } });
    expect(r?.text).not.toContain('sk-x');
    expect(cleanClaudeSettings('not json')).toBeUndefined();
    expect(cleanClaudeSettings('[1]')).toBeUndefined();
  });
});

describe('small helpers', () => {
  it('compares versions', () => {
    expect(compareVersions('2.1.325', '2.1.325')).toBe(0);
    expect(compareVersions('2.1.99', '2.1.325')).toBe(-1);
    expect(compareVersions('2.2.0', '2.1.325')).toBe(1);
  });
  it('wraps long unset lines', () => {
    const lines = wrapWords('unset', TOOLS.claude.credentialEnv, '    ');
    expect(lines.length).toBeGreaterThan(1);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(102);
    expect(lines.join(' ').replace(/\\/g, ' ').split(/\s+/).filter(Boolean)).toEqual([
      'unset',
      ...TOOLS.claude.credentialEnv,
    ]);
  });
});
