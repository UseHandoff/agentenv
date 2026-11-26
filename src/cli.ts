#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  cmdDoctor,
  cmdExplain,
  cmdPrefix,
  cmdRoot,
  cmdShims,
  cmdStatus,
  cmdWhence,
  cmdWhich,
} from './commands/info.ts';
import { ALIASES, cmdCommands, cmdCompletions, cmdHelp, cmdHooks, plugins, runPlugin } from './commands/meta.ts';
import { cmdAdd, cmdLink, cmdProfiles, cmdRemove, cmdRename } from './commands/profiles.ts';
import { cmdExec, cmdLogin } from './commands/run.ts';
import {
  cmdCurrent,
  cmdGlobal,
  cmdLabel,
  cmdLocal,
  cmdProfileFile,
  cmdProfileFileRead,
  cmdProfileFileWrite,
  cmdProfileName,
  cmdProfileOrigin,
  cmdShell,
  cmdTrust,
} from './commands/select.ts';
import { cmdInit, cmdMigrate, cmdRehash } from './commands/setup.ts';
import { USAGE, type Ctx } from './commands/context.ts';
import { EXIT, isAgentenvError } from './errors.ts';
import { defaultRoot } from './paths.ts';
import type { Env } from './types.ts';
import { VERSION } from './version.ts';

const HELP = `agentenv ${VERSION}: rbenv for AI agent accounts.
Pick which Claude Code or Codex account runs, per folder or per shell. Your normal setup stays untouched.
Each profile is a folder in ~/.agentenv/profiles/.

Usage: agentenv [--debug] <command> [options]        agentenv help <command> for one command

Set up
  init [<shell>] [--remove] [--print]
                                Set up the root, shims and hook files, and load the hook from your
                                shell's startup file (a marked block; --remove takes it out)
  add <name> [--label L] [--tools claude,codex] [--copy-from system|<profile>]
                                Create a profile (one folder per tool), or add tools to one
  link <name> --claude DIR [--codex DIR] [--label L] [--check]
                                Link a tool folder you already have into a profile, in place (also: adopt)
  remove <name>                 Remove a profile (its own folders stay, held; nothing of yours is deleted)
  rename <old> <new> [--no-alias]
                                Rename a profile (folders never move; the old name keeps working)
  profiles [--bare] [--skip-aliases] [--json]
                                Profiles and other names (* = current). Also: list, versions
  rehash                        Regenerate shims and hook files, and look the tools up on PATH again
  migrate [--dry-run]           Move an old config.json setup to folders (also happens at the first change)

Choose
  global [<name>|system]        Show or set the global profile
  local [<name>] [--no-file] [--unset]
                                Pin this folder: writes .agentenv and approves it (or a folder rule)
  trust [dir] [--unset]         Approve an .agentenv file you got from elsewhere
  label <dir> <label>|--unset   Mark a folder tree as work, personal…
  shell [<name>|-|--unset] [--fish]
                                Use a profile in this shell (needs the hook, or eval the output)

Run and inspect
  exec [--profile|-p N] [--] <cmd> [args…]
                                Run a command in a profile
  login claude|codex [--profile|-p N]
                                Run the tool's own sign-in inside the profile
  current                       The profile here, and why. Also: version
  profile-name, profile-origin, profile-file [<dir>], profile-file-read <file>, profile-file-write <file> <name>
                                rbenv's version-* commands (their names work too)
  which [claude|codex]          The binary the shim runs
  whence [--path] <tool>        Profiles that have a folder for a tool
  prefix [<name>] [--tool T]    A profile's folder, or the exact folder a tool gets
  root, shims [--short]         agentenv's folder; its shims
  explain [claude|codex]        Binary, profile and why, variables set and removed, Keychain names
  status [--system] [--json]    Sign-in state per profile, from the tools themselves
  doctor [--json] [--no-versions]
                                Find leaks and misconfigurations
  commands, completions <cmd>, hooks <cmd>, help [--usage] <cmd>
  --version, -v                 agentenv's own version

Plugins: agentenv-<name> in ~/.agentenv/plugins/<plugin>/bin or on PATH runs as "agentenv <name>".
Hooks: executable files in ~/.agentenv/agentenv.d/exec/ and rehash/ (and AGENTENV_HOOK_PATH) run first.
Environment: AGENTENV_ROOT (default ~/.agentenv), AGENTENV_PROFILE, AGENTENV_DIR, AGENTENV_DEBUG=1,
AGENTENV_QUIET=1, AGENTENV_ALLOW_MISMATCH=1. agentenv never signs in, never reads credentials, and never edits
~/.claude, ~/.claude.json, ~/.codex or your projects' agent files; the only line it adds to your shell startup
file is its own marked block (agentenv init --remove takes it out).`;

type Command = (ctx: Ctx, args: string[]) => Promise<number>;

const COMMANDS: Record<string, Command> = {
  init: cmdInit,
  add: cmdAdd,
  link: cmdLink,
  remove: cmdRemove,
  rename: cmdRename,
  profiles: cmdProfiles,
  rehash: cmdRehash,
  migrate: cmdMigrate,
  global: cmdGlobal,
  local: cmdLocal,
  trust: cmdTrust,
  label: cmdLabel,
  shell: cmdShell,
  exec: cmdExec,
  login: cmdLogin,
  current: cmdCurrent,
  'profile-name': cmdProfileName,
  'profile-origin': cmdProfileOrigin,
  'profile-file': cmdProfileFile,
  'profile-file-read': cmdProfileFileRead,
  'profile-file-write': cmdProfileFileWrite,
  which: cmdWhich,
  whence: cmdWhence,
  prefix: cmdPrefix,
  root: cmdRoot,
  shims: cmdShims,
  explain: cmdExplain,
  status: cmdStatus,
  doctor: cmdDoctor,
  commands: cmdCommands,
  completions: cmdCompletions,
  help: cmdHelp,
  hooks: cmdHooks,
};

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
  let rest = argv;
  if (rest[0] === '--debug') {
    env = { ...env, AGENTENV_DEBUG: '1' };
    rest = rest.slice(1);
  }
  const [first, ...args] = rest;
  const out = (s: string) => void process.stdout.write(clean(s) + '\n');
  const err = (s: string) => void process.stderr.write(clean(s) + '\n');
  if (first === undefined || first === '--help' || first === '-h' || (first === 'help' && args.length === 0)) {
    out(HELP);
    return first === undefined ? EXIT.usage : 0;
  }
  if (first === '--version' || first === '-v') {
    out(VERSION);
    return 0;
  }
  const cmd = Object.hasOwn(ALIASES, first) ? (ALIASES[first] as string) : first;
  const run = Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd] : undefined;
  if (run && cmd !== 'exec' && cmd !== 'completions' && (args[0] === '--help' || args[0] === '-h')) {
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
    if (!run) {
      const plugin = /^[a-z0-9][a-z0-9._-]*$/.test(first) ? (await plugins(ctx)).get(first) : undefined;
      if (!plugin) {
        err(`agentenv: unknown command "${first}" (see: agentenv help)`);
        return EXIT.usage;
      }
      return (await runPlugin(ctx, plugin, args)).code;
    }
    const code = await run(ctx, args);
    if (code === -1) {
      out(HELP);
      return 0;
    }
    return code;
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
