# agentenv

[![CI](https://github.com/UseHandoff/agentenv/actions/workflows/ci.yml/badge.svg)](https://github.com/UseHandoff/agentenv/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@usehandoff/agentenv)](https://www.npmjs.com/package/@usehandoff/agentenv)

**Switch between Claude Code and Codex CLI accounts automatically, per folder or per shell**—without touching
`~/.claude` or `~/.codex`.

```sh
cd ~/work/acme && claude      # work account
cd ~/side-project && claude   # personal account, at the same time
```

- **Profiles are plain folders** in `~/.agentenv/profiles/`. Existing sign-in folders (`~/.claude-work`) are symlinked
  in place, never moved. Your normal setup stays `system`.
- **Zero footprint on your tools.** Never edits `~/.claude`, `~/.claude.json`, `~/.codex`, or project `.claude/`,
  `CLAUDE.md`, and `AGENTS.md` files.
- **No surprise logins.** Strips API-key and cloud-provider env vars that would silently override your chosen account,
  ignores untrusted `.agentenv` files in cloned repos, and includes `agentenv doctor` to catch leaks.
- **Fast, zero-overhead shims.** Tiny POSIX `sh` scripts using shell builtins only—no Node on the hot path. Works in
  terminals, IDEs, scripts, and sub-agents.
- **Never touches credentials.** Each tool handles its own sign-in; agentenv only points it at the right folder.

Supports **Claude Code** and **Codex CLI** on macOS and Linux (zsh and bash; fish is experimental). Requires Node 22+
for the `agentenv` CLI (shims require no Node). MIT licensed.

## Install

```sh
npm install -g @usehandoff/agentenv
# or
brew install usehandoff/tap/agentenv
# or, with mise
mise use -g npm:@usehandoff/agentenv
```

## Quick start

Suppose you have two Claude accounts: a personal account (`you@example.com`) and a work account (`you@example.work`).
Normally, Claude Code stores a single login in `~/.claude` (and Codex in `~/.codex`), so switching between personal and
work projects means signing out and back in—and you can't run both at once.

**How agentenv solves it:** Your existing `~/.claude` stays untouched as the **`system`** profile (already signed into
`you@example.com`). You create a separate `work` profile with its own isolated folder under `~/.agentenv/profiles/work/`
and pin your work project to it. Whenever you run `claude` (or `codex`), a lightweight shim checks which folder you're
in and points the tool at the right config folder—no signing out, and both accounts can run side by side in separate
terminals.

### 1. Initialize your shell (once)

```sh
agentenv init
```

Open a new terminal so the shims are on your `PATH`. (`agentenv init --print` previews the one block it adds to your
shell startup file; `agentenv init --remove` takes it back out.)

### 2. Create a `work` profile

Your normal `~/.claude` stays untouched as `system` (`you@example.com`). Create a new profile for your work account:

```sh
agentenv add work --copy-from system
```

This creates an isolated folder (`~/.agentenv/profiles/work/`) and copies your settings, commands, and skills from
`system`—**never** your login. _(Omit `--copy-from system` if you want a completely blank profile.)_

### 3. Pin your work project and sign in once

```sh
cd ~/Code/work-project
agentenv local work
claude
```

`agentenv local work` pins this folder to the `work` profile. Because `work` has no login yet, Claude asks you to sign
in—log in with `you@example.work`.

_(Tip: if all your work repos live under one folder like `~/Code/work/`, run `cd ~/Code/work && agentenv local --no-file work` once to cover every repo inside it without adding `.agentenv` files to any repo.)_

### 4. Use your personal project

```sh
cd ~/Code/personal-project
claude
```

Outside pinned folders, agentenv uses `system`—your existing `~/.claude` already signed into `you@example.com`. If you
want to pin your personal project explicitly (or prefer a separate `personal` profile instead of `system`), run
`agentenv local system`, or create a `personal` profile the same way (`agentenv add personal && agentenv local personal`).

You can now run `claude` in `~/Code/work-project` (`you@example.work`) and `~/Code/personal-project`
(`you@example.com`) at the same time in separate terminals. Run `agentenv current` anytime to see which profile is
active and why.

> **Already using `CLAUDE_CONFIG_DIR`?** If you already keep a separate folder like `~/.claude-work`, skip step 2 and
> link it in place instead of signing in again:
>
> ```sh
> agentenv link work --claude ~/.claude-work --codex ~/.codex-work
> ```
>
> `link` (alias: `adopt`) symlinks the exact path you pass so Claude's macOS Keychain login keeps matching. Your normal
> `~/.claude` and `~/.codex` are already `system` and don't need linking.

## Commands

### Manage profiles

```sh
agentenv add personal --label personal --copy-from system  # copy settings/commands/skills once (never logins)
agentenv link work --claude ~/.claude-work                 # link an existing tool folder without moving it
agentenv profiles                                          # list profiles and aliases (* = active, with source)
agentenv rename old new                                    # rename without moving folders (old name stays an alias)
agentenv remove work                                       # detach profile (keeps folders on disk, prints rm commands)
agentenv login codex                                       # run a tool's own sign-in inside the active profile
```

### Choose a profile

```sh
agentenv local work                    # pin this folder via an approved .agentenv file
agentenv local --no-file work          # pin this folder via a folder rule (no file added)
agentenv global personal               # default profile outside pinned folders (default: system)
agentenv shell work                    # override for this shell only (agentenv shell - resets)
agentenv exec --profile work -- codex  # run one command under a specific profile
agentenv trust                         # review and approve a .agentenv file from a cloned repo
agentenv label ~/Code/side personal    # warn if a work profile is used inside ~/Code/side
```

### Inspect & troubleshoot

```sh
agentenv current                       # active profile and where it was set
agentenv status                        # signed-in/out status per profile, from the tools themselves
agentenv explain claude                # binary, profile, env vars set/removed, and macOS Keychain names
agentenv which claude                  # real binary the shim runs
agentenv prefix work --tool claude     # exact folder passed to claude for a profile
agentenv doctor                        # check for leaks or misconfigurations, with fixes to run
agentenv rehash                        # regenerate shims after hand-editing ~/.agentenv
agentenv --debug current               # trace profile resolution (also AGENTENV_DEBUG=1 for shims)
```

**Coming from rbenv?** `version`/`versions`, `version-name`, `version-origin`, `version-file`, `whence`, `root`,
`shims`, `commands`, `completions`, `hooks`, `help --usage`, plugins (`agentenv-<name>` in
`~/.agentenv/plugins/<plugin>/bin` or on `PATH`), and `AGENTENV_DIR` all work as expected.

## How it works

```text
~/.agentenv/
  profile                  the global profile (one name; missing = system)
  profiles/work/claude/    a real folder
  profiles/side/claude ->  /Users/you/.claude-side   (a link: its text is what CLAUDE_CONFIG_DIR gets)
  profiles/w -> work       an alias for work
  trusted, rules, labels   approved .agentenv files, folder rules, folder labels: "<name> <folder>", one per line
  shims/, shell/           generated shims and shell hook files
```

Each shim picks a profile in this order:

1. `AGENTENV_PROFILE` (set by `agentenv shell` or `agentenv exec`)
2. A tool folder variable you set by hand (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`)
3. The nearest approved `.agentenv` file or folder rule walking up from the current directory
4. The global profile (`~/.agentenv/profile`)
5. `system` (your normal setup)

**Profiles only speak for the tools they have:** pinning a Claude-only profile in a folder lets `codex` fall through to
the next rule in the list. The shim then sets `CLAUDE_CONFIG_DIR` or `CODEX_HOME`, strips conflicting credential
variables, and `exec`s the real binary. Unknown profiles (exit 64) and missing/broken folders (exit 66) fail closed—
agentenv never silently falls back to another account.

Every change acquires a lock, regenerates shims automatically, and never writes inside a tool folder.

## Safety

- **Writes.** Only inside `~/.agentenv` (or `AGENTENV_ROOT`), `.agentenv` pin files (`local` and `rename`), and one
  marked block in your shell startup file (`init`). Never touches `~/.claude*`, `~/.codex*`, `~/.local/bin`,
  `.gitignore`, git excludes, or a project's `.claude/`, `CLAUDE.md`, or `AGENTS.md`.
- **Tool writes.** Claude Code and Codex still write to whichever folder they run with, and Claude keeps a few
  machine-wide files in `~/.claude` (`agentenv status` notes this).
- **Credentials.** Never signs in or out, never reads `.credentials.json`, `auth.json`, or the Keychain, and never
  prints the value of a credential variable.
- **`.agentenv` files are data.** One profile name in the first 10 lines—never sourced or executed. Files you didn't
  write (such as in a cloned repo) are ignored with a warning until you run `agentenv trust`.
- **Hooks and plugins** are executables you place in `~/.agentenv`; hooks run before `exec` and after `rehash` and can
  abort a command, but cannot alter its environment.
- **No network, no telemetry, no background daemon.**
- **Uninstall.** Run `agentenv init --remove`, then delete `~/.agentenv` (any logins stored in its real profile folders
  are deleted with it).

## The Keychain caveat (macOS)

Claude Code keys its macOS Keychain entry to the **exact text** of `CLAUDE_CONFIG_DIR`. To prevent surprise logouts,
agentenv keeps one spelling per folder forever: linked folders use the symlink target verbatim (never resolved), real
folders use their path under `~/.agentenv`, and `rename` never moves a folder on disk.

Because your normal login uses the unsuffixed Keychain entry, `system` unsets `CLAUDE_CONFIG_DIR`. Moving `~/.agentenv`
changes the spelling of its real folders and requires signing in again (linked folders are unaffected).
`agentenv explain claude` displays the computed Keychain entry names (never reads them), and `agentenv remove` prints
the `security delete-generic-password` commands if you want to clean them up yourself.

## FAQ

**Why not just use `direnv` or shell aliases?** Shell aliases don't work in IDEs, scripts, or sub-agents and don't
switch automatically by folder. `direnv` executes arbitrary shell code per repo (interactive shells only), doesn't strip
conflicting `ANTHROPIC_API_KEY`, Bedrock/Vertex, or `OPENAI_API_KEY` env vars that silently override your chosen
account, and doesn't guard macOS Keychain path spelling. `agentenv` keeps `.agentenv` as plain data (requiring explicit
`agentenv trust` for cloned repos) and includes `doctor`, `explain`, and `status`.

**Does it work in IDEs, scripts, cron, and sub-agents?** Yes—anywhere `~/.agentenv/shims` is first on `PATH`.

**Which shell startup file does `agentenv init` edit?** `~/.zshrc` for zsh, `~/.config/fish/config.fish` for fish, and
for bash: `~/.bashrc` on Linux, or the first existing file among `~/.bash_profile`, `~/.bash_login`, and `~/.profile` on
macOS (creating `~/.bash_profile` if none exist). Nothing outside the marked block changes.

**My `claude` alias or shell function is overriding the shim.** Shell aliases and functions run before `PATH` lookups;
check with `type claude`.

**Can I pin my home folder?** `~/.agentenv` is agentenv's own directory, so your home folder can't hold a `.agentenv`
pin file. Use `agentenv global <name>` or `agentenv local --no-file <name>` instead.

**Does every `claude` / `codex` run start Node.js?** No. Only the `agentenv` CLI requires Node 22+. The generated shims
and shell hook use POSIX shell builtins only, so there is no Node startup overhead.

**Windows?** Not supported yet—shims and symlinks require a Windows-specific format.

## Library

agentenv also exports an async TypeScript/JavaScript API for tools and apps that manage profiles programmatically:

```ts
import { envFor, linkProfile, loadSetup, pinFolder, resolveProfile, toolFolder } from '@usehandoff/agentenv';

const root = '/Users/you/.agentenv';
await linkProfile('side', { claude: '/Users/you/.claude-side' }, { root });
await pinFolder('/Users/you/Code/side', 'side', { root });
const setup = await loadSetup({ root });
const { profile } = await resolveProfile('/Users/you/Code/side', { root, setup, env: {}, tool: 'claude' });
const { env } = await envFor(profile, 'claude', { root, setup, base: { HOME: '/Users/you', PATH: '/usr/bin:/bin' } });
// spawn('/absolute/path/to/claude', args, { env })   toolFolder(setup, 'side', 'claude').dir is the exact text
```

All disk operations are async, nothing spawns processes or mutates `process.env`, and every write takes the root lock.
Also exported: `unlinkTool`, `namedBy`, `removeProfile`, `renameProfile`, `migrate`, `installCommand` (installs the CLI
into `~/.agentenv/bin/agentenv`), `initShell`, and `removeShellInit`. See [docs/design.md](docs/design.md) section 10
for the full API reference.

## Contributing & security

- Want to build from source, run the test suite, or open a pull request? See [CONTRIBUTING.md](CONTRIBUTING.md).
- Found a security issue or account-isolation bug? Please report it privately per [SECURITY.md](SECURITY.md).
