/**
 * Moving an old setup (`config.json`, format 1) to the folder layout. It runs by itself at the first change (a read
 * never migrates), or on purpose with `agentenv migrate` (`--dry-run` shows the plan).
 *
 * - Backup first: `config-v1.json` holds the old file's exact bytes.
 * - It never moves, copies or writes inside a tool folder: it only makes profile folders, links, the `label`,
 *   `keep-env` and `held` files, and the root files.
 * - All or nothing: every step is planned first, and it stops, changing nothing, when one can't be done safely. Steps
 *   are written to `migrate.journal` before they happen; an interrupted run is undone by the next one, which then
 *   starts over. The stub `config.json` is written last, then the new layout is read back and must say the same as the
 *   old file, or every step is undone.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import { AgentenvError, EXIT } from './errors.ts';
import { ensureDir, lstatOrUndefined, readTextOrUndefined, writeFileAtomic } from './fsutil.ts';
import { CONFIG_FILE, parseConfig, type Config } from './legacy.ts';
import { withLock } from './lock.ts';
import { checkAdoptedPath, isInside } from './paths.ts';
import { setupFromConfig, type MigrationReport, type Setup } from './setup-model.ts';
import {
  CONSOLE_FOLDER,
  ensureRoot,
  readConfigFile,
  readLayout,
  realRoot,
  rootFilesOf,
  rootFrom,
  STUB_TEXT,
} from './store.ts';
import { CREDENTIAL_ENV, TOOL_IDS, TOOLS, type ToolId } from './tools.ts';
import type { Env } from './types.ts';

export const JOURNAL = 'migrate.journal';

type Step =
  | { op: 'mkdir'; path: string; note: string }
  | { op: 'symlink'; path: string; text: string; note: string }
  | { op: 'file'; path: string; text: string; note: string };

type JournalLine = { op: 'backup'; path: string } | { op: 'stub' } | Step;

/** For tests: throw after this many journal steps (simulates an interruption). Never set outside tests. */
export const migrateFaults = { failAfter: -1 };

interface Plan {
  steps: Step[];
  keptInBackup: string[];
  stopped?: string;
  notes: string[];
}

function rel(root: string, p: string): string {
  const r = path.relative(root, p);
  return r === '' ? '.' : r;
}

/** The Console folder a config.json profile used (stored, else next to its created Claude folder, else derived). */
function consoleDirOf(dir: string, stored: string | undefined, rr: string, name: string): string {
  if (stored) return stored;
  if (isInside(dir, path.join(rr, 'profiles'))) return path.join(path.dirname(dir), CONSOLE_FOLDER);
  return path.join(rr, 'profiles', name, CONSOLE_FOLDER);
}

async function planMigration(root: string, rr: string, config: Config): Promise<Plan> {
  const pdir = path.join(rr, 'profiles');
  const steps: Step[] = [];
  const keptInBackup: string[] = [];
  const notes: string[] = [];
  const stop = (why: string): Plan => ({ steps: [], keptInBackup, notes, stopped: why });
  const own = new Set(Object.keys(config.profiles));
  const held = new Map<string, string>();
  /** Every entry planned in profiles/<name>/ (folder names). */
  const planned = new Map<string, Set<string>>();
  const plan = (name: string, entry: string) => {
    const s = planned.get(name) ?? new Set<string>();
    s.add(entry);
    planned.set(name, s);
  };

  if (config.extra) keptInBackup.push(...Object.keys(config.extra).map((k) => `"${k}"`));
  if (config.settings.extra) keptInBackup.push(...Object.keys(config.settings.extra).map((k) => `"settings.${k}"`));

  const linkOrReal = async (
    name: string,
    entry: string,
    dir: string,
    what: string,
    adopted: boolean,
  ): Promise<string | undefined> => {
    const at = path.join(rr, 'profiles', name, entry);
    plan(name, entry);
    const st = await lstatOrUndefined(at);
    if (dir === at) {
      if (st?.isDirectory()) return undefined;
      if (st) return `${rel(rr, at)} is there but is not a folder`;
      steps.push({ op: 'mkdir', path: at, note: `${rel(rr, at)}: re-made (${what} was missing)` });
      return undefined;
    }
    if (isInside(dir, pdir)) {
      const holder = path.relative(pdir, dir).split(path.sep)[0] ?? '';
      if (holder !== name) {
        if (own.has(holder))
          return `${what} ${dir} is inside profile "${holder}"'s own folder, so it can't be held for "${name}"`;
        const other = held.get(holder);
        if (other !== undefined && other !== name)
          return `profiles/${holder} would have to be held for both "${other}" and "${name}"`;
        held.set(holder, name);
      }
    } else {
      if (!adopted)
        return `${what} ${dir} was made by agentenv, but not where it would spell it now (${at}): did the root move?`;
      const check = checkAdoptedPath(dir);
      if (check.errors.length) return `${what} ${JSON.stringify(dir)}: ${check.errors.join('; ')}`;
    }
    if (st) return `${rel(rr, at)} is already there, so it can't become a link to ${dir}`;
    steps.push({ op: 'symlink', path: at, text: dir, note: `${rel(rr, at)} -> ${dir} (a link, spelled exactly)` });
    return undefined;
  };

  for (const name of Object.keys(config.profiles).sort()) {
    const p = config.profiles[name];
    if (!p) continue;
    if (p.extra) keptInBackup.push(...Object.keys(p.extra).map((k) => `"profiles.${name}.${k}"`));
    const base = path.join(rr, 'profiles', name);
    const baseSt = await lstatOrUndefined(base);
    if (baseSt && !baseSt.isDirectory()) return stop(`profiles/${name} is there but is not a folder`);
    if (!baseSt) steps.push({ op: 'mkdir', path: base, note: `profiles/${name}/` });
    const keep = new Set(p.keepEnv ?? []);
    for (const id of TOOL_IDS) {
      const tc = p.tools[id];
      if (!tc) continue;
      if (tc.extra) keptInBackup.push(...Object.keys(tc.extra).map((k) => `"profiles.${name}.tools.${id}.${k}"`));
      const why = await linkOrReal(
        name,
        TOOLS[id].folder,
        tc.dir,
        `profile "${name}"'s ${TOOLS[id].bin} folder`,
        p.adopted === true,
      );
      if (why) return stop(why);
      if (tc.auth === 'api-key') for (const v of CREDENTIAL_ENV[id]) keep.add(v);
      if (id === 'claude' && tc.isolateConsoleProfiles === true) {
        const cdir = consoleDirOf(tc.dir, tc.consoleDir, rr, name);
        const cwhy = await linkOrReal(
          name,
          CONSOLE_FOLDER,
          cdir,
          `profile "${name}"'s Console folder`,
          p.adopted === true || tc.consoleDir !== undefined,
        );
        if (cwhy) return stop(cwhy);
      }
    }
    const entries = baseSt ? await fs.readdir(base) : [];
    for (const e of entries) {
      const known = [...TOOL_IDS.map((t: ToolId) => TOOLS[t].folder), CONSOLE_FOLDER];
      if (known.includes(e) && !planned.get(name)?.has(e)) {
        return stop(
          e === CONSOLE_FOLDER
            ? `profiles/${name}/${e} is there but profile "${name}" doesn't keep its own Console folder (isolateConsoleProfiles is off)`
            : `profiles/${name}/${e} is there but profile "${name}" has no ${e} folder in config.json`,
        );
      }
      if (['label', 'keep-env', 'held'].includes(e)) return stop(`profiles/${name}/${e} is already there`);
    }
    if (p.label !== undefined)
      steps.push({
        op: 'file',
        path: path.join(base, 'label'),
        text: `${p.label}\n`,
        note: `profiles/${name}/label: ${p.label}`,
      });
    if (keep.size)
      steps.push({
        op: 'file',
        path: path.join(base, 'keep-env'),
        text: [...keep].join('\n') + '\n',
        note: `profiles/${name}/keep-env: ${[...keep].join(', ')}`,
      });
  }

  const others = (await fs.readdir(pdir).catch(() => [] as string[])).sort();
  for (const x of others) {
    if (x.startsWith('.') || own.has(x)) continue;
    const st = await lstatOrUndefined(path.join(pdir, x));
    if (!st) continue;
    if (st.isSymbolicLink()) return stop(`profiles/${x} is a symlink (agentenv never made one there)`);
    if (!st.isDirectory()) continue;
    if (await lstatOrUndefined(path.join(pdir, x, 'held'))) return stop(`profiles/${x}/held is already there`);
    const forName = held.get(x);
    steps.push({
      op: 'file',
      path: path.join(pdir, x, 'held'),
      text: forName !== undefined ? `${forName}\n` : '',
      note:
        forName !== undefined
          ? `profiles/${x}/held: ${forName} (its folders stay here; "${forName}" links to them)`
          : `profiles/${x}/held (left by a removed profile; not a profile)`,
    });
    held.delete(x);
  }
  // A folder to hold that doesn't exist: the link to it is broken, as the old setup's folder was missing.
  for (const [x, forName] of held) notes.push(`profiles/${x} (held for "${forName}") is missing`);

  const files = rootFilesOf(setupFromConfig(config, root, rr));
  for (const [r, text] of Object.entries(files)) {
    if (text === null) continue;
    if (await lstatOrUndefined(path.join(root, r))) return stop(`${r} is already there`);
    const dir = path.dirname(path.join(root, r));
    if (dir !== root && !(await lstatOrUndefined(dir)) && !steps.some((s) => s.op === 'mkdir' && s.path === dir))
      steps.push({ op: 'mkdir', path: dir, note: `${rel(root, dir)}/` });
    steps.push({ op: 'file', path: path.join(root, r), text, note: `${r}` });
  }
  const approvals = Object.keys(config.trusted).length;
  if (approvals) notes.push(`approvals carried over: ${approvals} (every spelling)`);
  return { steps, keptInBackup, notes };
}

/** What a setup says, for comparing the old file with the new layout (aliases left out: the old file has none). */
function summary(s: Setup): string {
  const profiles: Record<string, unknown> = {};
  for (const name of Object.keys(s.profiles).sort()) {
    const e = s.profiles[name];
    if (!e || e.aliasOf !== undefined) continue;
    profiles[name] = {
      tools: Object.fromEntries(TOOL_IDS.filter((id) => e.tools[id]).map((id) => [id, e.tools[id]?.dir])),
      console: e.console?.dir ?? null,
      label: e.label ?? null,
      keepEnv: [...e.keepEnv].sort(),
    };
  }
  const sorted = (m: Record<string, string>) =>
    Object.fromEntries(Object.entries(m).sort(([a], [b]) => (a < b ? -1 : 1)));
  return JSON.stringify({
    profiles,
    global: s.global ?? null,
    trusted: sorted(s.trusted),
    rules: sorted(s.rules),
    labels: sorted(s.labels),
    settings: s.settings,
  });
}

async function backupFile(root: string, text: string): Promise<string> {
  for (let n = 1; ; n++) {
    const file = path.join(root, n === 1 ? 'config-v1.json' : `config-v1-${n}.json`);
    const old = await readTextOrUndefined(file);
    if (old === text) return file;
    if (old === undefined) {
      await writeFileAtomic(file, text, 0o600);
      return file;
    }
  }
}

async function readJournal(root: string): Promise<JournalLine[] | undefined> {
  const text = await readTextOrUndefined(path.join(root, JOURNAL));
  if (text === undefined) return undefined;
  const out: JournalLine[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as JournalLine);
    } catch {
      // a half-written last line: that step never started
    }
  }
  return out;
}

/** Takes back every journaled step, newest first: only what the migration made, never anything inside a folder. */
async function undo(root: string, journal: JournalLine[], oldText: string | undefined): Promise<void> {
  let backup: string | undefined;
  for (const j of [...journal].reverse()) {
    if (j.op === 'stub') {
      if (oldText !== undefined) await writeFileAtomic(path.join(root, CONFIG_FILE), oldText, 0o600);
    } else if (j.op === 'backup') backup = j.path;
    else if (j.op === 'symlink') {
      const st = await lstatOrUndefined(j.path);
      if (st?.isSymbolicLink() && (await fs.readlink(j.path)) === j.text) await fs.unlink(j.path);
    } else if (j.op === 'file') {
      const text = await readTextOrUndefined(j.path);
      if (text === j.text) await fs.rm(j.path, { force: true });
    } else if (j.op === 'mkdir') {
      await fs.rmdir(j.path).catch(() => undefined);
    }
  }
  if (backup !== undefined) {
    const now = await readTextOrUndefined(path.join(root, CONFIG_FILE));
    const b = await readTextOrUndefined(backup);
    if (now !== undefined && b === now) await fs.rm(backup, { force: true });
  }
  await fs.rm(path.join(root, JOURNAL), { force: true });
}

/** A journal left by an interrupted run: finished when the stub got written, else undone. */
async function recover(root: string): Promise<void> {
  const journal = await readJournal(root);
  if (!journal) return;
  const cfg = await readConfigFile(root).catch(() => ({ kind: 'broken' as const }));
  if (cfg.kind === 'stub' && journal.some((j) => j.op === 'stub')) {
    await fs.rm(path.join(root, JOURNAL), { force: true });
    return;
  }
  const backup = journal.find((j): j is { op: 'backup'; path: string } => j.op === 'backup');
  const old = backup ? await readTextOrUndefined(backup.path) : undefined;
  await undo(root, journal, old);
}

/**
 * Moves an old `config.json` setup to the folder layout (see the top of this file). Nothing to do on a root that is
 * already folders, or has no setup. `dryRun`: only the plan.
 */
export async function migrate(o: { root?: string; env?: Env; dryRun?: boolean } = {}): Promise<MigrationReport> {
  const root = rootFrom(o);
  if (o.dryRun) return migrateLocked(root, true);
  await ensureRoot(root);
  return withLock(root, () => migrateLocked(root, false));
}

async function migrateLocked(root: string, dryRun: boolean): Promise<MigrationReport> {
  if (!dryRun) await recover(root);
  const cfg = await readConfigFile(root);
  if (cfg.kind !== 'v1') return { migrated: false, steps: [], keptInBackup: [] };
  const text = cfg.text;
  const config = parseConfig(text, path.join(root, CONFIG_FILE));
  const rr = await realRoot(root);
  const p = await planMigration(root, rr, config);
  const steps = [...p.steps.map((s) => s.note), ...p.notes];
  if (p.stopped) return { migrated: false, steps, keptInBackup: p.keptInBackup, stopped: p.stopped };
  if (dryRun)
    return { migrated: false, steps: [...steps, 'config.json: the stub (written last)'], keptInBackup: p.keptInBackup };

  const journalFile = path.join(root, JOURNAL);
  const journal: JournalLine[] = [];
  const log = async (j: JournalLine) => {
    journal.push(j);
    await fs.appendFile(journalFile, JSON.stringify(j) + '\n', { mode: 0o600 });
  };
  let done = 0;
  try {
    const backup = await backupFile(root, text);
    await log({ op: 'backup', path: backup });
    for (const s of p.steps) {
      if (migrateFaults.failAfter >= 0 && done >= migrateFaults.failAfter) throw new Error('interrupted (test)');
      await log(s);
      if (s.op === 'mkdir') await ensureDir(s.path, 0o700);
      else if (s.op === 'symlink') await fs.symlink(s.text, s.path);
      else await writeFileAtomic(s.path, s.text, 0o600);
      done++;
    }
    if (migrateFaults.failAfter >= 0 && done >= migrateFaults.failAfter) throw new Error('interrupted (test)');
    await log({ op: 'stub' });
    await writeFileAtomic(path.join(root, CONFIG_FILE), STUB_TEXT, 0o600);
    const after = await readLayout(root);
    if (summary(after) !== summary(setupFromConfig(config, root, rr))) {
      await undo(root, journal, text);
      return {
        migrated: false,
        steps,
        keptInBackup: p.keptInBackup,
        stopped: 'the new layout read back differently from config.json, so every step was undone',
      };
    }
    await fs.rm(journalFile, { force: true });
    return { migrated: true, steps, keptInBackup: p.keptInBackup, backup };
  } catch (e) {
    if ((e as Error).message === 'interrupted (test)') throw e;
    await undo(root, journal, text);
    throw e;
  }
}

/** The error a change raises when the migration it needed stopped. */
export function migrationStopped(r: MigrationReport): AgentenvError {
  return new AgentenvError(
    'migration-stopped',
    `your agentenv setup couldn't move to folders, so nothing was changed: ${r.stopped ?? 'unknown reason'}`,
    { exitCode: EXIT.usage, hint: 'see: agentenv migrate --dry-run' },
  );
}
