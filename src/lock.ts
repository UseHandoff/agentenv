/**
 * One change at a time: every change to a setup (from the command line or the library) holds `<root>/lock`, made
 * exclusively. A second writer waits for it; a lock older than a minute whose process is gone is replaced. Calls made
 * while the lock is held (a change that calls another) don't wait for themselves.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { AgentenvError, EXIT } from './errors.ts';
import { readTextOrUndefined } from './fsutil.ts';

const HELD = new AsyncLocalStorage<ReadonlySet<string>>();

/** A lock older than this whose process is gone is left over from a crash. */
export const STALE_MS = 60_000;

/** How long a change waits for another one to finish. */
const WAIT_MS = 15_000;

export function lockFile(root: string): string {
  return path.join(root, 'lock');
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** On Windows, opening a lock file that is delete-pending or open in another waiter can fail with EPERM/EACCES. */
function isWinLockRace(code: string | undefined): boolean {
  return process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES');
}

const RM_LOCK = { force: true, maxRetries: 5, retryDelay: 25 } as const;

/** A lock whose process is gone. One that has just been released (no file) is not stale: there is nothing to take. */
async function stale(file: string): Promise<boolean> {
  const st = await fs.stat(file).catch(() => undefined);
  if (!st || Date.now() - st.mtimeMs <= STALE_MS) return false;
  const text = await readTextOrUndefined(file).catch(() => undefined);
  if (text === undefined) return false;
  const pid = Number(/^(\d+)/.exec(text)?.[1] ?? NaN);
  return !alive(pid);
}

/**
 * Takes out a stale lock. One process at a time (`<lock>.stale`, made exclusively), and it looks again first, so a
 * lock another process has just made is never deleted. True when it took the lock out.
 */
async function dropStale(file: string): Promise<boolean> {
  const guard = `${file}.stale`;
  try {
    await fs.writeFile(guard, '', { flag: 'wx', mode: 0o600 });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || isWinLockRace(code)) return false; // another waiter is at it
    throw e;
  }
  try {
    if (!(await stale(file))) return false;
    await fs.rm(file, RM_LOCK);
    return true;
  } finally {
    await fs.rm(guard, RM_LOCK);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs `fn` while holding the root's lock. Waits up to WAIT_MS for another writer, then stops ('locked'). The root
 * must exist.
 */
export async function withLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(root);
  const held = HELD.getStore();
  if (held?.has(key)) return fn();
  const file = lockFile(root);
  const text = `${process.pid} ${new Date().toISOString()} ${randomBytes(8).toString('hex')}\n`;
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try {
      await fs.writeFile(file, text, { flag: 'wx', mode: 0o600 });
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      const winRace = isWinLockRace(code);
      if (code !== 'EEXIST' && !winRace) throw e;
      if (code === 'EEXIST' && (await stale(file)) && (await dropStale(file))) continue;
      if (Date.now() > deadline) {
        if (winRace) throw e;
        throw new AgentenvError('locked', `${file}: another agentenv change is still running`, {
          exitCode: EXIT.failure,
          hint: 'try again in a moment; if no agentenv is running, delete that file (and lock.stale next to it)',
        });
      }
      await sleep(25 + Math.floor(Math.random() * 25));
    }
  }
  try {
    return await HELD.run(new Set([...(held ?? []), key]), fn);
  } finally {
    // Only this call's own lock: if someone deleted it by hand, the file there now is another process's.
    if ((await readTextOrUndefined(file)) === text) await fs.rm(file, RM_LOCK);
  }
}
