import path from 'node:path';

import type { ShellModel } from './model.js';
import { shq } from './quote.js';
import { hasLabelCheck, ownedValuePatterns, posixLabelWalk, posixWalk, SHIM_MARKER } from './shim.js';

export type PosixShell = 'zsh' | 'bash';

const CONFIG_COMMANDS = 'init|add|adopt|remove|rename|global|local|trust|label|rehash';

/**
 * The optional hook for zsh or bash: a static file you source at the end of your startup file.
 * It puts the shims first on PATH, and in interactive shells exports the folder variables for the
 * current folder's profile and defines the `agentenv` function that makes `agentenv shell` work.
 * Builtins only, like the shims; no process starts when the shell does.
 *
 * The hook remembers, in shell variables, the values it exported itself (`_agentenv_x_<VAR>`). A
 * folder variable that differs from them was set by hand and is left alone. In a new shell that
 * inherited the values, AGENTENV_ACTIVE marks them as agentenv's.
 */
export function generatePosixHook(m: ShellModel, shell: PosixShell): string {
  const file = path.join(m.shellDir, `agentenv.${shell}`);
  const rc = shell === 'zsh' ? '~/.zshrc' : '~/.bashrc (on macOS, ~/.bash_profile)';
  const S = shq(m.shimsDir);
  const L: string[] = [];
  L.push(`${SHIM_MARKER} from ${m.configFile}. Do not edit.`);
  L.push(`# agentenv hook for ${shell}. Add this line at the end of ${rc}, after anything that changes PATH:`);
  L.push(`#   source ${shq(file)}`);
  L.push('# To undo, remove that line.');
  L.push('');
  L.push('# Put the shims first on PATH (moving them to the front if they are already there).');
  L.push('_agentenv_rest=":${PATH-}:"');
  L.push('while :; do');
  L.push('  case $_agentenv_rest in');
  L.push(`    *:${S}:*) _agentenv_rest=\${_agentenv_rest%%:${S}:*}:\${_agentenv_rest#*:${S}:} ;;`);
  L.push('    *) break ;;');
  L.push('  esac');
  L.push('done');
  L.push('_agentenv_rest=${_agentenv_rest#:}');
  L.push('_agentenv_rest=${_agentenv_rest%:}');
  L.push(`PATH=${S}\${_agentenv_rest:+:$_agentenv_rest}`);
  L.push('export PATH');
  L.push('unset _agentenv_rest');
  L.push('');
  L.push('# The rest is for interactive shells only.');
  L.push('case $- in *i*) ;; *) return 0 2>/dev/null || exit 0 ;; esac');
  L.push('');

  // The current folder with symlinks resolved, without a subshell (and without touching OLDPWD).
  if (shell === 'zsh') {
    L.push('_agentenv_phys() { _agentenv_ph=${PWD:A}; }');
  } else {
    L.push('_agentenv_phys() {');
    L.push('  local o oo os');
    L.push('  _agentenv_ph=$PWD');
    L.push('  o=$PWD; oo=${OLDPWD-}; os=${OLDPWD+x}');
    L.push('  if builtin cd -P . 2>/dev/null; then _agentenv_ph=$PWD; builtin cd "$o" 2>/dev/null; fi');
    L.push('  if [ -n "$os" ]; then OLDPWD=$oo; else unset OLDPWD; fi');
    L.push('}');
  }
  L.push('');

  // Resolver: sets _agentenv_p (profile) and _agentenv_s (where it came from).
  L.push('_agentenv_resolve() {');
  L.push('  local d n l i w q ph');
  L.push('  _agentenv_p=${AGENTENV_PROFILE-}');
  L.push('  _agentenv_s=AGENTENV_PROFILE');
  L.push('  [ -n "$_agentenv_p" ] && return 0');
  L.push('  _agentenv_phys');
  L.push('  ph=$_agentenv_ph');
  L.push(...posixWalk(m, '  ', (name, src) => `_agentenv_p=${shq(name)}; _agentenv_s=${src}; return 0`));
  L.push(`  _agentenv_p=${shq(m.fallback)}`);
  L.push(`  _agentenv_s=${m.fallbackSource === 'global' ? "'agentenv global'" : "'default'"}`);
  L.push('}');
  L.push('');

  // Values per profile: _agentenv_v_<VAR> for each managed variable, _agentenv_l for the label.
  L.push('_agentenv_vals() {');
  L.push(`  ${m.managed.map((mv) => `_agentenv_v_${mv.name}=`).join('; ')}; _agentenv_l=`);
  L.push('  case $1 in');
  for (const p of m.profiles) {
    const parts: string[] = [];
    for (const mv of m.managed) {
      const val = p.set[mv.tool]?.[mv.name];
      if (val !== undefined) parts.push(`_agentenv_v_${mv.name}=${shq(val)}`);
    }
    if (p.label !== undefined) parts.push(`_agentenv_l=${shq(p.label)}`);
    L.push(`    ${shq(p.name)}) ${parts.length ? parts.join('; ') : ':'} ;;`);
  }
  L.push('    system) ;;');
  L.push('    *) return 1 ;;');
  L.push('  esac');
  L.push('  return 0');
  L.push('}');
  L.push('');

  // Is the current (non-empty) value of a managed variable one agentenv exported?
  for (const mv of m.managed) {
    const x = `_agentenv_x_${mv.name}`;
    const { pairs, prefixes } = ownedValuePatterns(m, mv.name);
    L.push(`_agentenv_ours_${mv.name}() {`);
    L.push(`  if [ -n "\${${x}+x}" ]; then`);
    L.push(`    [ "\${${mv.name}-}" = "$${x}" ]`);
    L.push('    return');
    L.push('  fi');
    L.push('  [ -n "${AGENTENV_ACTIVE-}" ] || return 1');
    if (pairs.length) L.push(`  case "$AGENTENV_ACTIVE|\${${mv.name}-}" in ${pairs.join('|')}) return 0 ;; esac`);
    L.push(`  case "\${${mv.name}-}" in ${prefixes.join('|')}) return 0 ;; esac`);
    L.push('  return 1');
    L.push('}');
  }
  L.push('');

  const handSet = (name: string) => (m.respectHandSet ? `[ -n "\${${name}-}" ] && ! _agentenv_ours_${name}` : 'false');
  L.push('_agentenv_hook() {');
  L.push('  local p fl d w q ph');
  L.push('  _agentenv_resolve');
  L.push('  p=$_agentenv_p');
  L.push('  if ! _agentenv_vals "$p"; then');
  L.push(
    `    printf 'agentenv: unknown profile "%s" here (see: agentenv list); no profile folder is exported in this shell\\n' "$p" >&2`,
  );
  for (const mv of m.managed) {
    L.push(`    if ${handSet(mv.name)}; then :; else unset ${mv.name}; fi`);
    L.push(`    _agentenv_x_${mv.name}=`);
  }
  L.push('    unset AGENTENV_ACTIVE');
  L.push('    _agentenv_last=$p');
  L.push('    return 0');
  L.push('  fi');
  for (const mv of m.managed) {
    L.push(`  if ${handSet(mv.name)}; then`);
    L.push(`    _agentenv_x_${mv.name}= # ${mv.name} was set by hand: leave it alone`);
    L.push(`  elif [ -n "$_agentenv_v_${mv.name}" ]; then`);
    L.push(`    export ${mv.name}="$_agentenv_v_${mv.name}"`);
    L.push(`    _agentenv_x_${mv.name}=$_agentenv_v_${mv.name}`);
    L.push('  else');
    L.push(`    unset ${mv.name}`);
    L.push(`    _agentenv_x_${mv.name}=`);
    L.push('  fi');
  }
  L.push('  if [ "$p" = system ]; then unset AGENTENV_ACTIVE; else export AGENTENV_ACTIVE="$p"; fi');
  L.push('  if [ "$p" != "${_agentenv_last-}" ]; then');
  L.push(`    if [ -n "\${_agentenv_last-}" ] && [ -z "\${AGENTENV_QUIET-}" ]; then`);
  L.push(`      printf 'agentenv: %s (%s)\\n' "$p" "$_agentenv_s" >&2`);
  L.push('    fi');
  L.push('    _agentenv_last=$p');
  L.push('  fi');
  if (hasLabelCheck(m)) {
    L.push('  _agentenv_phys');
    L.push('  ph=$_agentenv_ph');
    L.push(...posixLabelWalk(m, '  '));
    L.push('  if [ -n "$fl" ] && [ -n "$_agentenv_l" ] && [ "$fl" != "$_agentenv_l" ]; then');
    L.push('    if [ "${_agentenv_mm-}" != "$p|$fl|$PWD" ]; then');
    L.push(
      `      printf 'agentenv: warning: profile "%s" (%s) in a folder marked %s: %s\\n' "$p" "$_agentenv_l" "$fl" "$PWD" >&2`,
    );
    L.push('      _agentenv_mm="$p|$fl|$PWD"');
    L.push('    fi');
    L.push('  else');
    L.push('    _agentenv_mm=');
    L.push('  fi');
  }
  L.push('  return 0');
  L.push('}');
  L.push('');

  // `agentenv shell` needs a function; config changes re-source this file. The `function` keyword
  // keeps an alias named agentenv from breaking this definition.
  const onPath = shell === 'zsh' ? 'whence -p agentenv >/dev/null' : 'type -P agentenv >/dev/null';
  L.push('function agentenv {');
  L.push('  local s');
  L.push('  if [ "${1-}" = shell ]; then');
  L.push('    case "${2-}" in');
  L.push("      '')");
  L.push('        if [ -n "${AGENTENV_PROFILE-}" ]; then printf \'%s\\n\' "$AGENTENV_PROFILE"; return 0; fi');
  L.push(`        printf '%s\\n' 'agentenv: no shell profile set (use: agentenv shell <name>)' >&2`);
  L.push('        return 1 ;;');
  L.push('      --unset) unset AGENTENV_PROFILE ;;');
  L.push('      -*) command agentenv "$@"; return ;;');
  L.push('      *)');
  L.push('        if ! _agentenv_vals "$2"; then');
  L.push(`          printf 'agentenv: unknown profile "%s" (see: agentenv list)\\n' "$2" >&2`);
  L.push('          return 64');
  L.push('        fi');
  L.push('        export AGENTENV_PROFILE="$2" ;;');
  L.push('    esac');
  L.push('    _agentenv_hook');
  L.push('    return 0');
  L.push('  fi');
  L.push(`  if ! ${onPath}; then`);
  L.push(
    `    printf '%s\\n' 'agentenv: the agentenv program is not on PATH (an alias is not enough; see the README, Install)' >&2`,
  );
  L.push('    return 127');
  L.push('  fi');
  L.push('  command agentenv "$@"');
  L.push('  s=$?');
  L.push('  case "${1-}" in');
  L.push(`    ${CONFIG_COMMANDS}) if [ -f ${shq(file)} ]; then . ${shq(file)}; fi ;;`);
  L.push('  esac');
  L.push('  return $s');
  L.push('}');
  L.push('');

  if (shell === 'zsh') {
    L.push('autoload -Uz add-zsh-hook');
    L.push('add-zsh-hook chpwd _agentenv_hook');
    L.push('_agentenv_hook');
  } else {
    L.push('_agentenv_prompt() {');
    L.push('  if [ "$PWD" != "${_agentenv_pwd-}" ]; then');
    L.push('    _agentenv_pwd=$PWD');
    L.push('    _agentenv_hook');
    L.push('  fi');
    L.push('}');
    L.push('case ";${PROMPT_COMMAND-};" in');
    L.push("  *';_agentenv_prompt;'*) ;;");
    L.push('  *) PROMPT_COMMAND="_agentenv_prompt${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;;');
    L.push('esac');
    L.push('_agentenv_pwd=$PWD');
    L.push('_agentenv_hook');
  }
  return L.join('\n') + '\n';
}
