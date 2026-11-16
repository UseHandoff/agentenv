import fs from 'node:fs/promises';
import path from 'node:path';

import { lstatOrUndefined } from './fsutil.js';
import { isValidName } from './paths.js';
import { sanitize } from './text.js';

/** The per-folder pin file. Data only: never sourced or executed. */
export const PIN_FILE = '.agentenv';
/** Only the first lines count, in the shims too, so a huge file can't slow every run down. */
export const PIN_MAX_LINES = 10;
/** The most agentenv reads of a pin file (the name has to be in the first PIN_MAX_LINES lines). */
const PIN_READ_BYTES = 64 * 1024;

/**
 * Parses pin text the same way generated shims do: the first line, among the first
 * PIN_MAX_LINES, that is not empty and does not start with "#", with surrounding whitespace removed.
 */
export function parsePin(text: string): { name: string } | { error: string } {
  for (const raw of text.split('\n').slice(0, PIN_MAX_LINES)) {
    const line = raw.replace(/^[ \t\r\v\f]+|[ \t\r\v\f]+$/g, '');
    if (line === '' || line.startsWith('#')) continue;
    if (!isValidName(line)) return { error: `"${sanitize(line.slice(0, 80))}" is not a profile name` };
    return { name: line };
  }
  return { error: `the file has no profile name in its first ${PIN_MAX_LINES} lines` };
}

export type PinRead =
  | { kind: 'none' }
  /** A directory named .agentenv (another tool uses those): ignored silently. */
  | { kind: 'dir' }
  | { kind: 'invalid'; file: string; reason: string }
  | { kind: 'ok'; file: string; name: string };

/**
 * Reads `<dir>/.agentenv` with the same rules as the shims: it must be a regular file, not a
 * symlink. Who owns it and its mode don't matter: trust binds the folder to one name, so an edit
 * can only make the file untrusted.
 */
export async function readPin(dir: string): Promise<PinRead> {
  const file = path.join(dir, PIN_FILE);
  let st;
  try {
    st = await lstatOrUndefined(file);
  } catch (e) {
    return { kind: 'invalid', file, reason: (e as Error).message };
  }
  if (!st) return { kind: 'none' };
  if (st.isDirectory()) return { kind: 'dir' };
  if (st.isSymbolicLink()) return { kind: 'invalid', file, reason: 'it is a symlink' };
  if (!st.isFile()) return { kind: 'invalid', file, reason: 'it is not a regular file' };
  let text: string;
  try {
    const fh = await fs.open(file, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, PIN_READ_BYTES));
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      text = buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await fh.close();
    }
  } catch (e) {
    return { kind: 'invalid', file, reason: (e as Error).message };
  }
  const parsed = parsePin(text);
  if ('error' in parsed) return { kind: 'invalid', file, reason: parsed.error };
  return { kind: 'ok', file, name: parsed.name };
}
