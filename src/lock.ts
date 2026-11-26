/**
 * One change at a time: every change to a setup (from the command line or the library) holds `<root>/lock`, made
 * exclusively. A second writer waits for it; a lock older than a minute whose process is gone is replaced. Calls made
 * while the lock is held (a change that calls another) don't wait for themselves.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs/promises';
import path from 'node:path';

import { AgentenvError, EXIT } from './errors.ts';
import { readTextOrUndefined } from './fsutil.ts';

const HELD = new AsyncLocalStorage<ReadonlySet<string>>();

/** A lock older than this whose process is gone is left over from a crash. */
export const STALE_MS = 60_000;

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

async function stale(file: string): Promise<boolean> {
  const text = await readTextOrUndefined(file).catch(() => undefined);
  const st = await fs.stat(file).catch(() => undefined);
  if (!st) return true;
  const pid = Number(/^(\d+)/.exec(text ?? '')?.[1] ?? NaN);
  return Date.now() - st.mtimeMs > STALE_MS && !alive(pid);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs `fn` while holding the root's lock. Waits up to `waitMs` for another writer, then stops ('locked'). The root
 * must exist.
 */
export async function withLock<T>(root: string, fn: () => Promise<T>, o: { waitMs?: number } = {}): Promise<T> {
  const key = path.resolve(root);
  const held = HELD.getStore();
  if (held?.has(key)) return fn();
  const file = lockFile(root);
  const deadline = Date.now() + (o.waitMs ?? 15_000);
  for (;;) {
    try {
      await fs.writeFile(file, `${process.pid} ${new Date().toISOString()}\n`, { flag: 'wx', mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (await stale(file)) {
        await fs.rm(file, { force: true });
        continue;
      }
      if (Date.now() > deadline)
        throw new AgentenvError('locked', `${file}: another agentenv change is still running`, {
          exitCode: EXIT.failure,
          hint: 'try again in a moment; if no agentenv is running, delete that file',
        });
      await sleep(25 + Math.floor(Math.random() * 25));
    }
  }
  try {
    return await HELD.run(new Set([...(held ?? []), key]), fn);
  } finally {
    await fs.rm(file, { force: true });
  }
}
