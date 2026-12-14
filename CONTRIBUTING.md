# Contributing

Thanks for helping. agentenv is small on purpose; keep changes focused.

## Setup

Node 22 or newer. pnpm comes through Corepack, so nothing is
installed globally:

```sh
corepack pnpm install
corepack pnpm check        # typecheck, lint, format check, tests
corepack pnpm build        # dist/
```

`corepack pnpm test` builds `dist/` first (tests run the built CLI as a process). Opt in to the tests that run your real
`claude` and `codex` (in a temp HOME, never signed in) with `AGENTENV_REAL_TOOLS=1 corepack pnpm test`: they include the
no-footprint check with the real tools and a scan of the installed binaries for credential variables nobody reviewed
yet (`test/helpers/reviewed-env.ts`). `corepack pnpm smoke` runs the built CLI end to end with your real tools in a
throwaway HOME (build first).

The fish hook needs `fish` to be tested: its tests are skipped without it. CI installs zsh, fish and dash on Linux and
runs them there. The fish hook stays experimental while it does less than the zsh and bash ones (it doesn't move the
shims back to the front of PATH at each prompt, or run `agentenv-sh-` plugins).

## Rules that keep agentenv safe

- **No footprint.** Nothing may write outside the agentenv root, except `.agentenv` files (`local`, `rename`,
  `profile-file-write`) and the one marked block `init` adds to your shell's startup file (and `init --remove` takes
  out). Never touch `~/.claude*`, `~/.codex*` or a project's agent files. `test/no-footprint.test.ts` must pass.
- **Never handle credentials.** No reading credential files or the Keychain, no signing in, no printing values of
  credential variables (names only).
- **Tests never use your real HOME.** Use the `sandbox()` helper: it builds the environment from an allow-list and
  refuses to run with the real home folder.
- **Shims use shell builtins only.** No `$(…)`, backticks or external commands in generated shims; the tests check.
  (Arithmetic `$((…))` is a builtin and fine.)
- **A new tool is data.** Add an entry to `src/tools.ts` (see `ToolDef`) plus tests, not new logic.

- **One regeneration per change.** A command that changes the setup passes `rehash: false` to the library call and
  regenerates the shims once itself, so the folder it runs in is known and a project's own binary is never baked in.

## Pull requests

Describe what changed and how you tested it. Run `corepack pnpm check` first; CI runs it on Linux and macOS (and on
Windows, where the shim and hook tests skip themselves: those are not supported there yet).
By contributing you agree that your work is released under the MIT license.

Releases: see `RELEASING.md`. Security reports: see `SECURITY.md`.
