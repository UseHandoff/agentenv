# Contributing

Thanks for helping. agentenv is small on purpose; keep changes focused and well-tested.

## Setup

Requires Node 22 or newer. `pnpm` is managed through Corepack, so nothing needs to be installed globally:

```sh
corepack pnpm install
corepack pnpm check        # typecheck, lint, format check, and tests
corepack pnpm build        # compile to dist/
```

To install your local build globally as `agentenv`:

```sh
corepack pnpm build
npm install -g .
```

## Testing

- **Standard suite:** `corepack pnpm check` runs TypeScript typechecking, ESLint, Prettier (`--check`), and Vitest.
  `corepack pnpm test` automatically builds `dist/` first (`test/global-setup.ts`), since CLI tests execute the built
  binary.
- **Formatting:** Run `corepack pnpm format` to auto-format with Prettier.
- **Real-tool tests (opt-in):** Run `AGENTENV_REAL_TOOLS=1 corepack pnpm test` to test against your installed `claude`
  and `codex` binaries inside a temporary `HOME` (never signed in). This includes the real-tool no-footprint check and a
  scan for unreviewed credential env vars (`test/helpers/reviewed-env.ts`).
- **End-to-end smoke test:** Run `corepack pnpm build && corepack pnpm smoke` to exercise the built CLI with your real
  tools in a throwaway `HOME`.
- **Fish shell hook:** Fish hook tests skip automatically if `fish` is not installed locally; CI installs `zsh`, `fish`,
  and `dash` on Linux and runs them there. The fish hook remains experimental while it does less than zsh/bash (it does
  not re-prepend shims to `PATH` on each prompt or run `agentenv-sh-` plugins).

## Project layout

- `src/` — core library (`setup.ts`, `resolve.ts`, `env.ts`, `profiles.ts`, `local.ts`, `doctor.ts`, `tools.ts`, etc.)
- `src/commands/` — CLI subcommands
- `src/gen/` — POSIX shim and shell hook generators (`zsh`, `bash`, `fish`)
- `test/` — unit, CLI, shim, hook, and safety tests (`test/helpers/sandbox.ts` for isolated test homes)
- `scripts/` — build helpers, Homebrew formula generator, and smoke test
- `packaging/homebrew/` — Homebrew formula template
- `docs/design.md` — architecture, security model, and library API design

## Rules that keep agentenv safe

- **No footprint.** Nothing may write outside the agentenv root, except `.agentenv` files (`local`, `rename`,
  `profile-file-write`) and the one marked block `init` adds to a shell startup file (and `init --remove` removes).
  Never touch `~/.claude*`, `~/.codex*`, or a project's agent files. `test/no-footprint.test.ts` must pass.
- **Never handle credentials.** No reading credential files or the Keychain, no signing in, and no printing values of
  credential variables (names only).
- **Tests never use your real `HOME`.** Always use the `sandbox()` helper in `test/helpers/sandbox.ts`: it constructs an
  allow-listed environment and refuses to run against the real home folder.
- **Shims use shell builtins only.** No `$(…)`, backticks, or external commands in generated shims (arithmetic `$((…))`
  is a builtin and fine); the shim tests enforce this.
- **A new tool is data.** Add an entry to `src/tools.ts` (`ToolDef`) plus tests rather than branching tool-specific
  logic elsewhere.
- **One regeneration per change.** Library write functions regenerate shims under the same root lock. CLI commands pass
  `changeOptions(ctx)` and print the `rehashed` result via `reportRehash`.
- **Stay standalone.** agentenv has no knowledge of specific apps that embed it (`test/agnostic.test.ts`).

## Pull requests

Describe what changed and how you tested it. Run `corepack pnpm check` before opening a PR; CI runs the full check on
Linux, macOS, and Windows (shim and hook tests skip on Windows, which is not yet supported).

By contributing, you agree that your work is released under the MIT license.

- Releases: [RELEASING.md](RELEASING.md)
- Security reports: [SECURITY.md](SECURITY.md)
