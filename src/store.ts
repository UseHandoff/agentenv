/**
 * Your setup on disk, like rbenv's: each profile is a folder in `<root>/profiles/`, and the rest is plain files in the
 * root (`profile`, `trusted`, `rules`, `labels`, `settings/*`). This file reads that layout into a `Setup` and writes
 * the root files back; it never writes inside a tool folder.
 *
 *   profiles/work/claude            a real folder: the tool gets <realRoot>/profiles/work/claude
 *   profiles/side/claude -> /x/y    a link to a folder kept elsewhere: the tool gets the link's own text, byte for byte
 *   profiles/w -> work              an alias (another name for a profile)
 *   profiles/old/held               a held folder: keeps real folders another profile links to; not a profile
 *
 * An old root (a `config.json` with format version 1) is read as it is, read-only (`format: 'config-v1'`); its first
 * change moves it to folders (migrate.ts). A folder-layout root keeps a stub `config.json` (version 2), so an older
 * agentenv refuses it loudly instead of reading an empty setup.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import { AgentenvError, EXIT } from './errors.ts';
import { ensureDir, lstatOrUndefined, readTextOrUndefined, statOrUndefined, writeFileAtomic } from './fsutil.ts';
import { CONFIG_FILE, CONFIG_VERSION, parseConfig } from './legacy.ts';
import { checkAdoptedPath, defaultRoot, isShellSafePath, isValidName, SYSTEM } from './paths.ts';
import { setupFromConfig, type ProfileEntry, type Setup, type ToolFolder } from './setup-model.ts';
import { TOOL_IDS, TOOLS, type ToolId } from './tools.ts';
import type { Env } from './types.ts';

/** The `config.json` format a folder-layout root keeps as a stub (an older agentenv reads only version 1). */
export const STUB_VERSION = 2;

export const STUB_TEXT =
  JSON.stringify(
    {
      version: STUB_VERSION,
      layout: 'folders',
      note: 'This agentenv setup keeps its profiles as folders in profiles/ and its settings as plain files next to this one. This file only stops older agentenv versions from reading the folder as empty.',
    },
    null,
    2,
  ) + '\n';

/** The Console folder's name in a profile (ANTHROPIC_CONFIG_DIR). */
export const CONSOLE_FOLDER = 'anthropic';

/** Files a profile folder may hold besides its tool folders. */
export const PROFILE_FILES = ['label', 'keep-env', 'held'] as const;

/** The root files, relative to the root. */
export const ROOT_FILES = {
  global: 'profile',
  trusted: 'trusted',
  rules: 'rules',
  labels: 'labels',
  labelMismatch: path.join('settings', 'label-mismatch'),
  handSet: path.join('settings', 'hand-set'),
} as const;

export function rootFrom(opts: { root?: string | undefined; env?: Env | undefined } = {}): string {
  return opts.root ?? defaultRoot(opts.env ?? process.env);
}

/** The root with symlinks resolved; real folders are spelled under it. */
export async function realRoot(root: string): Promise<string> {
  try {
    return (await fs.realpath(root)).normalize('NFC');
  } catch {
    return root.normalize('NFC');
  }
}

/** Creates the root (mode 0700) unless it exists. A symlink to a folder (dotfiles setups) is fine. */
export async function ensureRoot(root: string): Promise<void> {
  if ((await statOrUndefined(root))?.isDirectory()) return;
  await ensureDir(root, 0o700);
}

export function profilesDir(root: string): string {
  return path.join(root, 'profiles');
}

export function profilePath(root: string, name: string): string {
  return path.join(root, 'profiles', name);
}

/** Where a tool's entry sits in a profile folder. */
export function entryPath(root: string, name: string, tool: ToolId): string {
  return path.join(root, 'profiles', name, TOOLS[tool].folder);
}

/** A held folder: real folders kept for the profile that links to them (`for`), or left by `remove` (no `for`). */
export interface HeldFolder {
  name: string;
  for?: string;
  /** Its real tool folders, spelled under the real root. */
  dirs: string[];
}

/** What the layout holds besides profiles: held folders, and entries that are neither (with why). */
export interface Layout {
  held: Record<string, HeldFolder>;
  stray: Array<{ name: string; why: string }>;
  /** `config.json` as read (the stub, or an old setup), or null. */
  configText: string | null;
}

const LAYOUTS = new WeakMap<Setup, Layout>();

/** The layout details of a setup this module read (undefined for one built by hand). */
export function layoutOf(s: Setup): Layout | undefined {
  return LAYOUTS.get(s);
}

export function badSetup(file: string, what: string): AgentenvError {
  return new AgentenvError('bad-config', `${file}: ${what}`, {
    exitCode: EXIT.usage,
    hint: 'fix it by hand (see: agentenv doctor)',
  });
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The lines of a plain file that count: not empty, not a `#` comment. Each with its line number. */
function lines(text: string): Array<{ n: number; line: string }> {
  const out: Array<{ n: number; line: string }> = [];
  text.split('\n').forEach((raw, i) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '' || line.trimStart().startsWith('#')) return;
    out.push({ n: i + 1, line });
  });
  return out;
}

/** A file that holds one name (a profile or a label), or undefined when it's missing or empty. */
async function readNameFile(file: string, what: string): Promise<string | undefined> {
  const text = await readTextOrUndefined(file);
  if (text === undefined) return undefined;
  const ls = lines(text);
  if (ls.length === 0) return undefined;
  if (ls.length > 1) throw badSetup(`${file}:${ls[1]?.n}`, `holds more than one ${what}`);
  const first = ls[0];
  const name = first?.line.trim() ?? '';
  if (!isValidName(name)) throw badSetup(`${file}:${first?.n}`, `"${name.slice(0, 80)}" is not a valid ${what}`);
  return name;
}

/** "<name> <absolute folder>" lines: folder -> name. */
async function readPairs(file: string, what: string): Promise<Record<string, string>> {
  const text = await readTextOrUndefined(file);
  const out: Record<string, string> = {};
  if (text === undefined) return out;
  for (const { n, line } of lines(text)) {
    const at = line.indexOf(' ');
    const name = at < 0 ? line : line.slice(0, at);
    const folder = at < 0 ? '' : line.slice(at + 1);
    if (!isValidName(name)) throw badSetup(`${file}:${n}`, `"${name.slice(0, 80)}" is not a valid ${what}`);
    if (!isShellSafePath(folder)) throw badSetup(`${file}:${n}`, `the folder must be an absolute path`);
    out[folder] = name;
  }
  return out;
}

async function readKeepEnv(file: string): Promise<string[]> {
  const text = await readTextOrUndefined(file);
  if (text === undefined) return [];
  const out: string[] = [];
  for (const { n, line } of lines(text)) {
    const v = line.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(v))
      throw badSetup(`${file}:${n}`, `"${v.slice(0, 80)}" is not a variable name`);
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

/** Why a link's text can't be a tool folder, if it can't. */
export async function linkProblem(text: string): Promise<string | undefined> {
  if (!path.isAbsolute(text)) return `its text "${text}" is not an absolute path`;
  const check = checkAdoptedPath(text);
  if (check.errors.length) return check.errors.join('; ');
  const st = await statOrUndefined(text).catch(() => undefined);
  if (!st) return `it points at ${text}, which isn't there`;
  if (!st.isDirectory()) return `it points at ${text}, which is not a folder`;
  return undefined;
}

/** One tool entry in a profile folder: a real folder (spelled `real`), a link (its text), or nothing. */
async function readEntry(file: string, real: string): Promise<ToolFolder | undefined> {
  const st = await lstatOrUndefined(file);
  if (!st) return undefined;
  if (st.isDirectory()) return { dir: real, kind: 'real' };
  if (st.isSymbolicLink()) {
    const text = await fs.readlink(file);
    const broken = await linkProblem(text);
    return broken ? { dir: text, kind: 'link', broken } : { dir: text, kind: 'link' };
  }
  return { dir: real, kind: 'real', broken: 'it is a file, not a folder' };
}

/** The profile an alias's text names: a profile name, or `<root>/profiles/<name>`. */
function aliasTarget(text: string, root: string, rr: string): string | undefined {
  if (isValidName(text) && text !== SYSTEM) return text;
  for (const r of new Set([root, rr])) {
    const prefix = path.join(r, 'profiles') + path.sep;
    if (text.startsWith(prefix)) {
      const name = text.slice(prefix.length).replace(/\/+$/, '');
      if (isValidName(name) && name !== SYSTEM) return name;
    }
  }
  return undefined;
}

function brokenEntry(name: string, text: string, why: string): ProfileEntry {
  const tools: Partial<Record<ToolId, ToolFolder>> = {};
  for (const id of TOOL_IDS) tools[id] = { dir: text, kind: 'link', broken: why };
  return { name, tools, keepEnv: [] };
}

/** A setup with nothing in it (a root that doesn't exist yet). */
export function emptySetup(root: string, realRootPath: string): Setup {
  return {
    format: 'folders',
    root,
    realRoot: realRootPath,
    profiles: {},
    trusted: {},
    rules: {},
    labels: {},
    settings: { labelMismatch: 'warn', respectHandSetEnv: true },
  };
}

/** `config.json` as found: none, the folder layout's stub, or an old setup's text. A broken or newer one is refused. */
export async function readConfigFile(root: string): Promise<{ kind: 'none' } | { kind: 'stub' | 'v1'; text: string }> {
  const file = path.join(root, CONFIG_FILE);
  const text = await readTextOrUndefined(file);
  if (text === undefined) return { kind: 'none' };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw badSetup(file, `not valid JSON (${(e as Error).message})`);
  }
  if (!isObject(raw)) throw badSetup(file, 'must be a JSON object');
  if (raw.version === CONFIG_VERSION) return { kind: 'v1', text };
  if (raw.version === STUB_VERSION && raw.layout === 'folders') return { kind: 'stub', text };
  if (typeof raw.version === 'number' && Number.isInteger(raw.version) && raw.version > STUB_VERSION)
    throw new AgentenvError(
      'newer-config',
      `${file}: made by a newer agentenv ("version" ${raw.version}; this one reads up to ${STUB_VERSION})`,
      { exitCode: EXIT.usage, hint: 'update agentenv; this one never writes over a newer setup' },
    );
  throw badSetup(file, `unsupported "version" ${JSON.stringify(raw.version)}`);
}

/**
 * Reads your setup. A missing root reads as empty (nothing is written); an old `config.json` is read as it is
 * (`format: 'config-v1'`); a broken file or line, or a setup from a newer agentenv, is refused ('bad-config',
 * 'newer-config'), never skipped.
 */
export async function readLayout(root: string): Promise<Setup> {
  const rr = await realRoot(root);
  const cfg = await readConfigFile(root);
  if (cfg.kind === 'v1') {
    const s = setupFromConfig(parseConfig(cfg.text, path.join(root, CONFIG_FILE)), root, rr);
    LAYOUTS.set(s, { held: {}, stray: [], configText: cfg.text });
    return s;
  }
  const s = emptySetup(root, rr);
  const layout: Layout = { held: {}, stray: [], configText: cfg.kind === 'stub' ? cfg.text : null };
  LAYOUTS.set(s, layout);
  if (!(await statOrUndefined(root))?.isDirectory()) return s;

  const global = await readNameFile(path.join(root, ROOT_FILES.global), 'profile name');
  if (global !== undefined && global !== SYSTEM) s.global = global;
  s.trusted = await readPairs(path.join(root, ROOT_FILES.trusted), 'profile name');
  s.rules = await readPairs(path.join(root, ROOT_FILES.rules), 'profile name');
  s.labels = await readPairs(path.join(root, ROOT_FILES.labels), 'label');
  const mm = await readNameFile(path.join(root, ROOT_FILES.labelMismatch), 'setting');
  if (mm !== undefined) {
    if (mm !== 'warn' && mm !== 'block' && mm !== 'off')
      throw badSetup(path.join(root, ROOT_FILES.labelMismatch), 'must be warn, block or off');
    s.settings.labelMismatch = mm;
  }
  const hs = await readNameFile(path.join(root, ROOT_FILES.handSet), 'setting');
  if (hs !== undefined) {
    if (hs !== 'respect' && hs !== 'ignore')
      throw badSetup(path.join(root, ROOT_FILES.handSet), 'must be respect or ignore');
    s.settings.respectHandSetEnv = hs === 'respect';
  }

  const pdir = profilesDir(root);
  const names = (await fs.readdir(pdir).catch(() => [] as string[])).sort();
  const aliases: Array<{ name: string; target: string; text: string }> = [];
  for (const name of names) {
    if (name.startsWith('.')) continue; // temp files, .DS_Store
    if (!isValidName(name) || name === SYSTEM) {
      layout.stray.push({ name, why: `"${name}" is not a valid profile name` });
      continue;
    }
    const p = path.join(pdir, name);
    const st = await lstatOrUndefined(p);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      const text = await fs.readlink(p);
      const target = aliasTarget(text, root, rr);
      if (target === undefined) {
        const why = `profiles/${name} is a link to ${text}, which is not a profile (a whole profile can't be kept elsewhere: link its tool folders instead)`;
        s.profiles[name] = brokenEntry(name, text, why);
        layout.stray.push({ name, why });
      } else aliases.push({ name, target, text });
      continue;
    }
    if (!st.isDirectory()) {
      layout.stray.push({ name, why: `profiles/${name} is a file, not a folder` });
      continue;
    }
    const heldText = await readTextOrUndefined(path.join(p, 'held'));
    if (heldText !== undefined) {
      const heldFor = await readNameFile(path.join(p, 'held'), 'profile name');
      const dirs: string[] = [];
      for (const id of [...TOOL_IDS.map((t) => TOOLS[t].folder), CONSOLE_FOLDER]) {
        const e = await lstatOrUndefined(path.join(p, id));
        if (e?.isDirectory()) dirs.push(path.join(rr, 'profiles', name, id));
      }
      layout.held[name] = { name, ...(heldFor !== undefined && { for: heldFor }), dirs };
      if (heldFor !== undefined) aliases.push({ name, target: heldFor, text: heldFor });
      continue;
    }
    const tools: Partial<Record<ToolId, ToolFolder>> = {};
    for (const id of TOOL_IDS) {
      const e = await readEntry(entryPath(root, name, id), path.join(rr, 'profiles', name, TOOLS[id].folder));
      if (e) tools[id] = e;
    }
    const console = await readEntry(path.join(p, CONSOLE_FOLDER), path.join(rr, 'profiles', name, CONSOLE_FOLDER));
    const label = await readNameFile(path.join(p, 'label'), 'label');
    const keepEnv = await readKeepEnv(path.join(p, 'keep-env'));
    s.profiles[name] = {
      name,
      tools,
      ...(console && { console }),
      ...(label !== undefined && { label }),
      keepEnv,
    };
  }
  for (const a of aliases) {
    const target = Object.hasOwn(s.profiles, a.target) ? s.profiles[a.target] : undefined;
    if (target && target.aliasOf === undefined && !aliases.some((b) => b.name === a.target)) {
      s.profiles[a.name] = { name: a.name, aliasOf: a.target, tools: {}, keepEnv: [] };
    } else {
      const why = target
        ? `profiles/${a.name} names "${a.target}", which is itself another name (an alias chain or loop)`
        : `profiles/${a.name} names "${a.target}", which isn't a profile`;
      s.profiles[a.name] = brokenEntry(a.name, a.text, why);
      layout.stray.push({ name: a.name, why });
    }
  }
  return s;
}

const HEADERS: Record<'trusted' | 'rules' | 'labels', string> = {
  trusted: '# Approved .agentenv files: "<profile> <folder>", one a line. Edit with: agentenv trust, agentenv local',
  rules: '# Folder rules: "<profile> <folder>", one a line. Edit with: agentenv local --no-file',
  labels: '# Folder labels: "<label> <folder>", one a line. Edit with: agentenv label',
};

function pairsText(kind: 'trusted' | 'rules' | 'labels', map: Record<string, string>): string | null {
  const keys = Object.keys(map).sort();
  if (!keys.length) return null;
  return [HEADERS[kind], ...keys.map((k) => `${map[k] ?? ''} ${k}`)].join('\n') + '\n';
}

/** The root files a setup stands for: relative path -> text (null: no file). */
export function rootFilesOf(s: Setup): Record<string, string | null> {
  return {
    [ROOT_FILES.global]: s.global !== undefined && s.global !== SYSTEM ? `${s.global}\n` : null,
    [ROOT_FILES.trusted]: pairsText('trusted', s.trusted),
    [ROOT_FILES.rules]: pairsText('rules', s.rules),
    [ROOT_FILES.labels]: pairsText('labels', s.labels),
    [ROOT_FILES.labelMismatch]: s.settings.labelMismatch === 'warn' ? null : `${s.settings.labelMismatch}\n`,
    [ROOT_FILES.handSet]: s.settings.respectHandSetEnv ? null : 'ignore\n',
  };
}

/** Writes the root files that differ between two snapshots (rootFilesOf), each atomically. */
export async function writeRootFiles(
  root: string,
  before: Record<string, string | null>,
  after: Record<string, string | null>,
): Promise<string[]> {
  const changed: string[] = [];
  for (const [rel, text] of Object.entries(after)) {
    if (before[rel] === text) continue;
    const file = path.join(root, rel);
    if (text === null) await fs.rm(file, { force: true });
    else {
      await ensureDir(path.dirname(file), 0o700);
      await writeFileAtomic(file, text, 0o600);
    }
    changed.push(rel);
  }
  return changed;
}

/** Writes (or, with undefined or an empty list, removes) one of a profile folder's own files. */
export async function writeProfileFile(
  root: string,
  name: string,
  file: 'label' | 'keep-env' | 'held',
  value: string | readonly string[] | undefined,
): Promise<void> {
  const f = path.join(profilePath(root, name), file);
  const text =
    value === undefined
      ? null
      : typeof value === 'string'
        ? `${value}\n`
        : value.length
          ? value.join('\n') + '\n'
          : null;
  if (text === null && file !== 'held') await fs.rm(f, { force: true });
  else await writeFileAtomic(f, text ?? '', 0o600);
}

/** Makes sure the stub `config.json` is there (a folder-layout root always keeps it). */
export async function ensureStub(root: string): Promise<void> {
  const cfg = await readConfigFile(root);
  if (cfg.kind === 'none') await writeFileAtomic(path.join(root, CONFIG_FILE), STUB_TEXT, 0o600);
}
