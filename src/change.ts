/**
 * Every change to a setup goes through `change`: it holds the root's lock, moves an old `config.json` setup to folders
 * first (the first change migrates it), reads the layout, lets the caller change it, writes the root files that
 * changed, and regenerates the shims and hook files when the root has shims.
 */
import { AgentenvError, EXIT } from './errors.ts';
import { statOrUndefined } from './fsutil.ts';
import { withLock } from './lock.ts';
import { migrate, migrationStopped } from './migrate.ts';
import { rehash, shimsDir, type RehashResult } from './rehash.ts';
import type { Setup } from './setup-model.ts';
import { ensureRoot, ensureStub, readConfigFile, readLayout, rootFilesOf, rootFrom, writeRootFiles } from './store.ts';
import type { Env } from './types.ts';

export interface ChangeOptions {
  root?: string;
  env?: Env;
  /**
   * Regenerating the shims after the change, under the same lock: by default when the root has shims; true: always,
   * making them if needed; false: never (the caller does it).
   */
  rehash?: boolean;
}

export interface Changed<T> {
  value: T;
  /** The setup as read back after the change. */
  setup: Setup;
  /** The shims' regeneration, when there was one. */
  rehashed?: RehashResult;
}

/** The folder this process runs in (a project's own binaries there are never baked into a shim), if it still exists. */
function currentFolder(): string | undefined {
  try {
    return process.cwd();
  } catch {
    return undefined;
  }
}

/**
 * Runs `fn` on the current setup under the lock. `fn` may change `setup.global`, `trusted`, `rules`, `labels` and
 * `settings` in memory (written back after) and make its own changes in `profiles/`.
 */
export async function change<T>(o: ChangeOptions, fn: (setup: Setup) => Promise<T>): Promise<Changed<T>> {
  const root = rootFrom(o);
  const env = o.env ?? process.env;
  await ensureRoot(root);
  return withLock(root, async () => {
    if ((await readConfigFile(root)).kind === 'v1') {
      const r = await migrate({ root, env });
      if (!r.migrated) throw migrationStopped(r);
    }
    const s = await readLayout(root);
    if (s.format !== 'folders')
      throw new AgentenvError('bad-config', 'unreachable: not a folder layout', { exitCode: EXIT.failure });
    const before = rootFilesOf(s);
    const value = await fn(s);
    // Only a change that went through marks the root as the folder layout (a refused one leaves no stub behind).
    await ensureStub(root);
    await writeRootFiles(root, before, rootFilesOf(s));
    const setup = await readLayout(root);
    if (o.rehash ?? (await statOrUndefined(shimsDir(root)))?.isDirectory()) {
      const rehashed = await rehash({ root, env, setup, cwd: currentFolder() });
      return { value, setup, rehashed };
    }
    return { value, setup };
  });
}
