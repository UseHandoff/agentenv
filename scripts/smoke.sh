#!/bin/sh
# End-to-end smoke test of the built CLI with your real `claude` and `codex`, in a throwaway HOME.
# Never signs in, never uses your real HOME. Claude's Keychain lookups go to a stand-in `security`
# that answers "not found". Run `corepack pnpm build` first. Usage: sh scripts/smoke.sh
set -u
repo=$(cd "$(dirname "$0")/.." && pwd -P)
node=$(command -v node) || { echo "node not found" >&2; exit 1; }
T=$(mktemp -d "${TMPDIR:-/tmp}/agentenv-smoke.XXXXXX") && T=$(cd "$T" && pwd -P)
trap 'rm -rf "$T"' EXIT
case "$T/home" in "$HOME" | "$HOME"/) echo "refusing: temp HOME equals the real HOME" >&2; exit 1 ;; esac
mkdir -p "$T/home/Code/acme" "$T/bin" "$T/stub-bin" "$T/tmp"
# The real tools: not the shims of an agentenv you already use, which the test would see as "not installed".
real_path=$(printf '%s' "$PATH" | tr ':' '\n' | grep -v '/\.agentenv/shims/*$' | paste -sd: -)
for tool in claude codex; do
  p=$(PATH=$real_path command -v "$tool") && ln -s "$p" "$T/bin/$tool" || echo "note: $tool is not installed; skipping it"
done
printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$node" "$repo/dist/cli.js" > "$T/bin/agentenv"
printf '#!/bin/sh\nprintf "%%s\\n" "$*" >> "%s/security.log"\necho "security: The specified item could not be found in the keychain." >&2\nexit 44\n' "$T" > "$T/stub-bin/security"
chmod +x "$T/bin/agentenv" "$T/stub-bin/security"

fail=0
run() {
  dir=$1
  shift
  echo "\$ (cd ~${dir#"$T/home"}) $*"
  (cd "$dir" && env -i HOME="$T/home" USER=smoke LOGNAME=smoke TMPDIR="$T/tmp" LANG=C DISABLE_AUTOUPDATER=1 \
    PATH="$T/stub-bin:$T/home/.agentenv/shims:$T/bin:/usr/bin:/bin" "$@")
  code=$?
  echo "[exit $code]"
  echo
  return $code
}
must() { run "$@" || fail=1; }

acme="$T/home/Code/acme"
must "$T/home" agentenv init
must "$T/home" agentenv add work --label work
must "$T/home" agentenv add personal --label personal
must "$acme" agentenv local work
must "$acme" agentenv list
must "$acme" agentenv current
must "$acme" agentenv which
must "$acme" agentenv explain
must "$T/home" agentenv rehash
[ -e "$T/bin/claude" ] && must "$acme" claude --version
[ -e "$T/bin/claude" ] && must "$acme" agentenv exec claude --version
[ -e "$T/bin/codex" ] && must "$acme" agentenv exec codex --version
must "$acme" agentenv status
run "$acme" agentenv doctor || [ $? -eq 1 ] || fail=1

echo "Keychain lookups Claude made (stand-in security):"
cat "$T/security.log" 2>/dev/null || echo "(none)"
if grep -Eq -- '-s Claude Code(-credentials)?$' "$T/security.log" 2>/dev/null; then
  echo "FAIL: a profile asked for your normal (unsuffixed) Claude login"
  fail=1
fi
echo
echo "Files written outside the agentenv root (expected: ./Code/acme/.agentenv only):"
outside=$(cd "$T/home" && find . -path ./.agentenv -prune -o -type f -print)
echo "$outside"
[ "$outside" = "./Code/acme/.agentenv" ] || { echo "FAIL: unexpected files"; fail=1; }
echo
[ $fail -eq 0 ] && echo "SMOKE TEST PASSED" || echo "SMOKE TEST FAILED"
exit $fail
