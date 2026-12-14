import type { FolderKey } from '../folders.ts';
import { isShellSafePath } from '../paths.ts';

/** POSIX single-quoted string. Callers only pass names and validated paths (no quotes, no newlines). */
export function shq(s: string): string {
  if (/['\n\r\0]/.test(s)) throw new Error(`refusing to quote ${JSON.stringify(s)} into shell code`);
  return `'${s}'`;
}

/** fish single-quoted string: backslashes must be escaped there. */
export function fishq(s: string): string {
  if (/['\n\r\0]/.test(s)) throw new Error(`refusing to quote ${JSON.stringify(s)} into shell code`);
  return `'${s.replaceAll('\\', '\\\\')}'`;
}

/** Folder keys are matched against $PWD while walking up; the filesystem root is the empty string there. */
export function walkKey(folder: string): string {
  if (!isShellSafePath(folder)) throw new Error(`unsafe folder ${JSON.stringify(folder)}`);
  return folder === '/' ? '' : folder.replace(/\/+$/, '');
}

/**
 * A POSIX `case` pattern for the literal text `s`. With `ci`, ASCII letters match either case
 * ("Code" becomes [cC][oO][dD][eE]); everything else stays single-quoted, so it is literal.
 */
export function casePattern(s: string, ci: boolean): string {
  if (!ci) return shq(s);
  let out = '';
  let run = '';
  for (const ch of s) {
    if (/[A-Za-z]/.test(ch)) {
      if (run) out += shq(run);
      run = '';
      out += `[${ch.toLowerCase()}${ch.toUpperCase()}]`;
    } else {
      run += ch;
    }
  }
  if (run || !out) out += shq(run);
  return out;
}

/** Every generated file has the same folders in it, so each one's patterns are worked out once. */
const PATTERNS = new WeakMap<FolderKey, readonly string[]>();

/** `case` patterns (one per spelling) that match the folder `fk` as a walked $PWD value. */
export function folderPatterns(fk: FolderKey): readonly string[] {
  let patterns = PATTERNS.get(fk);
  if (!patterns) {
    patterns = [...new Set(fk.spellings.map((s) => casePattern(walkKey(s), fk.ci)))];
    PATTERNS.set(fk, patterns);
  }
  return patterns;
}

/** `cmd A B C …` wrapped at about 100 columns with backslash continuations. */
export function wrapWords(cmd: string, words: readonly string[], indent: string): string[] {
  const lines: string[] = [];
  let line = `${indent}${cmd}`;
  for (const w of words) {
    if (line.length + 1 + w.length > 100 && line.trim() !== cmd) {
      lines.push(`${line} \\`);
      line = `${indent}  ${w}`;
    } else {
      line += ` ${w}`;
    }
  }
  lines.push(line);
  return lines;
}
