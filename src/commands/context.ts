import { parseArgs, type ParseArgsConfig } from 'node:util';

import { change } from '../change.ts';
import { AgentenvError, EXIT, type Warning } from '../errors.ts';
import { rehash, staleFiles, type RehashResult } from '../rehash.ts';
import type { Setup } from '../setup-model.ts';
import { readConfigFile, readLayout } from '../store.ts';
import { isToolId, TOOL_IDS, TOOLS, type ToolId } from '../tools.ts';
import type { Env } from '../types.ts';

export { shellQuote as shq } from '../text.ts';

export interface Ctx {
  env: Env;
  /** The command being run ("local", "which"…), for error messages. */
  command: string;
  /** The folder used to pick a profile: $PWD when it names the current folder (like the shims), else the real path. */
  cwd: string;
  /** process.cwd(): the real path. */
  physicalCwd: string;
  root: string;
  /** Path of the running CLI script. */
  self?: string;
  out: (text: string) => void;
  err: (text: string) => void;
}

/** One usage line per command, shown by `agentenv <command> --help`, `agentenv help` and with option errors. */
export const USAGE: Readonly<Record<string, string>> = {
  init: 'agentenv init [<shell>] [--remove] [--print] [--no-rehash]   (agentenv init - [<shell>] prints the hook)',
  add: 'agentenv add <name> [--label L] [--tools claude,codex] [--copy-from system|<profile>]',
  link: 'agentenv link <name> --claude DIR [--codex DIR] [--label L] [--check]   (also: agentenv adopt)',
  remove: 'agentenv remove <name>',
  rename: 'agentenv rename <old> <new> [--no-alias]',
  profiles: 'agentenv profiles [--bare] [--skip-aliases] [--json]   (also: agentenv list, agentenv versions)',
  rehash: 'agentenv rehash',
  migrate: 'agentenv migrate [--dry-run]',
  global: 'agentenv global [<name>|system] [--unset]',
  local: 'agentenv local [<name>] [--no-file] [--unset]',
  trust: 'agentenv trust [<dir>] [--unset]',
  label: 'agentenv label [<dir> <label> | <dir> --unset]',
  shell: 'agentenv shell [<name>|-|--unset] [--fish]',
  exec: 'agentenv exec [--profile|-p <name>] [--] <command> [args…]',
  login: 'agentenv login claude|codex [--profile|-p <name>]',
  current: 'agentenv current   (also: agentenv version)',
  'profile-name': 'agentenv profile-name   (also: agentenv version-name)',
  'profile-origin': 'agentenv profile-origin   (also: agentenv version-origin)',
  'profile-file': 'agentenv profile-file [<dir>]   (also: agentenv version-file)',
  'profile-file-read': 'agentenv profile-file-read <file>   (also: agentenv version-file-read)',
  'profile-file-write': 'agentenv profile-file-write <file> <name>   (also: agentenv version-file-write)',
  which: 'agentenv which [claude|codex] [--verbose]',
  whence: 'agentenv whence [--path] <claude|codex>',
  prefix: 'agentenv prefix [<name>] [--tool claude|codex]',
  root: 'agentenv root',
  shims: 'agentenv shims [--short]',
  explain: 'agentenv explain [claude|codex]',
  status: 'agentenv status [--system] [--json]',
  doctor: 'agentenv doctor [--json] [--no-versions]',
  commands: 'agentenv commands [--sh|--no-sh]',
  completions: 'agentenv completions <command>',
  help: 'agentenv help [--usage] [<command>]',
  hooks: 'agentenv hooks <command>',
};

/** One line per command for `agentenv help`. */
export const SUMMARY: Readonly<Record<string, string>> = {
  init: 'Set up the root, shims and hook files, and load the hook from your shell startup file',
  add: 'Create a profile (one folder per tool), or add tools to one',
  link: 'Link a tool folder you already have into a profile, in place',
  remove: 'Remove a profile (its real folders stay, held; nothing of yours is deleted)',
  rename: 'Rename a profile (folders never move; the old name keeps working)',
  profiles: 'List profiles and other names (* = current)',
  rehash: 'Regenerate shims and hook files, and look the tools up on PATH again',
  migrate: 'Move an old config.json setup to folders (it also happens at the first change)',
  global: 'Show or set the global profile',
  local: 'Pin this folder: writes .agentenv and approves it (or a folder rule)',
  trust: 'Approve an .agentenv file you got from elsewhere',
  label: 'Mark a folder tree as work, personal…',
  shell: 'Use a profile in this shell (needs the hook)',
  exec: 'Run a command in a profile',
  login: "Run the tool's own sign-in inside a profile",
  current: 'The profile here, and why',
  'profile-name': 'The profile here (name only)',
  'profile-origin': 'Why: the file or variable that set it',
  'profile-file': 'The .agentenv file that applies here',
  'profile-file-read': 'The profile an .agentenv file names',
  'profile-file-write': 'Write an .agentenv file (an approved one: use local)',
  which: 'The binary a shim runs',
  whence: 'Profiles that have a folder for a tool',
  prefix: "A profile's folder, or the exact folder a tool gets",
  root: "agentenv's own folder",
  shims: 'The shims',
  explain: 'Binary, profile and why, variables set and removed, Keychain names',
  status: 'Sign-in state per profile, from the tools themselves',
  doctor: 'Find leaks and misconfigurations',
  commands: 'All commands',
  completions: "A command's completions",
  help: 'Help for a command',
  hooks: 'Hook scripts for a command',
};

export function warn(ctx: Ctx, message: string): void {
  ctx.err(`agentenv: warning: ${message}`);
}

export function note(ctx: Ctx, message: string): void {
  ctx.err(`agentenv: ${message}`);
}

/** A step of the decision on stderr, with --debug or AGENTENV_DEBUG (names and folder paths only). */
export function debug(ctx: Ctx, message: string): void {
  if (ctx.env.AGENTENV_DEBUG) ctx.err(`agentenv: debug: ${message}`);
}

export function printWarnings(ctx: Ctx, warnings: readonly Warning[]): void {
  for (const w of warnings) warn(ctx, w.message);
}

export function usage(message: string, command?: string): AgentenvError {
  const line = command !== undefined ? USAGE[command] : undefined;
  return new AgentenvError('usage', message, {
    exitCode: EXIT.usage,
    hint: line ? `usage: ${line}` : 'see: agentenv help',
  });
}

/** A tool named on the command line. */
export function toolId(ctx: Ctx, value: string): ToolId {
  if (!isToolId(value)) throw usage(`unknown tool "${value}" (known: ${TOOL_IDS.join(', ')})`, ctx.command);
  return value;
}

type Options = NonNullable<ParseArgsConfig['options']>;

/** Strict option parsing for a subcommand, with errors that name the command and its usage. */
export function parse<O extends Options>(ctx: Ctx, args: string[], options: O, maxPositionals = 0) {
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    const opt = /'(?:-\w, )?(-[^' ,]*)/.exec((e as Error).message)?.[1];
    if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' && opt)
      throw usage(`unknown option ${opt} for "${ctx.command}"`, ctx.command);
    if (code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' && opt)
      throw usage(`${opt} needs a value (or takes none)`, ctx.command);
    throw usage((e as Error).message.replace(/^TypeError \[[A-Z_]+\]: /, ''), ctx.command);
  }
  if (parsed.positionals.length > maxPositionals) {
    throw usage(`unexpected argument "${parsed.positionals[maxPositionals]}"`, ctx.command);
  }
  return parsed;
}

/**
 * Reads the setup. `exists`: agentenv is set up here. An old config.json setup is read as it is, with one line
 * saying it moves to folders at its next change.
 */
export async function load(ctx: Ctx): Promise<{ setup: Setup; exists: boolean }> {
  const cfg = await readConfigFile(ctx.root);
  const setup = await readLayout(ctx.root);
  if (setup.format === 'config-v1')
    note(ctx, 'your agentenv setup moves to folders at its next change (or run: agentenv migrate)');
  return { setup, exists: cfg.kind !== 'none' || Object.keys(setup.profiles).length > 0 };
}

/** Regenerates shims and hook files, and says what changed. `refresh`: look the tools up on PATH again. */
export async function regenerate(ctx: Ctx, opts: { refresh?: boolean } = {}): Promise<RehashResult> {
  const r = await rehash({ root: ctx.root, env: ctx.env, cwd: ctx.physicalCwd, ...opts });
  if (opts.refresh) printWarnings(ctx, r.warnings);
  else reportRehash(ctx, r);
  return r;
}

/**
 * Says what regenerating the shims after a change did. Each shim keeps the binary it already runs (see
 * RehashOptions.refresh); a line says so whenever that binary changes.
 */
export function reportRehash(ctx: Ctx, r: RehashResult | undefined): void {
  if (!r) return;
  printWarnings(ctx, r.warnings);
  for (const s of r.shims) {
    if (s.previous === undefined) continue;
    const bin = TOOLS[s.tool].bin;
    if (s.real !== undefined) note(ctx, `the ${bin} shim now runs ${s.real} (${s.previous} is gone)`);
    else
      warn(
        ctx,
        `${s.previous} is gone and ${bin} is not on PATH; the ${bin} shim stops with an error until you reinstall it`,
      );
  }
}

/** What every command that changes the setup passes: the shims are regenerated with the change, made if needed. */
export function changeOptions(ctx: Ctx): { root: string; env: Env; rehash: true } {
  return { root: ctx.root, env: ctx.env, rehash: true };
}

/** Makes a change under the lock (an old setup moves to folders first), with the shims and hook files. */
export async function commit<T>(ctx: Ctx, fn: (setup: Setup) => Promise<T>): Promise<{ value: T; setup: Setup }> {
  const done = await change(changeOptions(ctx), fn);
  reportRehash(ctx, done.rehashed);
  return done;
}

/** Warns when the shims or hook files no longer match the setup (a file was edited by hand). */
export async function staleNote(ctx: Ctx, setup: Setup, exists: boolean): Promise<void> {
  if (!exists) return;
  const stale = await staleFiles(ctx.root, setup, ctx.env);
  if (stale.length)
    warn(
      ctx,
      'the shims and hook files are out of date with your setup (was it edited by hand?); run: agentenv rehash',
    );
}

/** Pads columns for plain-text tables. */
export function table(rows: string[][]): string[] {
  const widths: number[] = [];
  for (const r of rows) r.forEach((c, i) => (widths[i] = Math.max(widths[i] ?? 0, c.length)));
  return rows.map((r) =>
    r
      .map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i] ?? 0)))
      .join('  ')
      .trimEnd(),
  );
}
