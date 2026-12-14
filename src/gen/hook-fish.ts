import path from 'node:path';

import { PIN_MAX_LINES } from '../pin.ts';
import type { FolderKey } from '../folders.ts';
import type { ShellModel } from './model.ts';
import { fishq, walkKey } from './quote.ts';
import { hasLabelCheck, headerLines } from './shim.ts';

/** A fish condition: folder "$d" (lower-cased in "$dl") is `fk`. */
function fishFolderTest(fk: FolderKey): string {
  const tests = [...new Set(fk.spellings.map(walkKey))].map((s) =>
    fk.ci ? `test "$dl" = ${fishq(s.toLowerCase())}` : `test "$d" = ${fishq(s)}`,
  );
  return `begin; ${tests.join('; or ')}; end`;
}

/**
 * The optional hook for fish (experimental). What the zsh and bash hooks do, in fish syntax, except moving the shims
 * back to the front of PATH at each prompt and running `agentenv-sh-` plugins. Folders are compared with `test` (never with patterns).
 */
export function generateFishHook(m: ShellModel): string {
  const file = path.join(m.shellDir, 'agentenv.fish');
  const S = fishq(m.shimsDir);
  const L: string[] = [];
  L.push(...headerLines(m));
  L.push(
    '# agentenv hook for fish (experimental). "agentenv init" loads it from config.fish; or add this line yourself:',
  );
  L.push(`#   source ${fishq(file)}`);
  L.push('# To undo: agentenv init --remove (or remove that line).');
  L.push('');
  const B = fishq(m.binDir);
  L.push(
    '# Put the shims and the agentenv command first on PATH (moving them to the front if they are already there).',
  );
  for (const D of [S, B]) {
    L.push(`set -l _agentenv_i (contains -i -- ${D} $PATH)`);
    L.push('while test -n "$_agentenv_i"');
    L.push('    set -e PATH[$_agentenv_i]');
    L.push(`    set _agentenv_i (contains -i -- ${D} $PATH)`);
    L.push('end');
  }
  L.push(`set -gx PATH ${S} ${B} $PATH`);
  L.push('');
  L.push('if status is-interactive');
  L.push('');

  L.push('function _agentenv_phys');
  L.push('    set -g _agentenv_ph (path resolve -- "$PWD" 2>/dev/null)');
  L.push('    test -n "$_agentenv_ph"; or set -g _agentenv_ph "$PWD"');
  L.push('end');
  L.push('');

  L.push('function _agentenv_say --argument-names fmt d generic two');
  L.push('    if string match -q -r -- \'[[:cntrl:]]\' "$d"');
  L.push('        printf \'agentenv: %s\\n\' "$generic" >&2');
  L.push('    else');
  L.push('        set -l shown "$d"');
  L.push('        test -z "$shown"; and set shown /');
  L.push('        if test -n "$two"');
  L.push('            printf $fmt "$d" "$shown" >&2');
  L.push('        else');
  L.push('            printf $fmt "$d" >&2');
  L.push('        end');
  L.push('    end');
  L.push('end');
  L.push('');

  L.push('function _agentenv_resolve');
  L.push('    set -g _agentenv_p "$AGENTENV_PROFILE"');
  L.push('    set -g _agentenv_s AGENTENV_PROFILE');
  L.push('    test -n "$_agentenv_p"; and return 0');
  L.push('    _agentenv_phys');
  L.push("    set -l q ''");
  L.push('    for w in $_agentenv_ph $PWD');
  L.push('        if test -n "$q"; and test "$w" = "$_agentenv_ph"');
  L.push('            break');
  L.push('        end');
  L.push('        set -l d "$w"');
  L.push('        test "$d" = /; and set d \'\'');
  L.push('        while true');
  L.push('            set -l dl (string lower -- "$d")');
  L.push('            if test -f "$d/.agentenv"; and not test -L "$d/.agentenv"');
  L.push("                set -l n ''");
  L.push("                set -l content ''");
  L.push('                read -z content <"$d/.agentenv"');
  L.push('                set -l count 0');
  L.push('                for l in (string split -- \\n "$content")');
  L.push('                    set count (math $count + 1)');
  L.push(`                    test $count -gt ${PIN_MAX_LINES}; and break`);
  L.push('                    set l (string trim -c \\x20\\t\\r\\v\\f -- "$l")');
  L.push('                    if test -n "$l"; and not string match -q -- \'#*\' "$l"');
  L.push('                        set n "$l"');
  L.push('                        break');
  L.push('                    end');
  L.push('                end');
  L.push('                if test -z "$n"');
  L.push('                    true');
  L.push('                else if string match -q -r -- \'[^a-z0-9._-]\' "$n"');
  L.push(
    '                    test -n "$q"; or _agentenv_say \'agentenv: ignoring %s/.agentenv: not a profile name\\n\' "$d" \'ignoring a .agentenv that holds no profile name\'',
  );
  for (const { folder, name } of m.trusted) {
    L.push(`                else if test "$n" = ${fishq(name)}; and ${fishFolderTest(folder)}`);
    L.push(`                    set -g _agentenv_p ${fishq(name)}`);
    L.push('                    set -g _agentenv_s "$d/.agentenv"');
    L.push('                    return 0');
  }
  L.push('                else');
  L.push(
    '                    test -n "$q"; or _agentenv_say \'agentenv: ignoring untrusted %s/.agentenv (run: agentenv trust %s)\\n\' "$d" \'ignoring an untrusted .agentenv (in a folder whose name has control characters)\' two',
  );
  L.push('                end');
  L.push('            end');
  for (const { folder, name } of m.rules) {
    L.push(`            if ${fishFolderTest(folder)}`);
    L.push(`                set -g _agentenv_p ${fishq(name)}`);
    L.push('                set -l shown "$d"');
    L.push('                test -z "$shown"; and set shown /');
    L.push('                set -g _agentenv_s "folder rule for $shown"');
    L.push('                return 0');
    L.push('            end');
  }
  L.push('            test -z "$d"; and break');
  L.push("            set d (string replace -r -- '/[^/]*$' '' \"$d\")");
  L.push('        end');
  L.push('        set q 1');
  L.push('    end');
  L.push(`    set -g _agentenv_p ${fishq(m.fallback)}`);
  L.push(`    set -g _agentenv_s ${m.fallbackSource === 'global' ? fishq(m.globalFile) : 'default'}`);
  L.push('end');
  L.push('');

  L.push('function _agentenv_vals');
  for (const mv of m.managed) L.push(`    set -g _agentenv_v_${mv.name} ''`);
  L.push("    set -g _agentenv_l ''");
  L.push('    switch "$argv[1]"');
  for (const p of m.profiles) {
    L.push(`        case ${fishq(p.name)}`);
    for (const mv of m.managed) {
      const val = p.set[mv.tool]?.[mv.name];
      if (val !== undefined) L.push(`            set -g _agentenv_v_${mv.name} ${fishq(val)}`);
    }
    if (p.label !== undefined) L.push(`            set -g _agentenv_l ${fishq(p.label)}`);
  }
  L.push('        case system');
  L.push("        case '*'");
  L.push('            return 1');
  L.push('    end');
  L.push('    return 0');
  L.push('end');
  L.push('');

  for (const mv of m.managed) {
    const x = `_agentenv_x_${mv.name}`;
    L.push(`function _agentenv_ours_${mv.name}`);
    L.push(`    if set -q ${x}`);
    L.push(`        test "$${mv.name}" = "$${x}"`);
    L.push('        return');
    L.push('    end');
    L.push('    test -n "$AGENTENV_ACTIVE"; or return 1');
    L.push(`    set -l k "$AGENTENV_ACTIVE|$${mv.name}"`);
    for (const [n, v] of m.ours[mv.name] ?? []) L.push(`    test "$k" = ${fishq(`${n}|${v}`)}; and return 0`);
    for (const p of m.ownedPrefixes)
      L.push(`    test (string sub -l ${[...p].length} -- "$${mv.name}") = ${fishq(p)}; and return 0`);
    L.push('    return 1');
    L.push('end');
  }
  L.push('');

  const handSet = (name: string) => (m.respectHandSet ? `test -n "$${name}"; and not _agentenv_ours_${name}` : 'false');
  L.push('function _agentenv_hook --on-variable PWD');
  L.push('    _agentenv_resolve');
  L.push('    set -l p "$_agentenv_p"');
  L.push('    if not _agentenv_vals "$p"');
  L.push(
    '        printf \'agentenv: unknown profile "%s" here (see: agentenv profiles); no profile folder is exported in this shell\\n\' "$p" >&2',
  );
  for (const mv of m.managed) {
    // Not `if not A; and not B`: fish's `not` takes only the first command.
    L.push(`        if ${handSet(mv.name)}`);
    L.push('            true # set by hand: leave it alone');
    L.push('        else');
    L.push(`            set -e ${mv.name}`);
    L.push('        end');
    L.push(`        set -g _agentenv_x_${mv.name} ''`);
  }
  L.push('        set -e AGENTENV_ACTIVE');
  L.push('        set -g _agentenv_last "$p"');
  L.push('        return 0');
  L.push('    end');
  for (const mv of m.managed) {
    L.push(`    if ${handSet(mv.name)}`);
    L.push(`        set -g _agentenv_x_${mv.name} '' # set by hand: leave it alone`);
    L.push(`    else if test -n "$_agentenv_v_${mv.name}"`);
    L.push(`        set -gx ${mv.name} "$_agentenv_v_${mv.name}"`);
    L.push(`        set -g _agentenv_x_${mv.name} "$_agentenv_v_${mv.name}"`);
    L.push('    else');
    L.push(`        set -e ${mv.name}`);
    L.push(`        set -g _agentenv_x_${mv.name} ''`);
    L.push('    end');
  }
  L.push('    if test "$p" = system');
  L.push('        set -e AGENTENV_ACTIVE');
  L.push('    else');
  L.push('        set -gx AGENTENV_ACTIVE "$p"');
  L.push('    end');
  L.push('    if test "$p" != "$_agentenv_last"');
  L.push('        if test -n "$_agentenv_last"; and test -z "$AGENTENV_QUIET"');
  L.push('            printf \'agentenv: %s (%s)\\n\' "$p" "$_agentenv_s" >&2');
  L.push('        end');
  L.push('        set -g _agentenv_last "$p"');
  L.push('    end');
  if (hasLabelCheck(m)) {
    L.push("    set -l fl ''");
    L.push('    _agentenv_phys');
    L.push("    set -l q ''");
    L.push('    for w in $_agentenv_ph $PWD');
    L.push('        if test -n "$q"; and test "$w" = "$_agentenv_ph"');
    L.push('            break');
    L.push('        end');
    L.push('        set -l d "$w"');
    L.push('        test "$d" = /; and set d \'\'');
    L.push('        while true');
    L.push('            set -l dl (string lower -- "$d")');
    for (const { folder, label } of m.labels) {
      L.push(`            if ${fishFolderTest(folder)}`);
      L.push(`                set fl ${fishq(label)}`);
      L.push('                break');
      L.push('            end');
    }
    L.push('            test -z "$d"; and break');
    L.push("            set d (string replace -r -- '/[^/]*$' '' \"$d\")");
    L.push('        end');
    L.push('        test -n "$fl"; and break');
    L.push('        set q 1');
    L.push('    end');
    L.push('    if test -n "$fl"; and test -n "$_agentenv_l"; and test "$fl" != "$_agentenv_l"');
    L.push('        if test "$_agentenv_mm" != "$p|$fl|$PWD"');
    L.push(
      '            printf \'agentenv: warning: profile "%s" (%s) in a folder marked %s: %s\\n\' "$p" "$_agentenv_l" "$fl" "$PWD" >&2',
    );
    L.push('            set -g _agentenv_mm "$p|$fl|$PWD"');
    L.push('        end');
    L.push('    else');
    L.push("        set -g _agentenv_mm ''");
    L.push('    end');
  }
  L.push('    return 0');
  L.push('end');
  L.push('');

  L.push('function agentenv');
  L.push('    if test "$argv[1]" = shell');
  L.push('        switch "$argv[2]"');
  L.push("            case ''");
  L.push('                if test -n "$AGENTENV_PROFILE"');
  L.push('                    printf \'%s\\n\' "$AGENTENV_PROFILE"');
  L.push('                    return 0');
  L.push('                end');
  L.push("                printf '%s\\n' 'agentenv: no shell profile set (use: agentenv shell <name>)' >&2");
  L.push('                return 1');
  L.push("            case '--unset'");
  L.push('                set -gx AGENTENV_PROFILE_OLD "$AGENTENV_PROFILE"');
  L.push('                set -e AGENTENV_PROFILE');
  L.push("            case '-'");
  L.push('                if not set -q AGENTENV_PROFILE_OLD');
  L.push("                    printf '%s\\n' 'agentenv: no previous shell profile to go back to' >&2");
  L.push('                    return 1');
  L.push('                end');
  L.push('                set -l t "$AGENTENV_PROFILE"');
  L.push('                if test -n "$AGENTENV_PROFILE_OLD"');
  L.push('                    set -gx AGENTENV_PROFILE "$AGENTENV_PROFILE_OLD"');
  L.push('                else');
  L.push('                    set -e AGENTENV_PROFILE');
  L.push('                end');
  L.push('                set -gx AGENTENV_PROFILE_OLD "$t"');
  L.push("            case '-*'");
  L.push('                command agentenv $argv');
  L.push('                return $status');
  L.push("            case '*'");
  L.push('                if not _agentenv_vals "$argv[2]"');
  L.push('                    printf \'agentenv: unknown profile "%s" (see: agentenv profiles)\\n\' "$argv[2]" >&2');
  L.push('                    return 64');
  L.push('                end');
  L.push('                set -gx AGENTENV_PROFILE_OLD "$AGENTENV_PROFILE"');
  L.push('                set -gx AGENTENV_PROFILE "$argv[2]"');
  L.push('        end');
  L.push('        _agentenv_hook');
  L.push('        return 0');
  L.push('    end');
  L.push('    if not command -q agentenv');
  L.push(
    "        printf '%s\\n' 'agentenv: the agentenv program is not on PATH (an alias is not enough; see the README, Install)' >&2",
  );
  L.push('        return 127');
  L.push('    end');
  L.push('    command agentenv $argv');
  L.push('    set -l s $status');
  L.push('    switch "$argv[1]"');
  L.push('        case init add adopt link migrate remove rename global local trust label rehash');
  L.push(`            test -f ${fishq(file)}; and source ${fishq(file)}`);
  L.push('    end');
  L.push('    return $s');
  L.push('end');
  L.push('');
  L.push('# Completion through "agentenv commands" and "agentenv completions" (runs only when you press Tab).');
  L.push("complete -c agentenv -f -n '__fish_use_subcommand' -a '(command agentenv commands 2>/dev/null)'");
  L.push(
    "complete -c agentenv -f -n 'not __fish_use_subcommand' -a '(command agentenv completions (commandline -opc)[2] 2>/dev/null)'",
  );
  L.push('');
  L.push('_agentenv_hook');
  L.push('end');
  return L.join('\n') + '\n';
}
