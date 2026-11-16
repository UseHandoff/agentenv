#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { cmdDoctor, cmdExplain, cmdStatus, cmdWhich } from './commands/info.js';
import { cmdAdd, cmdAdopt, cmdList, cmdRemove, cmdRename } from './commands/profiles.js';
import { cmdExec, cmdLogin } from './commands/run.js';
import { cmdCurrent, cmdGlobal, cmdLabel, cmdLocal, cmdShell, cmdTrust } from './commands/select.js';
import { cmdInit, cmdRehash } from './commands/setup.js';
import { USAGE, type Ctx } from './commands/context.js';
import { EXIT, isAgentenvError } from './errors.js';
import { defaultRoot } from './paths.js';
import type { Env } from './types.js';
import { VERSION } from './version.js';

const HELP = `agentenv ${VERSION}: rbenv for AI agent accounts.
Pick which Claude Code or Codex account runs, per folder or per shell. Your normal setup stays untouched.

Usage: agentenv <command> [options]        agentenv <command> --help for one command

Set up
  init                          Create ~/.agentenv, the shims and the shell hook files
  add <name> [--label L] [--tools claude,codex] [--copy-from system|<profile>]
                                Create a profile (one folder per tool), or add tools to one
  adopt <name> --claude DIR [--codex DIR] [--label L] [--check]
                                Register folders you already use, in place
  remove <name>                 Unregister a profile (deletes nothing; prints how to)
  rename <old> <new>            Rename a profile (folders stay put; pin files are updated)
  list [--json]                 Profiles, labels and folders (* = current). Also: versions
  rehash                        Regenerate shims and hook files, and look the tools up on PATH again

Choose
  global [<name>|system]        Show or set the default profile
  local [<name>] [--no-file] [--unset]
                                Pin this folder: writes .agentenv (or a folder rule)
  trust [dir] [--unset]         Trust an .agentenv file you got from elsewhere
  label <dir> <label>|--unset   Mark a folder tree as work, personal…
  shell [<name>|--unset] [--fish]
                                Use a profile in this shell (needs the hook, or eval the output)

Run and inspect
  exec [--profile|-p N] [--] <cmd> [args…]
                                Run a command in a profile
  login claude|codex [--profile|-p N]
                                Run the tool's own sign-in inside the profile
  current                       The profile here, and why. Also: version
  which [claude|codex]          The binary the shim runs (like rbenv which)
  explain [claude|codex]        Binary, profile and why, variables set and removed, Keychain names
  status [--system] [--json]    Sign-in state per profile, from the tools themselves
  doctor [--json] [--no-versions]
                                Find leaks and misconfigurations
  --version, -v                 agentenv's own version

Environment: AGENTENV_ROOT (default ~/.agentenv), AGENTENV_PROFILE, AGENTENV_QUIET=1,
AGENTENV_ALLOW_MISMATCH=1. agentenv never signs in, never reads credentials, and never edits
~/.claude, ~/.claude.json, ~/.codex, your shell startup files or your projects' agent files.`;

type Command = (ctx: Ctx, args: string[]) => Promise<number>;

const COMMANDS: Record<string, Command> = {
  init: cmdInit,
  add: cmdAdd,
  adopt: cmdAdopt,
  remove: cmdRemove,
  rename: cmdRename,
  list: cmdList,
  rehash: cmdRehash,
  global: cmdGlobal,
  local: cmdLocal,
  trust: cmdTrust,
  label: cmdLabel,
  shell: cmdShell,
  exec: cmdExec,
  login: cmdLogin,
  current: cmdCurrent,
  which: cmdWhich,
  explain: cmdExplain,
  status: cmdStatus,
  doctor: cmdDoctor,
};

/** rbenv and pyenv habits: `version` is the current selection, `versions` the list. */
const ALIASES: Record<string, string> = { version: 'current', versions: 'list' };

/** Control characters other than newline and tab never reach your terminal from agentenv's own output. */
function clean(s: string): string {
  return s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '?');
}

/** $PWD when it names the current folder (shims match folders against $PWD), else the real path. */
async function logicalCwd(env: Env, physical: string): Promise<string> {
  const pwd = env.PWD;
  if (!pwd || !path.isAbsolute(pwd)) return physical;
  try {
    const [a, b] = await Promise.all([fs.realpath(pwd), fs.realpath(physical)]);
    return a === b ? path.resolve(pwd) : physical;
  } catch {
    return physical;
  }
}

export async function main(argv: string[], env: Env = process.env): Promise<number> {
  const [first, ...args] = argv;
  const out = (s: string) => void process.stdout.write(clean(s) + '\n');
  const err = (s: string) => void process.stderr.write(clean(s) + '\n');
  if (first === undefined || first === 'help' || first === '--help' || first === '-h') {
    const topic = first === 'help' ? args[0] : undefined;
    const cmd = topic !== undefined ? (ALIASES[topic] ?? topic) : undefined;
    if (cmd !== undefined && Object.hasOwn(USAGE, cmd)) out(`usage: ${USAGE[cmd]}`);
    else out(HELP);
    return first === undefined ? EXIT.usage : 0;
  }
  if (first === '--version' || first === '-v') {
    out(VERSION);
    return 0;
  }
  const cmd = Object.hasOwn(ALIASES, first) ? (ALIASES[first] as string) : first;
  const run = Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd] : undefined;
  if (!run) {
    err(`agentenv: unknown command "${first}" (see: agentenv help)`);
    return EXIT.usage;
  }
  if (cmd !== 'exec' && (args[0] === '--help' || args[0] === '-h')) {
    out(`usage: ${USAGE[cmd] ?? `agentenv ${cmd}`}`);
    return 0;
  }
  try {
    const physicalCwd = process.cwd();
    const ctx: Ctx = {
      env,
      command: cmd,
      cwd: await logicalCwd(env, physicalCwd),
      physicalCwd,
      root: defaultRoot(env),
      out,
      err,
      ...(process.argv[1] ? { self: process.argv[1] } : {}),
    };
    return await run(ctx, args);
  } catch (e) {
    if (isAgentenvError(e)) {
      err(`agentenv: ${e.message}${e.hint ? ` (${e.hint})` : ''}`);
      return e.exitCode;
    }
    err(`agentenv: unexpected error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    return EXIT.failure;
  }
}

const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e: unknown) => {
      process.stderr.write(`agentenv: ${String(e)}\n`);
      process.exitCode = EXIT.failure;
    },
  );
}
