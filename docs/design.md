# agentenv design

**Status:** draft 3, 2026-11-25, updated 2026-12-14. agentenv 0.2 keeps its profiles as folders, like rbenv keeps its versions. Where this
document and the code differ, the code and README win.
**Tested against:** Claude Code 2.1.325, codex-cli 0.169.0, Node 24, macOS (Apple Silicon).
Every claim marked _(spike)_ is still untested and must be checked before we rely on it.

agentenv is "rbenv for AI agent accounts". You keep several accounts per tool (Claude personal and work, ChatGPT
personal and work) and pick one per folder or per shell. Your normal setup stays untouched.

```sh
agentenv init                        # root, shims, hook files, and one marked block in your shell's startup file
agentenv add work --label work       # ~/.agentenv/profiles/work/{claude,codex}/
agentenv link side --claude ~/.claude-side   # a folder you already have, linked in place
agentenv global side
cd ~/Code/acme && agentenv local work
agentenv login claude                # Claude's own sign-in, inside the "work" profile
claude                               # runs on the work account
cd ~/Code/side && claude             # runs on the side account, alongside the work one
```

It is a standalone open-source (MIT) CLI that people use on its own, and a small TypeScript library any app can use
(section 10). Nothing in it knows who calls it.

---

## 1. Goals and non-goals

**Goals**

- Choose the account per folder (an approved `.agentenv` file or a folder rule), per shell (`agentenv shell`) or per
  command (`agentenv exec`). Several accounts run at the same time.
- Work like rbenv wherever that ports (section 7's table): profiles are folders, the global profile is a plain file, a
  tool folder kept elsewhere is linked in, aliases, plugins, hooks, `init`.
- Support **Claude Code** and **Codex CLI**. Tool definitions are data (section 6.4).
- **No footprint.** agentenv never writes to `~/.claude`, `~/.claude.json`, `~/.codex`, the PATH configuration, or a
  project's `.claude/`, `CLAUDE.md` or `AGENTS.md`. It writes in its own root, a `.agentenv` file when you ask, and one
  marked block in your shell's startup file (`init`, which `init --remove` takes out).
- **Fast.** No Node on the hot path. Shims and hook files are generated POSIX `sh` that uses builtins only.
- **Explains itself.** `which`, `current`, `explain`, `doctor` and `--debug` say which account a tool will use and why.

**Non-goals**

- agentenv never signs in or out, and never stores, reads, copies, swaps or refreshes credentials. Each tool runs its
  own sign-in.
- It doesn't sync, merge or symlink settings between profiles (an opt-in, one-time copy at `add` is the exception).
- It never falls back to another account by itself, runs no background service, makes no network requests, and has no
  telemetry.
- Quota tracking and switching accounts when one runs low belong to whatever app uses it.
- It doesn't manage tool versions.

---

## 2. The model and the layout

A **profile** is a folder in `profiles/`, the way an rbenv version is a folder in `versions/`. `system` is your normal
setup (no folder variable set), as if agentenv weren't installed.

```text
~/.agentenv/                     AGENTENV_ROOT (0700)
  profile                        the global profile: one name; missing = system            (rbenv: version)
  profiles/                      one folder per profile                                    (rbenv: versions/)
    work/                        made by `agentenv add work`
      claude/                    a real folder: CLAUDE_CONFIG_DIR is <realRoot>/profiles/work/claude
      codex/                     a real folder (config.toml seeded)
      label                      work                                     (optional)
      keep-env                   credential variables let through, one per line (optional)
    side/                        made by `agentenv link side --claude /Users/you/.claude-side`
      claude -> /Users/you/.claude-side          a symlink; its text is what CLAUDE_CONFIG_DIR gets
    w -> work                    an alias
    old/                         a held folder (not a profile)
      held                       new        (the profile that links to these folders; empty: left by `remove`)
      claude/
  trusted                        approved .agentenv files: "<profile> <absolute folder>", one a line
  rules                          folder rules: "<profile> <absolute folder>", one a line
  labels                         folder labels: "<label> <absolute folder>", one a line
  settings/label-mismatch        warn | block | off (missing = warn)
  settings/hand-set              respect | ignore (missing = respect)
  config.json                    a stub: {"version": 2, …} (stops older agentenv versions)
  config-v1.json                 the migration's backup of an old config.json
  bin/agentenv                   the command (a small sh launcher), on PATH through the hook  (rbenv: bin/)
  libexec/agentenv-<version>/    the build it runs (the newest and the one before)
  plugins/, agentenv.d/          plugins and hooks (section 7)
  shims/, shell/, cache/         generated shims and hook files; probe folders
  lock                           held while a change is made
```

- **Names**: 1–64 of `a-z0-9._-`, starting with a letter or digit; `system` is reserved.
- **Entries.** In a profile folder, `claude`, `codex` and `anthropic` are each a real folder (made by `add`) or a symlink
  to a folder elsewhere (made by `link`). No entry: the profile has no folder for that tool. `anthropic` present sets
  `ANTHROPIC_CONFIG_DIR` (Console sign-ins kept apart, _spike_).
- **`label`** holds one name; **`keep-env`** holds variable names, one per line (a key profile lists its tool's
  credential variables there).
- **An alias** is a symlink in `profiles/` whose text is another profile's name (or `<root>/profiles/<name>`), or a held
  folder whose `held` names a profile. It runs as that profile. Any other symlink of a whole profile is broken.
- **A held folder** has a `held` file: it keeps real tool folders that a profile links to (after `rename`) or that
  `remove` left behind (`held` empty). Real folders are held, never moved, because Claude's sign-in is keyed to their
  path (section 9).
- **Root files** are plain text; `#` lines are comments. A bad line stops the command (and `rehash`) with the file and
  line named, never skipped: a skipped rule could pick another account, and a skipped approval would ignore your pin.
- **`config.json`** is a stub in every folder-layout root, so an older agentenv (which reads only version 1) refuses it
  instead of seeing no profiles and running everything as `system`.

---

## 3. How a profile is chosen

The first match wins:

1. `AGENTENV_PROFILE` (from `agentenv shell`, `exec --profile`, or a parent run), except `system` against a hand-set
   folder variable;
2. a hand-set folder variable (`CLAUDE_CONFIG_DIR=… claude`), used as-is, unless `settings/hand-set` says `ignore`;
3. walking up from `AGENTENV_DIR` (relative: from the current folder; not a folder stops with 64) or the current
   folder, physical then as typed: at each folder an **approved** `.agentenv`, then a folder rule;
4. the global profile (`<root>/profile`);
5. `system`.

**Approvals.** An `.agentenv` counts only when its folder and the name it says are in `<root>/trusted`. `agentenv local`
writes the file and its approval line; `agentenv trust` approves a file from elsewhere after showing it; editing the
name makes it unapproved again. An unapproved file is skipped with one line on stderr ("agentenv: ignoring
/x/.agentenv until you approve it: agentenv trust /x") and the walk goes on. A downloaded or cloned file never switches
accounts without you knowing. The file format: the first non-comment line among the first 10, a valid name; a regular
file, not a symlink; a folder named `.agentenv` is skipped silently; a file with no valid name is skipped with one
warning (an env file someone named `.agentenv` mustn't stop `claude`).

**A profile speaks only for the tools it has.** When the profile chosen has no folder for a tool, the choice for that
tool goes on to the next source, as if that profile weren't there. One `.agentenv` names one profile for every tool,
and a Claude-only profile pinned in a folder mustn't stop `codex` there or decide it. `system` speaks for every tool.
`AGENTENV_PROFILE` keeps the first choice, so nested runs (Claude running `codex`) never switch accounts. `exec --profile
<name>` for a tool that profile hasn't got still stops (exit 65): you asked for it by name. An unknown profile stops
(64, with its origin) and a broken entry stops (66): neither is skipped.

**Origins** read like rbenv's: "set by /Users/you/Code/acme/.agentenv", "set by AGENTENV_PROFILE", "set by a folder
rule for /Users/you/work", "set by /Users/you/.agentenv/profile".

**Labels.** A profile's `label` and a folder's label (the nearest one walking up) are compared; a mismatch warns, or
with `settings/label-mismatch` = `block` stops (77) unless `AGENTENV_ALLOW_MISMATCH=1`.

**Folder matching.** A stored folder matches when spelled the same, by its real path, and (on a case-insensitive
volume) ignoring ASCII case. `local` records the real path, the path as given and `$PWD`'s spelling.

---

## 4. Shims

One shim per known tool in `shims/`, compiled from the setup at every change: POSIX `sh`, builtins only (no command
substitution, no external programs, no Node, no call back into agentenv), with the real binary baked in. Baked for each
profile and alias: the exact folder text (section 9), the variables to remove, its label; and the approvals, rules,
folder labels, global profile and settings. At run time a shim reads only `.agentenv` files.

```sh
#!/bin/sh
# Generated by "agentenv rehash" from /Users/you/.agentenv. Do not edit.
# agentenv-version: 0.3.0
# Shim for claude (Claude Code). To stop using agentenv, take /Users/you/.agentenv/shims off your PATH.
real='/opt/homebrew/bin/claude'
…                                   # PATH search if the binary is gone (shims and project folders skipped)
p=${AGENTENV_PROFILE-}; s='AGENTENV_PROFILE'; p0=
case $p in 'outer') p0=$p; p= ;; esac   # a profile with no claude folder doesn't decide claude
…                                   # a hand-set CLAUDE_CONFIG_DIR: exec as-is
…                                   # AGENTENV_DIR, then the walk over approved .agentenv files and rules
case $p in
  'work') export CLAUDE_CONFIG_DIR='/Users/you/.agentenv/profiles/work/claude'; unset ANTHROPIC_API_KEY … ;;
  'side') export CLAUDE_CONFIG_DIR='/Users/you/.claude-side'; unset … ;;
  'bad') printf '…' >&2; exit 66 ;;     # a broken entry
  system) unset CLAUDE_CONFIG_DIR; export AGENTENV_PROFILE="${p0:-system}"; exec "$real" "$@" ;;
  *) printf 'agentenv: unknown profile "%s" (set by %s; …)\n' "$p" "$s" >&2; exit 64 ;;
esac
[ -n "$p0" ] || export AGENTENV_ACTIVE="$p"
export AGENTENV_PROFILE="${p0:-$p}"
exec "$real" "$@"
```

- The marker line and `real='…'` line stay as they are (other programs read them); the second line names the version
  that wrote the file, and an older agentenv never writes over files a newer one made.
- `AGENTENV_DEBUG=1` prints each step on stderr: names and folder paths only, never another variable's value.
- A change that keeps going (any write) keeps each shim's baked binary while it exists; `rehash` and `init` look the
  tools up on PATH again, skipping binaries inside project folders.
- Shims made before an update keep running unchanged (they never read the root) until the next change regenerates them.

---

## 5. The hook and `init`

The hook files (`shell/agentenv.{zsh,bash,fish}`) are generated like the shims. Sourced from your startup file, a hook:

- puts `shims/` and `bin/` first on PATH, and at each prompt moves the shims back to the front if a later startup line
  (an installer's `PATH=~/.local/bin:$PATH`) put a folder before them;
- in interactive shells, exports the folder variables of the current folder's profile (marking its own values with
  `AGENTENV_ACTIVE`, so a value you set by hand is left alone), and unsets those of tools the profile has no folder for;
- defines the `agentenv` shell function: `shell <name>`, `shell -` (back to `AGENTENV_PROFILE_OLD`), `shell --unset`;
  runs `agentenv-sh-<name>` plugins and runs their output in this shell; re-sources itself and `hash -r` after a change;
- completes `agentenv` commands and arguments through `agentenv commands` and `agentenv completions` (on Tab only).

**`agentenv init [<shell>]`** (rbenv 1.3's `init`, with a way back) sets up the root, shims and hook files, then adds
one marked block to your login shell's startup file (`$SHELL`, or the shell named): zsh `${ZDOTDIR:-$HOME}/.zshrc`;
bash, on macOS, the first of `~/.bash_profile`, `~/.bash_login` and `~/.profile` there is (else a new
`~/.bash_profile`: a login shell never reads `~/.bashrc`), and `~/.bashrc` elsewhere; fish
`${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish`.

```sh
# >>> agentenv init >>>
# Added by `agentenv init`. Remove it with: agentenv init --remove
[ -f "$HOME/.agentenv/shell/agentenv.zsh" ] && . "$HOME/.agentenv/shell/agentenv.zsh"
# <<< agentenv init <<<
```

- Idempotent: a file that has the block gets its contents replaced in place when they differ; a file that already loads
  the hook another way (`source …/shell/agentenv.zsh`, `eval "$(agentenv init -)"`) gets nothing.
- No other line changes: the rest of the file stays byte for byte the same; it's written atomically with its mode kept;
  a symlinked file is written at its target.
- Reversible: `agentenv init --remove` takes out the block and nothing else.
- Fallback: another shell, or a file that can't be written (read-only, someone else's): nothing is written, and the line
  to add is printed (and named by `doctor`).
- `init --print` only prints the line; `init - [<shell>]` prints the hook itself, for `eval`.

---

## 6. The environment each tool gets

Rules for every tool and every non-`system` profile:

- **Set** the tool's folder variable to the entry's exact text (section 9), `AGENTENV_PROFILE=<name>`, and
  `AGENTENV_ACTIVE=<name>`, which marks the folder variable as agentenv's: asking for `system` in a nested run then
  takes it out. (Not when a profile was passed over: a nested run of the tool keeps its folder.)
- **Remove** (unset, never blank) the tool's credential variables, unless the profile's `keep-env` lists them. The
  values come from your own environment; agentenv never stores keys.
- **Always remove** the variables that redirect account state: `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `CODEX_SQLITE_HOME`.
- **Keep** `HOME`, `USER`, `PATH`, `TMPDIR` and everything else (`USER` is Claude's Keychain account name).
- **`system`:** unset only what agentenv itself exported; a folder variable you set by hand stays.
- A tool folder that is gone (a real folder deleted, or a link whose folder moved) stops the tool (66); agentenv never
  makes another one by itself.

### 6.1 Claude Code

|                  |                                                                                                     |
| ---------------- | --------------------------------------------------------------------------------------------------- |
| Folder variable  | `CLAUDE_CONFIG_DIR`                                                                                 |
| Opt-in           | `ANTHROPIC_CONFIG_DIR` (the profile's `anthropic` entry)                                            |
| Removed          | its key, token, workload-identity and cloud-provider variables (`tools.ts` keeps the reviewed list) |
| Always removed   | `CLAUDE_SECURESTORAGE_CONFIG_DIR` (undocumented; overrides the Keychain entry, section 9)           |
| Status / sign-in | `claude auth status --json` / `claude auth login`                                                   |

`apiKeyHelper`, or an `env` block in the profile's `settings.json` or a project's `.claude/settings*.json`, can bring a
credential back; `doctor` checks for that, read-only. New folders start empty; `add <name> --copy-from system` copies
`settings.json` (cleaned), `CLAUDE.md`, `commands/`, `skills/` and `agents/` once, never sign-ins or history.

### 6.2 Codex CLI

|                  |                                                                                    |
| ---------------- | ---------------------------------------------------------------------------------- |
| Folder variable  | `CODEX_HOME` (Codex exits if it's missing)                                         |
| Removed          | `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`, `OPENAI_API_KEY` and its identity variables |
| Always removed   | `CODEX_SQLITE_HOME` (would make every profile share one state database)            |
| Status / sign-in | `codex login status` / `codex login`                                               |

New real folders get a `config.toml` keeping sign-ins (and MCP sign-ins) in the folder and the daemon off; linked
folders are never written to, and `doctor` prints the lines to add.

### 6.3 Tool definitions are data

Each tool is a table entry in `tools.ts` (folder variable, folder name, seed files, credential and always-removed
variables, status and sign-in commands, tested version). Adding Gemini CLI or Grok CLI means one more entry and tests.

---

## 7. Commands, and what was ported from rbenv

| rbenv                                                                                       | agentenv                                                                                                             | Verdict                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `versions/<v>/` folders                                                                     | `profiles/<name>/` folders                                                                                           | Port.                                                                                                                                                                                                |
| a version symlinked from elsewhere                                                          | a tool folder linked in (`agentenv link`; `adopt` is another name)                                                   | Adapt: the sign-in is the tool folder, not the profile; the tool runs with the link's text.                                                                                                          |
| an alias, `versions --skip-aliases`                                                         | `profiles/w -> work`; `profiles --skip-aliases`                                                                      | Port.                                                                                                                                                                                                |
| `$RBENV_ROOT/version`                                                                       | `$AGENTENV_ROOT/profile`                                                                                             | Port.                                                                                                                                                                                                |
| `.ruby-version`, any file counts                                                            | `.agentenv`, an approved file counts                                                                                 | Adapt: a downloaded file doesn't switch accounts without you knowing.                                                                                                                                |
| an unknown version stops, "(set by …)"                                                      | an unknown profile stops (64), "(set by …)"                                                                          | Port; never another account.                                                                                                                                                                         |
| `RBENV_VERSION`, `RBENV_ROOT`, `RBENV_DIR`, `RBENV_DEBUG`/`--debug`                         | `AGENTENV_PROFILE`, `AGENTENV_ROOT`, `AGENTENV_DIR`, `AGENTENV_DEBUG`/`--debug`                                      | Port.                                                                                                                                                                                                |
| `RBENV_HOOK_PATH`, `rbenv.d/<cmd>/*.bash`, `hooks <cmd>`                                    | `AGENTENV_HOOK_PATH`, `agentenv.d/<cmd>/*`, plugins' `etc/agentenv.d`, `hooks <cmd>`                                 | Adapt: hooks for `exec` and `rehash` are **run**, never sourced; one can stop the command but not change its variables; none for choosing a profile, so shims, the CLI and the library always agree. |
| plugins (`rbenv-<cmd>`, `sh-` plugins)                                                      | `agentenv-<cmd>` from `plugins/*/bin`, then PATH; `agentenv-sh-<cmd>`                                                | Port. Built-ins win; relative PATH entries and ones in the current folder are skipped.                                                                                                               |
| `global`, `local`, `shell` (`--unset`, `shell -`)                                           | the same                                                                                                             | Port.                                                                                                                                                                                                |
| `version`, `versions [--bare] [--skip-aliases]`                                             | `current`, `profiles [--bare] [--skip-aliases] [--json]` (also `version`, `list`, `versions`)                        | Port.                                                                                                                                                                                                |
| `version-name`, `version-origin`, `version-file`, `version-file-read`, `version-file-write` | `profile-name`, `profile-origin`, `profile-file`, `profile-file-read`, `profile-file-write` (rbenv's names work too) | Port; `profile-file-write` refuses an unknown profile, and its file isn't approved.                                                                                                                  |
| `which`, `whence [--path]`, `exec`, `prefix`, `root`, `shims [--short]`                     | the same (`prefix --tool` gives the exact folder a tool gets)                                                        | Port.                                                                                                                                                                                                |
| `commands [--sh\|--no-sh]`, `completions`, `help [--usage]`, `--version`                    | the same; plugins' `# Summary:`/`# Usage:` and "Provide agentenv completions"                                        | Port.                                                                                                                                                                                                |
| `rehash` (one at a time)                                                                    | `rehash` (`<root>/lock`)                                                                                             | Port; shims compiled, builtins only.                                                                                                                                                                 |
| `init` (edits a startup file), `init -`                                                     | `init [<shell>]` (a marked block), `init --remove`, `init -`, `init --print`                                         | Port, reversible.                                                                                                                                                                                    |
| a checkout's `bin/`, `rbenv-installer`                                                      | `<root>/bin/agentenv` and `libexec/agentenv-<version>/`                                                              | Port (section 11).                                                                                                                                                                                   |
| `install`/`uninstall` (ruby-build), `rm -rf`                                                | `add`, `login`; `remove`                                                                                             | Adapt: `remove` never deletes a folder that holds a sign-in.                                                                                                                                         |
| `ruby-` prefix, `GEM_HOME`, `RBENV_ORIG_PATH`, `RBENV_SHELL`, system hook folders           | none                                                                                                                 | Skip.                                                                                                                                                                                                |
| (none)                                                                                      | `label`, folder rules (`local --no-file`), `status`, `login`, `explain`, `doctor`, `add --copy-from`, `migrate`      | Extras.                                                                                                                                                                                              |
| (none)                                                                                      | `trust [<dir>] [--unset]`                                                                                            | Extra: approve a file from elsewhere once, after seeing it.                                                                                                                                          |

**Changes** (any command or library call that changes something) take `<root>/lock` (made exclusively; a lock older than
a minute whose process is gone is replaced), move an old `config.json` first (section 7.1), make the change, then
regenerate shims and hook files when `shims/` exists. Nothing is written inside a tool folder, real or linked, except
Codex's seed in a folder `add` has just made.

- `add <name>`: real folders; a held folder of that name left by `remove` is reused, with a warning (its sign-in may
  still be in it).
- `link <name> --claude DIR [--codex DIR]`: links, spelled exactly; refuses a missing folder, your normal folder, a
  folder inside the root and a folder another profile uses; warns about a second spelling of the same folder.
- `remove <name>`: deletes its links, `label` and `keep-env`, aliases naming it, its approvals and rules, and the global
  profile if it names it. Its real folders stay (the profile folder becomes held), and the `rm -rf` and Keychain
  commands are printed for you to run.
- `rename <old> <new> [--no-alias]`: never moves a real folder. The new name links to old's real folders and takes its
  links, label, kept variables, rules, approvals and the global profile; the `.agentenv` files agentenv wrote are
  rewritten. The old name stays as another name for the new one (a held folder, or an alias) unless `--no-alias`.
- `global`, `local` (writes the file and its approval; `--no-file` writes a rule), `trust`, `label`, `shell`.

### 7.1 `migrate`: from `config.json` to folders

It runs by itself at the first change; `agentenv migrate [--dry-run]` does it on purpose or shows the plan. Reads never
migrate: an old root is read as it is, read-only, until something changes.

- **Backup first:** `config-v1.json`, the exact bytes (another name if one exists with other bytes).
- **Mapping:** a created folder stays where it is; an adopted folder becomes a link with its stored text; a created
  folder under another name (renamed) becomes a link to it, and its folder is held for the profile; `label`, `keepEnv`
  and `auth: "api-key"` become `label` and `keep-env`; `isolateConsoleProfiles` becomes an `anthropic` entry; `global`,
  `trusted`, `rules`, `labels` and non-default settings become the root files (every approval carried over); a folder
  in `profiles/` no profile used is held, empty; keys this agentenv doesn't know stay only in the backup.
- **Never moves, copies or writes inside a sign-in folder.**
- **All or nothing.** It plans every step first and stops, changing nothing, when a step can't be done safely: a created
  folder spelled differently from where agentenv would spell it now (the root moved), a folder that would be held for
  one profile and be another profile's own, an `anthropic` folder while isolation is off, a broken or newer
  `config.json`. Steps go in `migrate.journal` before they happen; an interrupted run is undone by the next one, which
  starts over. The stub `config.json` is written last; the new layout is read back and must say the same as the old
  file, or every step is undone.
- **Idempotent:** a migrated root has nothing to do. Afterwards an older agentenv refuses the stub ("made by a newer
  agentenv") instead of reading an empty setup.

### 7.2 `exec`, `status`, `login`, `doctor`

- `exec [--profile N] [--] <cmd>`: the same choice as a shim (for a known tool) or every tool of the profile (anything
  else); exit codes and signals pass through; `exec` hooks run just before it execs.
- `status` runs each tool's own status command per profile folder; `login` runs the tool's own sign-in inside one.
- `doctor` checks the install (shims first on PATH, the command, the startup-file block), the environment, each profile
  (broken or relative links, held folders no profile uses, alias loops and chains, two profiles on one folder outside an
  alias, modes, settings that bring a key back), the root files, approvals on the way up, and tool versions. It never
  fixes anything itself and never prints a credential value.

---

## 8. Safety rules

1. **Writes.** agentenv writes only in `AGENTENV_ROOT`, a `.agentenv` file through `local`, and its one marked block in
   your shell's startup file through `init`. It never writes to `~/.claude*`, `~/.codex*`, `launchctl`, `.gitignore` or
   git excludes, a project's `.claude/`, `CLAUDE.md` or `AGENTS.md`, or `~/.local/bin`.
2. **Credentials.** It never reads credential files or the Keychain, and never runs `security`. Sign-in state comes only
   from the tools' own status commands. Values of credential variables are never printed or logged.
3. **Sign-in.** It never signs in or out on its own. `login` starts the tool's own flow when you ask.
4. **`.agentenv` files are data.** They are validated and must be approved. Nothing from a project folder is executed.
5. **Generated shell code** contains only valid names and checked absolute paths, single-quoted.
6. **Folders.** Real folders are mode 0700 and never symlinks inside; a linked folder is an absolute path to a folder,
   used by its text (section 9).
7. **Loud failures.** An unknown profile (64), a profile without a tool asked for by name (65), a missing or broken
   folder (66): agentenv never falls back to another account.
8. **Removal deletes nothing of yours.** `remove` holds real folders and prints the commands; it doesn't run them.
9. **Undo.** `agentenv init --remove`, then delete the root.

---

## 9. The spelling of a linked folder, and Keychain caveats

Claude names its Keychain item from the literal `CLAUDE_CONFIG_DIR` text. So:

- **Writing a link:** the symlink's text is the folder exactly as given (`~` expanded, never resolved or normalized; it
  must be absolute, with no `..`, quote or line break).
- **Reading it:** `readlink`, never `realpath`. That text is the tool's folder variable, byte for byte: in the library,
  baked into the shims and hook files, in `which`, `explain` and `prefix --tool`. The tool never sees the link itself, so
  Claude's refusal of a symlinked `.credentials.json` and Codex's resolving of symlinks don't come into it.
- **A real folder** is spelled `<realRoot>/profiles/<name>/<tool>` (the root with symlinks resolved).
- **Broken:** a link whose text is relative, fails the check, or points at nothing stops the tool (66); `doctor` says
  how to fix it. agentenv never works out another spelling.
- **Moving the root** changes its real folders' spelling (Claude asks you to sign in again there); linked folders don't
  change.

| Fact (verified unless marked)                                                                                                                                                | What agentenv does                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Claude's two Keychain entries per folder are `Claude Code-credentials-<h>` and `Claude Code-<h>`, `h` = the first 8 hex characters of sha256 of the exact folder text (NFC). | Keep one spelling forever; `explain` shows the names, computed, never read. |
| The Keychain account is `$USER` (or `claude-code-user`).                                                                                                                     | Never change `USER`.                                                        |
| `CLAUDE_SECURESTORAGE_CONFIG_DIR` (undocumented) overrides which entry is used.                                                                                              | Always removed; `doctor` flags it.                                          |
| Claude never deletes old entries.                                                                                                                                            | `remove` prints the `security delete-generic-password` commands for you.    |
| Codex's keyring key uses the resolved path.                                                                                                                                  | Seed file storage in new Codex folders.                                     |
| Codex MCP sign-ins default to the shared keyring.                                                                                                                            | Seed `mcp_oauth_credentials_store = "file"`.                                |
| Console sign-ins without an API key are shared by every config folder.                                                                                                       | Opt-in `anthropic` entry _(spike)_; `doctor` notes it.                      |

---

## 10. Library API

`import { … } from "@usehandoff/agentenv"`. Everything that touches the disk is async; nothing spawns processes; nothing mutates
`process.env`. Pass `root` and `env`/`base` explicitly to keep `~/.agentenv` and `process.env` out of it.

- **Reading:** `loadSetup({ root })` reads the layout (or an old `config.json`, read-only) into a `Setup`: profiles
  (each tool's folder as `{ dir, kind: 'real' | 'link', broken? }`, aliases, `label`, `keepEnv`), the global profile,
  approvals, rules, folder labels, settings. `listProfiles(setup, { skipAliases })`, `toolFolder` (the exact text),
  `keepsCredentials`, `namedBy` (everything that names a profile: its entries, Console folder, label, kept variables,
  approvals, rules, aliases, global), `trustedPin`.
- **Choosing and running:** `resolveProfile(dir, { env, root, tool, setup })` (with `passedOver` when a profile had no
  folder for the tool), `envFor(profile, tool, { base, root, setup, announceProfile })`, `planEnv`.
- **Changing** (each under the lock, migrating an old root first, regenerating shims when the root has them):
  `createProfile`, `linkProfile`, `unlinkTool(name, tool, { expect })` (deletes one link, and the profile folder if
  nothing is left, only while it's a link with that text; never a real folder), `removeProfile`, `renameProfile`,
  `pinFolder`, `unpinFolder`, `migrate({ dryRun })`. Each returns what that did (`rehashed`); `rehash: true` makes the
  shims if needed, `false` leaves them to the caller. A binary inside
  the folder the process runs in is never baked into a shim.
- **Installing:** `installCommand({ root, from })` (copies a build folder holding `package.json` and `dist/`; never
  over a newer one or a `bin/agentenv` that isn't its launcher; keeps one previous build), `installedVersion`,
  `rehash({ root, env })` (the shims and hook files, never over a newer version's), `initShell({ home, shell, root,
env })`, `removeShellInit`, `findShellInit`.
- **Lists:** `CREDENTIAL_ENV`, `FLAGGED_ENV`, `ACCOUNT_SELECTOR_ENV`, `AGENTENV_STATE_ENV` (variables that carry
  agentenv's state into a tool: `AGENTENV_PROFILE`, `AGENTENV_ACTIVE`, `AGENTENV_DIR`, `AGENTENV_PROFILE_OLD`) and
  `AGENTENV_CONTROL_ENV` (variables that steer agentenv itself: `AGENTENV_ROOT`, `AGENTENV_HOOK_PATH`,
  `AGENTENV_DEBUG`, `AGENTENV_ALLOW_MISMATCH`, `AGENTENV_QUIET`): an app that runs tools by itself keeps both out of
  the tools' environment.
- **Shim helpers:** `isShim`, `bakedRealPath`, `SHIM_MARKER`, `shimsDir`, for apps that run tools by full path.
- **Errors:** `AgentenvError` with a stable `code` and exit code: `unknown-profile`, `tool-not-in-profile`,
  `missing-folder`, `broken-entry`, `bad-config`, `newer-config`, `folder-in-use`, `system-folder`, `inside-root`,
  `tool-exists`, `exists`, `protected-folder`, `locked`, `migration-stopped`, and others.

---

## 11. Packaging

- **npm:** published as `agentenv` (not yet; `RELEASING.md` has the steps). ESM only, `bin: { "agentenv": "dist/cli.js" }`, zero runtime
  dependencies (Node built-ins only), `engines.node >= 22`.
- **The command in the root:** `installCommand` copies a build to `libexec/agentenv-<version>/` and writes
  `bin/agentenv`, a `sh` launcher that runs it with the first `node` 22 or newer on PATH outside agentenv's folders;
  without one it says "agentenv: its commands need Node.js 22 or newer. Your folders still pick accounts without them."
  and exits 69. The shims and hook need no Node. No admin rights.
- **Homebrew:** a formula for our own tap, made from the npm tarball at each release (`packaging/homebrew/`).
- **Later:** Windows (no shims or links there yet).

---

## 12. Testing

Every test runs in a temp `HOME` and root (`sandbox()` refuses the real home) with fake `claude` and `codex` that print
their argv and environment as JSON, and stand-ins for `security` and `launchctl`.

1. **Unit:** names and paths, pin parsing, env plans, `keychainNames` vectors, the old config parser.
2. **Layout:** each entry kind (real, link, alias by name and by path, held with and without a name, broken: relative,
   dangling, `..`), root files with comments and bad lines, an old `config.json` read with nothing written; link texts
   with a space, NFD and NFC letters, a trailing slash and a symlinked folder in the path coming back unchanged
   (`keychainNames` equal); a real folder under the real root when the root is a symlink.
3. **Choosing,** in Node and in shims under `sh`, `bash`, `zsh` and `dash`: each source, approvals (unapproved skipped
   with the warning, `local`'s file counting at once, `trust`, a changed name), a profile speaking only for its tools,
   nested runs, `AGENTENV_DIR`, `AGENTENV_DEBUG` (no values), unknown 64, broken 66. Static checks: `sh -n`, no `$(` or
   backtick.
4. **Changes:** add, link (each refusal), remove (held, printed commands), rename (real folders stay, the old name
   works), unlink (a real folder and a changed text refused, the lock), namedBy; shims regenerated only when they exist,
   never over a newer version's.
5. **`init`:** each shell and file, appended once, replaced in place, every other byte kept, mode kept, a symlinked
   file, an own line, `--remove`, a read-only file, `--print`.
6. **`install`:** the launcher with a `node` 22, a `node` 20 and none; a newer build kept; one previous build; a
   `bin/agentenv` from elsewhere untouched.
7. **Migration:** each mapping row, each stop case changing nothing, an interruption after each journal step, idempotence,
   the backup's bytes, the stub refused by the old parser, no tool folder changed.
8. **CLI:** each command and alias, help, completions, a plugin and an `sh-` plugin, a hook that stops `exec`.
9. **No footprint (required):** the whole flow from an old setup, with `link`, `migrate`, `rename` and `remove`, changes
   only the root and the `.agentenv` that `local` wrote.
10. **Real tools (opt-in, `AGENTENV_REAL_TOOLS=1`):** status commands against real `claude` and `codex`; never a sign-in.

---

## 13. Open questions and spikes

1. _(spike)_ Does Claude keep Console sign-ins apart with `ANTHROPIC_CONFIG_DIR`?
2. Hooks can stop a command but not change its variables (rbenv's sourced hooks can). Is that enough for plugins?
3. Windows: a shim format, and links (symlinks need privileges there).
4. A whole profile kept outside the root (only tool folders are linked today).
5. Should a `.agentenv` be able to name a profile per tool (today one name speaks for every tool it has)?
6. Two profiles of the same tool on one project (noted 2026-11-17). Example: work starts in a project on a personal
   Claude profile and must move to a work Claude profile, in the same folder. `AGENTENV_PROFILE` and
   `exec --profile` already beat a folder's `.agentenv`, so one after the other may already work. Open: two profiles
   working at the same time in one folder (separate git worktrees or a second clone, each with its own
   `.agentenv`); whether a `.agentenv` should allow more than one profile (a default plus an allowed list); and that
   a conversation can't be resumed across profiles (each keeps its history in its own folder), so whoever takes over
   needs written notes.
