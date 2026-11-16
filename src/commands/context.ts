import { parseArgs, type ParseArgsConfig } from 'node:util';

import { readConfig, saveConfig, type Config } from '../config.js';
import { AgentenvError, EXIT, type Warning } from '../errors.js';
import { rehash, staleFiles, type RehashResult } from '../rehash.js';
import { TOOLS } from '../tools.js';
import type { Env } from '../types.js';

export { shellQuote as shq } from '../text.js';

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

/** One usage line per command, shown by `agentenv <command> --help` and with option errors. */
export const USAGE: Readonly<Record<string, string>> = {
  init: 'agentenv init',
  add: 'agentenv add <name> [--label L] [--tools claude,codex] [--copy-from system|<profile>]',
  adopt: 'agentenv adopt <name> --claude DIR [--codex DIR] [--label L] [--check]',
  remove: 'agentenv remove <name>',
  rename: 'agentenv rename <old> <new>',
  list: 'agentenv list [--json]   (also: agentenv versions)',
  rehash: 'agentenv rehash',
  global: 'agentenv global [<name>|system] [--unset]',
  local: 'agentenv local [<name>] [--no-file] [--unset]',
  trust: 'agentenv trust [<dir>] [--unset]',
  label: 'agentenv label [<dir> <label> | <dir> --unset]',
  shell: 'agentenv shell [<name>|--unset] [--fish]',
  exec: 'agentenv exec [--profile|-p <name>] [--] <command> [args…]',
  login: 'agentenv login claude|codex [--profile|-p <name>]',
  current: 'agentenv current   (also: agentenv version)',
  which: 'agentenv which [claude|codex] [--verbose]',
  explain: 'agentenv explain [claude|codex]',
  status: 'agentenv status [--system] [--json]',
  doctor: 'agentenv doctor [--json] [--no-versions]',
};

export function warn(ctx: Ctx, message: string): void {
  ctx.err(`agentenv: warning: ${message}`);
}

export function note(ctx: Ctx, message: string): void {
  ctx.err(`agentenv: ${message}`);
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

type Options = NonNullable<ParseArgsConfig['options']>;

/** Strict option parsing for a subcommand, with errors that name the command and its usage. */
export function parse<O extends Options>(ctx: Ctx, args: string[], options: O, maxPositionals = 0) {
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    const opt = /'(-[^' ]*)/.exec((e as Error).message)?.[1];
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

export async function load(ctx: Ctx): Promise<{ config: Config; exists: boolean }> {
  return readConfig(ctx.root);
}

/**
 * Regenerates shims and hook files after a config change. Each shim keeps the binary it already
 * runs (see RehashOptions.refresh); a line says so whenever that binary changes.
 */
export async function regenerate(ctx: Ctx, config: Config, opts: { refresh?: boolean } = {}): Promise<RehashResult> {
  const r = await rehash({ root: ctx.root, env: ctx.env, config, cwd: ctx.physicalCwd, ...opts });
  printWarnings(ctx, r.warnings);
  if (!opts.refresh) {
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
  return r;
}

/** Saves the config and regenerates shims and hook files, as every config change does. */
export async function commit(ctx: Ctx, config: Config): Promise<void> {
  await saveConfig(ctx.root, config);
  await regenerate(ctx, config);
}

/** Warns when the shims or hook files no longer match config.json (it was edited by hand). */
export async function staleNote(ctx: Ctx, config: Config, exists: boolean): Promise<void> {
  if (!exists) return;
  const stale = await staleFiles(ctx.root, config, ctx.env);
  if (stale.length)
    warn(
      ctx,
      'the shims and hook files are out of date with config.json (was it edited by hand?); run: agentenv rehash',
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
