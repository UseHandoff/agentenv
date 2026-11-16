/** Single-quotes a string for display in a copy-pasteable POSIX shell command, only when needed. */
export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;
}

/**
 * Replaces C0 and C1 control characters and DEL with "?", so text that came from a file (a pin
 * from a cloned repo, a folder name) can't move the cursor, retitle the window or worse.
 */
export function sanitize(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
}
