/**
 * Your setup as a library: read it (`loadSetup`), list profiles, the exact folder a tool gets, link a folder you keep
 * elsewhere into a profile, take a link out again, see what names a profile, remove or rename one, move an old
 * `config.json` setup to folders, and install the `agentenv` command and its shell line. Any app or script can use
 * these; none of them knows who calls it.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import { change, type ChangeOptions } from './change.ts';
import { AgentenvError, EXIT } from './errors.ts';
import { indexFolders, sameFolderKeysIn } from './folders.ts';
import { lstatOrUndefined, readTextOrUndefined, realpathOrSelf, writeFileAtomic } from './fsutil.ts';
import { assertProfileName, isInside } from './paths.ts';
import { readPin } from './pin.ts';
import type { RehashResult } from './rehash.ts';
import {
  entryFor,
  keptCredentials,
  ownEntry,
  unknownProfile,
  type ProfileEntry,
  type Setup,
  type ToolFolder,
} from './setup-model.ts';
import { entryPath, layoutOf, profilePath, readLayout, rootFrom, writeProfileFile } from './store.ts';
import { ENTRY_FOLDERS, TOOL_IDS, type ToolId } from './tools.ts';
import type { Env } from './types.ts';

export type { EntryKind, MigrationReport, ProfileEntry, Setup, ToolFolder } from './setup-model.ts';
export { linkProfile } from './profiles.ts';
export { migrate } from './migrate.ts';
export { installCommand, installedVersion } from './install.ts';
export { findShellInit, initShell, removeShellInit } from './shell-init.ts';

interface RootOptions {
  root?: string;
  env?: Env;
}

/** What every call that changes something returns. */
interface ChangeResult {
  /** Your setup after the change. */
  setup: Setup;
  /** The shims' regeneration, when there was one. */
  rehashed?: RehashResult;
}

/**
 * Reads your setup: the folders in `<root>/profiles/` and the files next to them. A missing root reads as empty
 * (nothing is written); an old `config.json` setup is read as it is, without changing it (`format: 'config-v1'`); a
 * broken file or a setup from a newer agentenv is refused.
 */
export async function loadSetup(o: RootOptions = {}): Promise<Setup> {
  return readLayout(rootFrom(o));
}

/** Every profile, by name. `skipAliases`: leave out the names that only stand for another profile. */
export function listProfiles(s: Setup, o: { skipAliases?: boolean } = {}): ProfileEntry[] {
  return Object.keys(s.profiles)
    .sort()
    .map((n) => s.profiles[n])
    .filter((e): e is ProfileEntry => e !== undefined && !(o.skipAliases === true && e.aliasOf !== undefined));
}

/**
 * The profile a name runs as: itself, or the one its other name stands for (an alias, one step, as every command
 * reads it). Undefined for a name that isn't in your setup. An alias that stands for nothing reads as a broken entry
 * of its own name, as it does everywhere else.
 */
export function profileFor(s: Setup, name: string): ProfileEntry | undefined {
  return entryFor(s, name);
}

/** The folder a tool gets in a profile (an alias: its profile's), exactly as the tool's variable gets it. */
export function toolFolder(s: Setup, profile: string, tool: ToolId): ToolFolder | undefined {
  return entryFor(s, profile)?.tools[tool];
}

/** The profile lets one of the tool's own credential variables through (a key, not a plan sign-in). */
export function keepsCredentials(s: Setup, profile: string, tool: ToolId): boolean {
  const e = entryFor(s, profile);
  return e !== undefined && keptCredentials(e, tool).length > 0;
}

/**
 * Takes one linked folder out of a profile, only while it's still a link whose text is `expect`, and then the
 * profile folder itself if nothing is left in it. Never a folder the profile holds itself, and never anything inside
 * the folder the link points at.
 */
export async function unlinkTool(
  name: string,
  tool: ToolId,
  o: ChangeOptions & { expect: string },
): Promise<ChangeResult & { removed: boolean; why?: 'unknown' | 'real-folder' | 'not-expected' }> {
  const done = await change(o, async (s) => {
    const e = ownEntry(s, name);
    if (!e || e.aliasOf !== undefined) return 'unknown' as const;
    // A broken entry can be a link at the profile itself: what it points at isn't this profile's.
    if ((await lstatOrUndefined(profilePath(s.root, name)))?.isSymbolicLink()) return 'unknown' as const;
    const at = entryPath(s.root, name, tool);
    const st = await lstatOrUndefined(at);
    if (!st) return 'unknown' as const;
    if (!st.isSymbolicLink()) return 'real-folder' as const;
    if ((await fs.readlink(at)) !== o.expect) return 'not-expected' as const;
    await fs.unlink(at);
    const pdir = profilePath(s.root, name);
    if ((await fs.readdir(pdir)).length === 0) await fs.rmdir(pdir);
    return undefined;
  });
  const { value: why, setup, rehashed } = done;
  return { removed: why === undefined, ...(why !== undefined && { why }), setup, rehashed };
}

/** Everything that names a profile, for the caller to decide with (nothing here decides what may go). */
export function namedBy(
  s: Setup,
  name: string,
): {
  /** The profile's tool entries (the caller leaves out the one it asks about). */
  otherEntries: ToolId[];
  console: boolean;
  label: boolean;
  keepEnv: boolean;
  /** Folders whose approved `.agentenv` names it. */
  trusted: string[];
  /** Folders with a rule for it. */
  rules: string[];
  /** Other names that stand for it. */
  aliases: string[];
  global: boolean;
} {
  const e = ownEntry(s, name);
  return {
    otherEntries: e ? TOOL_IDS.filter((id) => e.tools[id] !== undefined) : [],
    console: e?.console !== undefined,
    label: e?.label !== undefined,
    keepEnv: (e?.keepEnv.length ?? 0) > 0,
    trusted: Object.keys(s.trusted).filter((d) => s.trusted[d] === name),
    rules: Object.keys(s.rules).filter((d) => s.rules[d] === name),
    aliases: Object.values(s.profiles)
      .filter((x) => x.aliasOf === name)
      .map((x) => x.name),
    global: s.global === name,
  };
}

/** Takes out the names (approvals, rules, the global profile) that name one of `names`. */
function dropNames(s: Setup, names: ReadonlySet<string>): { approvals: string[]; rules: string[]; global: boolean } {
  const approvals = Object.keys(s.trusted).filter((d) => names.has(s.trusted[d] ?? ''));
  for (const d of approvals) delete s.trusted[d];
  const rules = Object.keys(s.rules).filter((d) => names.has(s.rules[d] ?? ''));
  for (const d of rules) delete s.rules[d];
  const global = s.global !== undefined && names.has(s.global);
  if (global) delete s.global;
  return { approvals, rules, global };
}

/** Makes `profiles/<name>` stop being a profile or a name: deletes a link, or empties a held folder's `held`. */
async function dropName(root: string, name: string): Promise<void> {
  const p = profilePath(root, name);
  const st = await lstatOrUndefined(p);
  if (st?.isSymbolicLink()) await fs.unlink(p);
  else if (st?.isDirectory()) await writeProfileFile(root, name, 'held', '');
}

/**
 * Removes a profile: its links, `label` and `keep-env`, the other names that stand for it, its approvals, its rules,
 * and the global profile if it names it. Its real folders stay on disk, with any sign-in in them: the profile folder
 * becomes a held folder (`kept`: those folders, and folders held for it elsewhere). Nothing of yours is deleted.
 */
export async function removeProfile(
  name: string,
  o: ChangeOptions = {},
): Promise<
  ChangeResult & {
    kept: string[];
    removedRules: string[];
    wasGlobal: boolean;
    /** Folders whose approved `.agentenv` named it: those files are ignored now. */
    removedApprovals: string[];
    /** The profile as it was. */
    removed: ProfileEntry;
  }
> {
  const done = await change(o, async (s) => {
    const removed = ownEntry(s, name);
    if (!removed) throw unknownProfile(name);
    const root = s.root;
    const kept: string[] = [];
    const names = new Set([name]);
    if (removed.aliasOf !== undefined) {
      await dropName(root, name);
    } else {
      for (const a of Object.values(s.profiles)) {
        if (a.aliasOf !== name) continue;
        names.add(a.name);
        await dropName(root, a.name);
      }
      const pdir = profilePath(root, name);
      const st = await lstatOrUndefined(pdir);
      if (st?.isSymbolicLink()) await fs.unlink(pdir);
      else if (st?.isDirectory()) {
        for (const entry of ENTRY_FOLDERS) {
          const at = path.join(pdir, entry);
          const e = await lstatOrUndefined(at);
          if (e?.isSymbolicLink()) {
            const text = await fs.readlink(at);
            if (isInside(text, path.join(s.realRoot, 'profiles'))) kept.push(text);
            await fs.unlink(at);
          } else if (e?.isDirectory()) kept.push(path.join(s.realRoot, 'profiles', name, entry));
        }
        await writeProfileFile(root, name, 'label', undefined);
        await writeProfileFile(root, name, 'keep-env', undefined);
        if ((await fs.readdir(pdir)).length === 0) await fs.rmdir(pdir);
        else await writeProfileFile(root, name, 'held', '');
      }
    }
    const dropped = dropNames(s, names);
    return { removed, kept, dropped };
  });
  const v = done.value;
  return {
    setup: done.setup,
    rehashed: done.rehashed,
    kept: v.kept,
    removedRules: v.dropped.rules,
    wasGlobal: v.dropped.global,
    removedApprovals: v.dropped.approvals,
    removed: v.removed,
  };
}

/**
 * Renames a profile. Its real folders never move (Claude keys a sign-in to its folder's path): the new name links to
 * them, and the old name stays as a held folder that is another name for it (or, without real folders, an alias;
 * `alias: false` leaves no old name). Labels, kept variables, rules, approvals and the global profile follow, and the
 * `.agentenv` files you approved for it that hold only its name (the ones `agentenv local` writes) are rewritten to
 * the new name; any other is listed in `left`.
 */
export async function renameProfile(
  from: string,
  to: string,
  o: ChangeOptions & { alias?: boolean } = {},
): Promise<ChangeResult & { rewritten: string[]; left: string[] }> {
  assertProfileName(to);
  const done = await change(o, async (s) => {
    const e = ownEntry(s, from);
    if (!e) throw unknownProfile(from);
    const root = s.root;
    if ((await lstatOrUndefined(profilePath(root, to))) || Object.hasOwn(s.profiles, to))
      throw new AgentenvError('exists', `profile "${to}" already exists`, { exitCode: EXIT.usage });
    const pfrom = profilePath(root, from);
    const pto = profilePath(root, to);
    // A link that isn't a working alias: every path inside it is another profile's, or not agentenv's at all.
    if (e.aliasOf === undefined && (await lstatOrUndefined(pfrom))?.isSymbolicLink())
      throw new AgentenvError('broken-entry', `"${from}" is a broken link (${pfrom}), so it can't be renamed`, {
        exitCode: EXIT.usage,
        hint: `fix the link, or take it out: agentenv remove ${from}`,
      });
    if (e.aliasOf !== undefined) {
      await fs.symlink(e.aliasOf, pto);
      if (o.alias === false) await dropName(root, from);
    } else {
      await fs.mkdir(pto, { mode: 0o700 });
      for (const entry of ENTRY_FOLDERS) {
        const at = path.join(pfrom, entry);
        const st = await lstatOrUndefined(at);
        if (st?.isSymbolicLink()) {
          await fs.symlink(await fs.readlink(at), path.join(pto, entry));
          await fs.unlink(at);
        } else if (st?.isDirectory()) {
          await fs.symlink(path.join(s.realRoot, 'profiles', from, entry), path.join(pto, entry));
        }
      }
      for (const f of ['label', 'keep-env'] as const) {
        const text = await readTextOrUndefined(path.join(pfrom, f));
        if (text !== undefined) {
          await writeFileAtomic(path.join(pto, f), text, 0o600);
          await fs.rm(path.join(pfrom, f), { force: true });
        }
      }
      // What is left in it are its real folders (and anything of yours): then it is held, else it is an alias.
      if ((await fs.readdir(pfrom)).length) await writeProfileFile(root, from, 'held', o.alias === false ? '' : to);
      else {
        await fs.rmdir(pfrom);
        if (o.alias !== false) await fs.symlink(to, pfrom);
      }
      for (const a of Object.values(s.profiles)) {
        if (a.aliasOf !== from) continue;
        const ap = profilePath(root, a.name);
        if (!(await lstatOrUndefined(ap))?.isSymbolicLink()) continue; // a held folder: below
        await fs.unlink(ap);
        await fs.symlink(to, ap);
      }
      for (const held of Object.values(layoutOf(s)?.held ?? {}))
        if (held.for === from && held.name !== from) await writeProfileFile(root, held.name, 'held', to);
    }
    for (const d of Object.keys(s.rules)) if (s.rules[d] === from) s.rules[d] = to;
    if (s.global === from) s.global = to;
    const rewritten = new Map<string, string>();
    const left: string[] = [];
    const approved = await indexFolders(Object.keys(s.trusted));
    for (const d of Object.keys(s.trusted).filter((k) => s.trusted[k] === from)) {
      const pin = await readPin(d);
      if (pin.kind !== 'ok' || pin.name !== from) continue; // the approval is stale anyway
      const real = await realpathOrSelf(pin.file);
      if (!rewritten.has(real)) {
        const pinText = await readTextOrUndefined(pin.file);
        if (pinText === undefined || pinText.trim() !== from) {
          left.push(d);
          continue;
        }
        const st = await fs.stat(pin.file);
        await writeFileAtomic(pin.file, `${to}\n`, st.mode & 0o777);
        rewritten.set(real, pin.file);
      }
      for (const k of await sameFolderKeysIn(approved, [d])) if (s.trusted[k] === from) s.trusted[k] = to;
    }
    return { rewritten: [...rewritten.values()], left };
  });
  return { setup: done.setup, rehashed: done.rehashed, ...done.value };
}
