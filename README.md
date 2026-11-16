# agentenv

**rbenv for AI agent accounts.** Keep your personal and work Claude Code and Codex logins apart, per folder or per
shell, without touching `~/.claude`, `~/.codex` or your shell setup.

```sh
cd ~/work/acme && claude      # work account
cd ~/side-project && claude   # personal account, at the same time
```

- **Your setup stays yours.** agentenv never edits `~/.claude`, `~/.claude.json`, `~/.codex`, your startup files or your
  projects' `.claude/`, `CLAUDE.md` and `AGENTS.md`. Each account lives in its own folder; your normal setup is the
  `system` profile.
- **No surprise logins.** It removes API-key and cloud-provider variables that would silently override the account you
  picked, and `agentenv doctor` finds the ways logins leak between accounts.
- **Fast and boring.** Shims are tiny `sh` scripts that use shell builtins only: no Node on the hot path. They work in
  terminals, IDEs, scripts and agents that start other agents.
- **Never touches credentials.** Each tool signs itself in; agentenv just points it at the right folder.
- **A library too.** `resolveProfile`, `envFor` and `createProfile` for apps such as [Handoff](#made-by-the-handoff-team).

Supports **Claude Code** (tested with 2.1.325) and **Codex CLI** (tested with 0.169.0). Tested on macOS with zsh and
bash. Linux and the fish hook are **experimental**: they are written for, but have not yet passed a CI run. Node 22 or
newer. MIT licensed. Status: v0.1, early.

## Install

agentenv is not on npm yet. From the source folder:

```sh
corepack pnpm install
corepack pnpm build
npm install -g .
```

`agentenv` must be a real program on your `PATH` (the shell hook calls it with `command agentenv`), so an alias is not
enough. Without `npm install -g`, link the built file into a folder that is on your `PATH`:
`ln -s "$PWD/dist/cli.js" ~/bin/agentenv`. Once it is published, `npm install -g agentenv` will do.

## Quick start

```sh
agentenv init                     # once: creates ~/.agentenv and prints the line for your shell startup file
```

`init` prints one line, such as `source "$HOME/.agentenv/shell/agentenv.zsh"`, and the file to put it in: `~/.zshrc`
for zsh, `~/.bash_profile` for bash on macOS (Terminal and iTerm start login shells, which don't read `~/.bashrc`),
`~/.bashrc` for bash on Linux, `~/.config/fish/config.fish` for fish. Add it at the end, after anything that changes
`PATH`, and open a new terminal. agentenv never edits that file for you.

```sh
cd ~/Code/acme
agentenv add work && agentenv local work && claude
```

That creates a `work` profile, pins this folder to it, and starts Claude Code on it. The folder is new, so Claude's
onboarding runs once and you sign in with the work account. Everywhere else, `claude` keeps using your normal login.

More:

```sh
agentenv add personal --label personal --copy-from system   # copy your settings, commands and skills once (never logins)
agentenv global personal               # the default outside pinned folders (otherwise: system, your normal setup)
agentenv login codex                   # Codex's own sign-in, inside the profile for this folder
agentenv local --no-file work          # pin a folder without adding a file to it
agentenv label ~/Code/side personal    # warn if a work profile is ever used in there
agentenv shell work                    # this shell only (needs the hook)
agentenv exec --profile work -- codex  # one command
agentenv current                       # work (set by /Users/you/Code/acme/.agentenv)
agentenv which claude                  # the binary the claude shim runs, like rbenv which
agentenv explain claude                # binary, profile and why, variables set and removed, Keychain names
agentenv status                        # signed in or out, per profile, from the tools themselves
agentenv doctor                        # leaks and misconfigurations, with fixes for you to run
```

Coming from rbenv or pyenv: `agentenv version` is `current`, `agentenv versions` is `list`, and `agentenv which <tool>`
prints a path (the long report is `explain`). `agentenv --version` prints agentenv's own version.

Already juggling accounts with your own folders and aliases (`CLAUDE_CONFIG_DIR=~/.claude-work claude`)? Register them
in place, so your existing logins keep working:

```sh
agentenv adopt work --claude /Users/you/.claude-work --codex /Users/you/.codex-work --label work --check
```

`adopt` refuses your normal `~/.claude` and `~/.codex`: those already are the `system` profile. `--check` asks each
tool for its sign-in state on the adopted folders; like any run of the tool, that can update files there (Claude Code
writes `.claude.json`).

## How it works

A **profile** is a name, an optional label, and one folder per tool, under `~/.agentenv/profiles/<name>/`. agentenv
points each tool at its folder with the tool's own variable: `CLAUDE_CONFIG_DIR` for Claude Code, `CODEX_HOME` for
Codex. Two profiles never share a folder.

**Which profile?** The first match wins, and `agentenv current` tells you which one did:

1. `AGENTENV_PROFILE`, from `agentenv shell`, `exec --profile`, or a parent run. Shims export it, so a nested run
   (Claude starting `codex` in another folder) stays on the same account. The one exception: `system` loses to a
   folder variable you set by hand, since `system` means "as if agentenv weren't installed".
2. A `CLAUDE_CONFIG_DIR` or `CODEX_HOME` you set by hand: used as-is, so your old aliases keep working. Values the hook
   exported (marked by `AGENTENV_ACTIVE`, or anywhere under `~/.agentenv/profiles/`) don't count as hand-set.
3. The nearest folder setting, walking up from the current folder: a trusted `.agentenv` file, then a folder rule. The
   walk starts from the real folder (symlinks resolved), then from the path as you typed it, and on a case-insensitive
   volume (the macOS default) letter case doesn't matter, so `~/code/acme` and `~/Code/acme` are the same folder.
4. The global default (`agentenv global`).
5. `system`: your normal setup, as if agentenv weren't installed.

**Pins are trusted by folder.** `agentenv local` trusts a `.agentenv` for that folder only. A git worktree, a copy, a
moved folder or a fresh clone of the repo has an identical file, but it is not trusted there: it is ignored (with one
warning, printed just before the tool starts) and the global default or `system` applies. If `.agentenv` is excluded
from git, a new worktree or clone has no file at all and gets the default silently. For a whole tree of work repos, put
a folder rule on the parent instead, and mark it, so a mistake is loud:

```sh
cd ~/Code/work && agentenv local --no-file work   # every repo, worktree and clone under here
agentenv label ~/Code/work work                    # warn when a non-work profile runs in there
```

Set `"labelMismatch": "block"` under `settings` in `~/.agentenv/config.json` (then run `agentenv rehash`) to refuse to
start instead of warning.

**Shims.** `~/.agentenv/shims/claude` and `shims/codex` are generated POSIX `sh` scripts with everything they need baked
in: the real binary's path, the profiles, the trusted folders and rules. At run time they read the `.agentenv` files
from the current folder up to the first trusted one (as data, at most 10 lines each), and they never call back into
agentenv. They set the folder variable, remove credential variables, and `exec` the real tool. That adds about 1 ms to
a direct call under dash (Linux's `/bin/sh`) and about 2–3 ms on macOS, where `/bin/sh` is bash 3.2.

There is a shim for every supported tool, installed or not: one that isn't installed yet stops with exit 127 and a
clear message, and finds the tool on `PATH` once you install it (run `agentenv rehash` to bake its path in). Every
command that changes the config regenerates the shims, but keeps the binary each shim already runs, so a project's
`PATH` (direnv, mise, asdf, nvm, `node_modules/.bin`) never becomes your global `claude`. Only `agentenv init` and
`agentenv rehash` look the tools up on `PATH` again; they say when the binary changes, and they never pick one inside
a pinned project folder or the folder you run them in.

**The hook** (`~/.agentenv/shell/agentenv.zsh|bash|fish`) is optional. It puts the shims first on `PATH`, makes
`agentenv shell` work, and exports the folder variables in interactive shells for programs that don't go through a shim.
It is a static file: no process starts when your shell does. When you `cd`, it prints the profile you switched to
(`agentenv: work (…)`); set `AGENTENV_QUIET=1` to silence that. In a folder whose profile is unknown, it exports
nothing.

**What a tool gets** (for every profile except `system`):

|                         | Claude Code                                                                                                                                                                  | Codex                                                                                      |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Set                     | `CLAUDE_CONFIG_DIR=<profile>/claude`                                                                                                                                         | `CODEX_HOME=<profile>/codex`                                                               |
| Removed (never blanked) | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, token file descriptors, `CLAUDE_CODE_USE_BEDROCK/VERTEX/MANTLE/…` and the other credential variables | `OPENAI_API_KEY`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN` and the other credential variables |
| Always removed          | `CLAUDE_SECURESTORAGE_CONFIG_DIR`                                                                                                                                            | `CODEX_SQLITE_HOME`                                                                        |
| Kept, but reported      | `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_API_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS` (they send requests, and your sign-in, elsewhere)                                               | `OPENAI_BASE_URL`, `CODEX_AUTHAPI_BASE_URL`                                                |
| Kept                    | `HOME`, `USER`, `PATH` and everything else                                                                                                                                   | same                                                                                       |

The full lists are in `src/tools.ts`; `agentenv explain` shows what applies here.

Using an API key on purpose? Set `"auth": "api-key"` on that tool in `~/.agentenv/config.json`, or list variables in the
profile's `"keepEnv"`, **then run `agentenv rehash`**: the shims and hook have the config baked in, so a hand edit does
nothing for `claude` until then (`current` and `explain` warn when they are out of date). agentenv never stores keys.

New Codex folders get a `config.toml` that keeps the sign-in (and MCP sign-ins) in the folder instead of the shared OS
keyring, and turns off Codex's background daemon. It is written once and is yours to edit.

## Safety

- **Writes.** Only in `~/.agentenv` (or `AGENTENV_ROOT`) and `.agentenv` pin files: the one `agentenv local` writes, and
  the ones `rename` updates (only files that hold nothing but the old name). Never `~/.claude*`, `~/.codex*`, startup
  files, `~/.local/bin`, `.gitignore` or git excludes, or a project's `.claude/`, `CLAUDE.md` or `AGENTS.md`; `local`
  refuses to write a pin inside `~/.claude*`, `~/.codex*`, any `.claude/` or `.codex/` folder, or a profile folder. The
  no-footprint test fingerprints all of those before and after the whole CLI flow (with stand-in tools;
  `AGENTENV_REAL_TOOLS=1` runs it with your real `claude` and `codex`).
- **The tools write too.** Any run of Claude Code or Codex updates files in the folder it runs on (Claude writes
  `.claude.json` and `backups/`, Codex writes `tmp/`), and Claude keeps a few machine-wide files in `~/.claude`.
  `status` runs them on each profile's folders (adopted ones included), `status --system` on your normal setup and
  `adopt --check` on the folders you adopt; each says so.
- **Credentials.** agentenv never signs in or out, never reads `.credentials.json`, `auth.json` or the Keychain, and
  never prints the value of a credential variable. Sign-in state comes from the tools' own status commands.
  `add --copy-from` leaves `apiKeyHelper`, the other credential helpers, forced-login settings and credential variables
  out of the copied `settings.json`, and writes it with mode 0600.
- **`.agentenv` files are data.** One profile name in the first 10 lines, never sourced or executed, and any control
  characters are replaced before agentenv shows a line from one. A file you didn't write (say, in a cloned repo) is
  ignored with a warning until you run `agentenv trust`.
- **Loud failures.** An unknown profile, a missing folder or a tool that isn't installed stops with an error and a fix.
  agentenv never falls back to another account on its own; the one documented exception is a `.agentenv` you haven't
  trusted, which is ignored with a warning (see "Pins are trusted by folder").
- **Removal deletes nothing.** `agentenv remove` unregisters a profile and prints the commands to delete the folders it
  created and their Keychain entries yourself. It never suggests deleting an adopted folder: agentenv didn't create it.
- **No network, no telemetry, no background service.**
- **Undo.** Remove the line from your startup file (or take `~/.agentenv/shims` off `PATH`). Profile folders stay until
  you delete them.

## The Keychain caveat (macOS)

Claude Code names its Keychain entry after the **exact text** of `CLAUDE_CONFIG_DIR`: `Claude Code-credentials-<h>`,
where `<h>` is the first 8 hex characters of the SHA-256 of that string. Consequences:

- Each profile signs in once, and its login is tied to its folder string. agentenv stores that string once and never
  changes it: `rename` changes the name, not the folders (and stores the console folder of an opted-in profile, so it
  doesn't move either).
- The same folder spelled two ways (`/Users/you/.claude-work` and `/Users/you/.claude-work/`, or through a symlink) is two
  different logins over the same files. `adopt` keeps your spelling exactly and warns; `doctor` spots duplicates.
- Your normal login uses the unsuffixed name. That's why the `system` profile **unsets** `CLAUDE_CONFIG_DIR` rather than
  setting it to `~/.claude`, which would pick a different entry.
- Claude never deletes old entries. `agentenv explain claude` shows a profile's entry names (computed, never read), and
  `agentenv remove` prints the `security delete-generic-password` commands for you to run.

Codex is simpler: new profiles keep their sign-in in `CODEX_HOME/auth.json` (file storage). Your normal `~/.codex` keeps
whatever it uses today, including the OS keyring for MCP sign-ins, which is shared by every Codex folder that doesn't
use file storage.

## FAQ

**Does it work in my IDE's terminal, in scripts, in cron, inside agents?** Yes, wherever the shims are first on `PATH`.
An IDE extension started from the Dock may not see your shell's `PATH`; start the IDE from a terminal, or use
`agentenv exec`.

**I have a `claude` alias or function.** Aliases and functions run before `PATH` lookups, so they bypass the shims.
Check with `type claude`.

**I edited `config.json` by hand.** Run `agentenv rehash` afterwards. `agentenv exec` reads the file directly, but the
shims and hook only change when they are regenerated.

**Can I pin my home folder?** `~/.agentenv` is agentenv's own folder, so your home can't hold a pin file. Use
`agentenv global <name>`, or `agentenv local --no-file <name>`.

**What about a repo that ships its own `.agentenv`?** It's ignored, with a one-line warning, until you run
`agentenv trust` there. Names like `work` are common; a cloned repo must not pick one of your accounts.

**I renamed a profile.** `rename` updates every trusted `.agentenv` it finds that holds just the old name; it lists the
others (ones with comments, say) with the command to update each.

**Another tool also calls itself agentenv.** There is an unrelated npm package with an `agentenv` binary that uses
`~/.agentenv/` folders and `.agentenv/` directories. This agentenv touches only what it created, ignores `.agentenv`
directories, and `doctor` warns if another `agentenv` shadows this one on `PATH`.

**Desktop apps (Claude Desktop, ChatGPT/Codex)?** Not yet. Separate app instances per profile are planned for v0.2.

**Windows?** Not yet. The config commands work and `agentenv exec` is experimental; shims and hooks need their own
format (v0.2+).

**Does agentenv switch accounts when one runs low?** No. That's [Handoff](#made-by-the-handoff-team)'s job.

## Library

```ts
import { createProfile, envFor, resolveProfile } from 'agentenv';

const root = '/path/to/your/app/accounts';
await createProfile('work', { root, tools: ['claude', 'codex'] });
const { profile, source } = await resolveProfile(process.cwd(), { root, env: {} });
const { env } = await envFor('work', 'claude', {
  root,
  base: { HOME: '/Users/you', USER: 'you', PATH: '/usr/bin:/bin' },
});
// spawn('/absolute/path/to/claude', args, { env })
```

Everything that touches the disk is async; nothing spawns processes or changes `process.env`. Pass `root` and
`env`/`base` explicitly to keep `~/.agentenv` and `process.env` out of it. `CREDENTIAL_ENV`, `FLAGGED_ENV` and
`ACCOUNT_SELECTOR_ENV` are exported so apps don't keep their own lists. Types ship in `dist/index.d.ts`.

## Made by the Handoff team

agentenv is the account layer of Handoff, an app that runs AI "employees" on several accounts,
extracted as a small tool you can use on its own. Contributions welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).
