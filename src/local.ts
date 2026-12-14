/**
 * Pinning a folder to a profile, as a library (`agentenv local <name>` and taking it away again). Used by the command
 * line and by any app that keeps your agentenv in step with its own choice for a folder.
 * A pin is the `.agentenv` file in the folder plus its approval line in `<root>/trusted`: a file you haven't approved
 * is ignored. Nothing here touches folder rules or shell startup files.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import { change, type ChangeOptions } from './change.ts';
import { AgentenvError, EXIT } from './errors.ts';
import { sameFolderKeys } from './folders.ts';
import { lstatOrUndefined, realpathOrSelf, writeFileAtomic } from './fsutil.ts';
import { assertShellSafePath, homeFrom, isInside, toolFolderReason } from './paths.ts';
import { PIN_FILE, readPin } from './pin.ts';
import type { RehashResult } from './rehash.ts';
import { assertKnown, type Setup } from './setup-model.ts';
import { readLayout, realRoot, rootFrom } from './store.ts';
import { TOOL_IDS, TOOLS } from './tools.ts';
import type { Env } from './types.ts';

export interface LocalOptions {
  root?: string;
  /** For HOME (the tool-folder check) and AGENTENV_ROOT when `root` isn't given. */
  env?: Env;
  rehash?: ChangeOptions['rehash'];
  /** Other spellings of the folder to record too (the CLI adds $PWD's). The real path and `dir` always are. */
  spellings?: readonly string[];
}

/** The spellings of `dir` to record: its real path, `dir` as given, and any the caller adds. */
export async function spellingsOf(dir: string, extra: readonly string[] = []): Promise<string[]> {
  const abs = path.resolve(dir);
  const out = new Set([await realpathOrSelf(abs), abs, ...extra]);
  for (const s of out) assertShellSafePath(s, 'the folder');
  return [...out];
}

/** Why agentenv must not write a pin file in `dir`, if it must not: a tool's own folder, the root, a profile's folder. */
export async function protectedFolder(
  setup: Setup,
  dir: string,
  opts: { root: string; env?: Env },
): Promise<string | undefined> {
  const real = await realpathOrSelf(dir);
  const home = homeFrom(opts.env ?? process.env);
  const reason = toolFolderReason(dir, home) ?? toolFolderReason(real, await realpathOrSelf(home));
  if (reason) return reason;
  if (isInside(dir, opts.root) || isInside(real, await realRoot(opts.root)))
    return "it is inside agentenv's own folder";
  for (const [name, e] of Object.entries(setup.profiles)) {
    for (const id of TOOL_IDS) {
      const tf = e.tools[id];
      if (tf && (isInside(dir, tf.dir) || isInside(real, await realpathOrSelf(tf.dir))))
        return `it is inside profile "${name}"'s ${TOOLS[id].bin} folder`;
    }
  }
  return undefined;
}

/**
 * `agentenv local <name>` as a library: writes `<dir>/.agentenv` naming `name` (`system` too) and approves it.
 * Refuses a folder agentenv never writes in ('protected-folder'), a `.agentenv` that is a folder ('pin-is-dir') or not
 * a regular file ('pin-not-file'), and an unknown profile. Holds the root's lock; an old `config.json` setup moves to
 * folders first.
 */
export async function pinFolder(
  dir: string,
  name: string,
  opts: LocalOptions = {},
): Promise<{
  file: string;
  /** Your setup after the change. */
  setup: Setup;
  /** The shims' regeneration, when there was one. */
  rehashed?: RehashResult;
}> {
  const root = rootFrom(opts);
  const physical = await realpathOrSelf(path.resolve(dir));
  const here = await spellingsOf(dir, opts.spellings);
  const file = path.join(physical, PIN_FILE);
  const done = await change({ root, env: opts.env, rehash: opts.rehash }, async (s) => {
    assertKnown(s, name);
    const reason = await protectedFolder(s, physical, { root, env: opts.env });
    if (reason) {
      throw new AgentenvError('protected-folder', `not writing ${file}: ${reason}`, {
        exitCode: EXIT.usage,
        hint: `agentenv never writes there; to pin it anyway, use: agentenv local --no-file ${name}`,
      });
    }
    const st = await lstatOrUndefined(file);
    if (st?.isDirectory()) {
      const isRoot = (await realpathOrSelf(file)) === (await realpathOrSelf(root));
      throw new AgentenvError(
        'pin-is-dir',
        isRoot
          ? `${file} is agentenv's own folder, so this folder can't hold a pin file`
          : `${file} is a folder (another tool uses those)`,
        {
          exitCode: EXIT.usage,
          hint: `use: agentenv local --no-file ${name}${isRoot ? `, or: agentenv global ${name}` : ''}`,
        },
      );
    }
    if (st && !st.isFile()) {
      throw new AgentenvError('pin-not-file', `${file} exists and is not a regular file; not touching it`, {
        exitCode: EXIT.usage,
      });
    }
    for (const k of await sameFolderKeys(s.trusted, here)) delete s.trusted[k];
    for (const d of here) s.trusted[d] = name;
    await writeFileAtomic(file, `${name}\n`, 0o644);
  });
  return { file, setup: done.setup, rehashed: done.rehashed };
}

/**
 * Takes a pin away: removes the approval lines for `dir` that name `name`, and `<dir>/.agentenv` only when it still
 * names `name` and was approved that way. Folder rules are never dropped (unlike `agentenv local --unset`), and a pin
 * naming another profile is left alone. `changed`: something was removed.
 */
export async function unpinFolder(
  dir: string,
  name: string,
  opts: LocalOptions = {},
): Promise<{
  changed: boolean;
  removedFile: boolean;
  /** Your setup after the change. */
  setup: Setup;
  /** The shims' regeneration, when there was one. */
  rehashed?: RehashResult;
}> {
  const root = rootFrom(opts);
  const physical = await realpathOrSelf(path.resolve(dir));
  const here = await spellingsOf(dir, opts.spellings);
  const current = await readLayout(root);
  const trustedNow = (await sameFolderKeys(current.trusted, here)).filter((k) => current.trusted[k] === name);
  if (!trustedNow.length) return { changed: false, removedFile: false, setup: current };
  const done = await change({ root, env: opts.env, rehash: opts.rehash }, async (s) => {
    const trusted = (await sameFolderKeys(s.trusted, here)).filter((k) => s.trusted[k] === name);
    const pin = await readPin(physical);
    const removeFile = pin.kind === 'ok' && pin.name === name && trusted.length > 0;
    for (const k of trusted) delete s.trusted[k];
    if (removeFile) await fs.rm(path.join(physical, PIN_FILE), { force: true });
    return { changed: trusted.length > 0, removeFile };
  });
  return {
    changed: done.value.changed,
    removedFile: done.value.removeFile,
    setup: done.setup,
    rehashed: done.rehashed,
  };
}

/**
 * The profile an approved `.agentenv` in `dir` itself names (not a parent's), or null: no file, one you haven't
 * approved, or one approved for another name.
 */
export async function trustedPin(
  dir: string,
  opts: {
    root?: string;
    env?: Env;
    /** Your setup as read with loadSetup (read again when missing). */
    setup?: Setup;
  } = {},
): Promise<string | null> {
  const setup = opts.setup ?? (await readLayout(rootFrom(opts)));
  const physical = await realpathOrSelf(path.resolve(dir));
  const pin = await readPin(physical);
  if (pin.kind !== 'ok') return null;
  const keys = await sameFolderKeys(setup.trusted, await spellingsOf(dir));
  return keys.some((k) => setup.trusted[k] === pin.name) ? pin.name : null;
}
