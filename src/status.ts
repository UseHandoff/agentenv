import { spawn } from 'node:child_process';
import path from 'node:path';

import { ensureDir } from './fsutil.js';
import type { ToolDef } from './tools.js';

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

/** Runs a command without a shell, with a timeout, capturing output. Never inherits stdin. */
export function runCapture(
  file: string,
  args: readonly string[],
  env: Record<string, string>,
  opts: { timeoutMs?: number; cwd?: string } = {},
): Promise<CommandResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(file, [...args], {
      env,
      cwd: opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: opts.timeoutMs ?? 30_000,
    });
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout = stdout.length < 1e6 ? stdout + d : stdout));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr = stderr.length < 1e6 ? stderr + d : stderr));
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      resolve({ code: null, stdout, stderr, error: e.message });
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      resolve(signal ? { code, stdout, stderr, error: `stopped by ${signal}` } : { code, stdout, stderr });
    });
  });
}

export type SignInState = 'signed-in' | 'signed-out' | 'unknown';

export interface SignInStatus {
  state: SignInState;
  /** How it is signed in, in the tool's words: "claude.ai", "chatgpt", "api-key"… */
  method?: string;
  /** Account email, when the tool reports one (Claude does). */
  email?: string;
  /** Where an API key came from (a variable name or "apiKeyHelper"), never the key. */
  apiKeySource?: string;
  /** Claude's own report of the config folder it used. */
  configDirectory?: string;
  detail?: string;
}

/** Parses `claude auth status --json`. */
export function parseClaudeAuthJson(r: CommandResult): SignInStatus {
  const start = r.stdout.indexOf('{');
  if (start === -1) return { state: 'unknown', detail: summarize(r) };
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(r.stdout.slice(start)) as Record<string, unknown>;
  } catch {
    return { state: 'unknown', detail: 'unreadable output from claude auth status' };
  }
  const str = (k: string) => (typeof json[k] === 'string' && json[k] !== '' ? (json[k] as string) : undefined);
  const out: SignInStatus = {
    state: json.loggedIn === true ? 'signed-in' : json.loggedIn === false ? 'signed-out' : 'unknown',
  };
  const method = str('authMethod');
  if (method && method !== 'none') out.method = method;
  const email = str('email');
  if (email) out.email = email;
  const src = str('apiKeySource');
  if (src && src !== 'none') out.apiKeySource = src;
  const dir = str('configDirectory') ?? str('configDir');
  if (dir) out.configDirectory = dir;
  return out;
}

/**
 * Parses `codex login status`. It reads the message, not only the exit code: "Not logged in" and a
 * missing CODEX_HOME both exit 1. The raw text is never shown (it can include part of a key).
 */
export function parseCodexLoginText(r: CommandResult): SignInStatus {
  const text = `${r.stdout}\n${r.stderr}`;
  if (/not logged in/i.test(text)) return { state: 'signed-out' };
  if (/logged in using chatgpt/i.test(text)) return { state: 'signed-in', method: 'chatgpt' };
  if (/logged in using (an )?api key/i.test(text)) return { state: 'signed-in', method: 'api-key' };
  if (/logged in/i.test(text) && r.code === 0) return { state: 'signed-in' };
  if (/CODEX_HOME/.test(text)) return { state: 'unknown', detail: 'Codex says its CODEX_HOME folder is missing' };
  return { state: 'unknown', detail: summarize(r) };
}

function summarize(r: CommandResult): string {
  if (r.error) return r.error;
  return `exit ${r.code ?? '?'}`;
}

/**
 * Asks the tool itself whether it is signed in, using the given environment. Run it from a neutral
 * folder (`cwd`), so a project's own settings (such as an apiKeyHelper) don't come into play.
 */
export async function toolSignIn(
  tool: ToolDef,
  real: string,
  env: Record<string, string>,
  cwd: string,
): Promise<SignInStatus> {
  if (!tool.status) return { state: 'unknown', detail: 'this tool has no status command' };
  const r = await runCapture(real, tool.status.args, env, { timeoutMs: 30_000, cwd });
  if (r.error && r.code === null) return { state: 'unknown', detail: r.error };
  return tool.status.parser === 'claude-auth-json' ? parseClaudeAuthJson(r) : parseCodexLoginText(r);
}

export function describeSignIn(s: SignInStatus): string {
  if (s.state === 'signed-out') return 'signed out';
  if (s.state === 'unknown') return `unknown${s.detail ? ` (${s.detail})` : ''}`;
  const bits = [s.method, s.email, s.apiKeySource ? `key from ${s.apiKeySource}` : undefined].filter(Boolean);
  return `signed in${bits.length ? ` (${bits.join(', ')})` : ''}`;
}

/** `<root>/cache/run`: where status commands run, away from any project. */
export async function neutralDir(root: string): Promise<string> {
  const dir = path.join(root, 'cache', 'run');
  await ensureDir(dir, 0o700);
  return dir;
}
