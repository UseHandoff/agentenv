# agentenv

**rbenv for AI agent accounts.** Keep your personal and work Claude Code and Codex logins apart, per folder or per
shell, without touching `~/.claude` or `~/.codex`.

```sh
cd ~/work/acme && claude      # work account
cd ~/side-project && claude   # personal account, at the same time
```

- **Profiles are folders.** Like rbenv's `~/.rbenv/versions/`, each profile is a folder in `~/.agentenv/profiles/`. A
  sign-in you already keep elsewhere (`~/.claude-work`) is linked in, never moved. Your normal setup is the `system`
  profile.
- **Your setup stays yours.** agentenv never edits `~/.claude`, `~/.claude.json`, `~/.codex` or your projects'
  `.claude/`, `CLAUDE.md` and `AGENTS.md`. The one line it adds to your shell's startup file is a marked block that
  `agentenv init --remove` takes out again.
- **No surprise logins.** It removes API-key and cloud-provider variables that would silently override the account you
  picked, ignores a `.agentenv` file you haven't approved (a cloned repo can't switch your account), and
  `agentenv doctor` finds the ways logins leak between accounts.
- **Fast and boring.** Shims are tiny `sh` scripts that use shell builtins only: no Node on the hot path. They work in
  terminals, IDEs, scripts and agents that start other agents.
- **Never touches credentials.** Each tool signs itself in; agentenv just points it at the right folder.
- **A library too.** Read your setup, link a folder, pin a folder, and get the environment a tool should run with.

Supports **Claude Code** (tested with 2.1.325) and **Codex CLI** (tested with 0.169.0). Tested on macOS and Linux with
zsh and bash. The fish hook is **experimental**. Node 22 or newer for the `agentenv` command (the shims need none).
MIT licensed. Status: v0.2, early.

## Install

agentenv is not on npm yet. From the source folder:

```sh
corepack pnpm install
corepack pnpm build
npm install -g .
```

Or put a build in agentenv's own folder (like a basic rbenv checkout): an app or script can call the library's
`installCommand({ from: '<a folder with package.json and dist/>' })`, which writes `~/.agentenv/bin/agentenv`; the hook
puts that folder on `PATH`.

## Quick start

```sh
agentenv init                     # once: ~/.agentenv, the shims, and agentenv's block in your shell's startup file
```

`init` adds one marked block to `~/.zshrc` (zsh), `~/.config/fish/config.fish` (fish) or bash's startup file, then you
open a new terminal. For bash that is `~/.bashrc` on Linux; on macOS, the first of `~/.bash_profile`, `~/.bash_login`
and `~/.profile` there is, else a new `~/.bash_profile`. Nothing else in the file changes.
`agentenv init --print` only prints the line; `agentenv init --remove` takes the block out.

```sh
cd ~/Code/acme
agentenv add work && agentenv local work && claude
```

That creates a `work` profile (`~/.agentenv/profiles/work/claude` and `codex`), pins this folder to it (a `.agentenv`
file, approved), and starts Claude Code on it. The folder is new, so Claude's onboarding runs once and you sign in with
the work account. Everywhere else, `claude` keeps using your normal login.

Already juggling accounts with your own folders (`CLAUDE_CONFIG_DIR=~/.claude-work claude`)? Link them in, so your
existing logins keep working:

```sh
agentenv link work --claude ~/.claude-work --codex ~/.codex-work --label work
```

`~/.agentenv/profiles/work/claude` becomes a symlink whose text is exactly what you typed (with `~` expanded): the tool
runs with that text, so Claude's sign-in, which is keyed to it, still matches. `link` refuses your normal `~/.claude` and
`~/.codex` (those already are `system`). `adopt` is another name for `link`.

More:

```sh
agentenv add personal --label personal --copy-from system   # copy your settings, commands and skills once (never logins)
agentenv global personal               # the profile outside pinned folders (otherwise: system, your normal setup)
agentenv login codex                   # Codex's own sign-in, inside the profile for this folder
agentenv local --no-file work          # pin a folder without adding a file to it (a folder rule)
agentenv trust                         # approve a .agentenv you got from elsewhere, after seeing it
agentenv label ~/Code/side personal    # warn if a work profile is ever used in there
agentenv shell work                    # this shell only; agentenv shell - goes back
agentenv exec --profile work -- codex  # one command
agentenv profiles                      # profiles and other names (* = current, with where it was set)
agentenv current                       # work (set by /Users/you/Code/acme/.agentenv)
agentenv which claude                  # the binary the claude shim runs, like rbenv which
agentenv prefix work --tool claude     # the exact folder claude gets in work
agentenv explain claude                # binary, profile and why, variables set and removed, Keychain names
agentenv status                        # signed in or out, per profile, from the tools themselves
agentenv doctor                        # leaks and misconfigurations, with fixes for you to run
agentenv --debug current               # each step of the decision (also: AGENTENV_DEBUG=1 for shims)
```

Coming from rbenv: `version`/`versions` work, as do `version-name`, `version-origin`, `version-file`, `whence`, `root`,
`shims`, `commands`, `completions`, `hooks`, `help --usage`, plugins (`agentenv-<name>` in
`~/.agentenv/plugins/<plugin>/bin` or on `PATH`) and `AGENTENV_DIR`.

## How it works

```text
~/.agentenv/
  profile                  the global profile (one name; missing = system)
  profiles/work/claude/    a real folder
  profiles/side/claude ->  /Users/you/.claude-side   (a link: its text is what CLAUDE_CONFIG_DIR gets)
  profiles/w -> work       another name for work
  trusted, rules, labels   approved .agentenv files, folder rules, folder labels: "<name> <folder>", one a line
  shims/, shell/           generated shims and hook files
  bin/, libexec/           the agentenv command, when installed there
```

A shim picks the profile in this order: `AGENTENV_PROFILE`, a folder variable you set by hand, the nearest approved
`.agentenv` or folder rule walking up, the global profile, `system`. **A profile speaks only for the tools it has:** pin a
Claude-only profile in a folder and `codex` there goes on to the next source (a parent's pin or rule, the global
profile, `system`). The shim then sets `CLAUDE_CONFIG_DIR` (or `CODEX_HOME`), removes credential variables the profile
doesn't keep, and execs the real binary. An unknown profile stops (exit 64), a missing or broken folder stops (66):
agentenv never falls back to another account.

Every change takes a lock, regenerates the shims, and never writes inside a tool folder. `remove` keeps a profile's real
folders on disk (held, with their sign-in) and prints the commands to delete them yourself; `rename` never moves a
folder, and the old name keeps working.

### Coming from agentenv 0.1 (`config.json`)

Your old setup keeps working as it is and moves to folders at its first change (any command that changes something,
or a library write). `agentenv migrate --dry-run` shows the plan first; `agentenv migrate` does it now. It keeps a
backup (`config-v1.json`, the exact bytes), carries every approval over, links each folder you adopted with its exact
spelling, never moves or writes inside a sign-in folder, and changes nothing if any step can't be done safely. An older
agentenv then refuses the folder (it says "made by a newer agentenv") until you update it.

## Safety

- **Writes.** Only in `~/.agentenv` (or `AGENTENV_ROOT`), `.agentenv` files (the one `agentenv local` writes, and the
  ones `rename` updates), and agentenv's one marked block in your shell's startup file (`init`). Never `~/.claude*`,
  `~/.codex*`, `~/.local/bin`, `.gitignore` or git excludes, or a project's `.claude/`, `CLAUDE.md` or `AGENTS.md`.
- **The tools write too.** Any run of Claude Code or Codex updates files in the folder it runs on, and Claude keeps a
  few machine-wide files in `~/.claude`. `status` says so.
- **Credentials.** agentenv never signs in or out, never reads `.credentials.json`, `auth.json` or the Keychain, and
  never prints the value of a credential variable.
- **`.agentenv` files are data.** One profile name in the first 10 lines, never sourced or executed. A file you didn't
  write (say, in a cloned repo) is ignored with a warning until you run `agentenv trust`.
- **Hooks and plugins** are programs you put in `~/.agentenv`: hooks run (never sourced) before `exec` and after
  `rehash`, and can stop the command but not change its variables.
- **No network, no telemetry, no background service.**
- **Undo.** `agentenv init --remove`, then delete `~/.agentenv` (sign-ins in its real folders go with it).

## The Keychain caveat (macOS)

Claude Code names its Keychain entry after the **exact text** of `CLAUDE_CONFIG_DIR`. So agentenv keeps one spelling per
folder forever: a linked folder is used by the link's text (never resolved), a real folder by its path in the root, and
`rename` never moves one. The same folder spelled two ways is two different logins over the same files (`link` warns,
`doctor` spots it). Your normal login uses the unsuffixed name, which is why `system` **unsets** `CLAUDE_CONFIG_DIR`.
Claude never deletes old entries: `agentenv explain claude` shows a profile's entry names (computed, never read), and
`agentenv remove` prints the `security delete-generic-password` commands for you to run. Moving `~/.agentenv` changes
its real folders' spelling, so Claude asks you to sign in again there (linked folders aren't affected).

Found a way around any of this? See [SECURITY.md](SECURITY.md).

## FAQ

**Does it work in my IDE's terminal, in scripts, in cron, inside agents?** Yes, wherever the shims are first on `PATH`.

**I have a `claude` alias or function.** Aliases and functions run before `PATH` lookups, so they bypass the shims.
Check with `type claude`.

**I edited a file in `~/.agentenv` by hand.** Run `agentenv rehash` afterwards: the shims only change when they are
regenerated. A bad line stops agentenv with the file and line named.

**Can I pin my home folder?** `~/.agentenv` is agentenv's own folder, so your home can't hold a pin file. Use
`agentenv global <name>`, or `agentenv local --no-file <name>`.

**Typing `agentenv` says it needs Node.js 22.** The command needs Node; the shims and the hook don't, so your folders
still pick the right account.

**Windows?** Not yet: shims and links need their own format there.

## Library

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

Everything that touches the disk is async; nothing spawns processes or changes `process.env`. Every write holds the
root's lock and moves an old setup to folders first. `unlinkTool`, `namedBy`, `removeProfile`, `renameProfile`,
`migrate`, `installCommand`, `initShell` and `removeShellInit` are there too; see `docs/design.md` section 10.
