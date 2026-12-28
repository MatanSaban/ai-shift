// The user's settings in the folder of a Claude account (its "seat"): settings.json with the deny rules and the hooks,
// and CLAUDE.md with the user's instructions.
//
// A session of an account that is signed in through AI-Shift reads both from the seat. So they have to be there, and
// they have to be the user's. Nothing here writes to ~/.claude.
//   settings.json  a hard link to the file in ~/.claude where Windows can make one, else (another drive, a drive
//                  without NTFS) a copy that every check renews.
//   CLAUDE.md      one line that imports the file in ~/.claude (`importLine`). The file itself would not do: Claude
//                  Code looks for what it imports (`@RULES.md`) next to the file it reads, so in the seat, and says
//                  nothing when it is not there. An import in the user's own CLAUDE.md is read without a question
//                  (code.claude.com/docs/en/memory; tried with the installed version). The price: imports are followed
//                  four files deep, and this line is the first of the four. README.md says so.
//
// Whoever saves a settings file usually puts a new one in the place of the old one. That ends a hard link, and from
// then on the two files differ. Which of them is the newer one cannot be seen from the files, so a small file in the
// seat remembers what AI-Shift put there last (as a hash, never the text):
//   - the seat still has what was put there: the user changed the main file, and the new one is put there;
//   - the seat has something else: the user changed it in a session of this account. It stays as it is, and the
//     user is asked which of the two counts here (`chooseSettings`). AI-Shift undoes nothing by itself. The same when
//     the user deleted the main file: the account still has what it said.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BRAND } from '../../shared/brand.ts';
import { readJson, writeJsonAtomic } from '../util.ts';
import { KEEP_DAYS } from './probe.ts';

/** The files of ~/.claude that a seat has to have. */
export const LINK_FILES = ['settings.json', 'CLAUDE.md'];
/** What the user decided against stays next to the file as `<name>.<BRAND.packageName>-<ms>.bak`: this many, this long. */
export const KEEP_BACKUPS = 3;
export const KEEP_BACKUP_MS = 30 * 24 * 3600_000;

/** What AI-Shift remembers about one file of a seat. */
interface Kept {
  /** hash of what was put there last */
  put?: string;
  /** hash of the main file at that moment, where that is something else (CLAUDE.md) */
  main?: string;
  /** the user wants this account to have its own file; hash of the main file at that moment */
  own?: string;
}
/** In the place of the hash of a main file: the user has none (any more). */
const GONE = 'gone';

/**
 * One file, right now:
 *   none     the user has no such file, and AI-Shift never put one there
 *   same     the user's file is in the seat
 *   due      it has to be put there: there is none yet, or the main one changed
 *   own      this account has its own file, because the user wanted that
 *   changed  changed in a session of this account; the main file is still the one that was put there
 *   behind   the main file says something else than what the account has (or the user deleted it), and AI-Shift may
 *            not put it there
 *   missing  it cannot be read, or something else has its name
 */
type FileState = 'none' | 'same' | 'due' | 'own' | 'changed' | 'behind' | 'missing';

/** For the user: `missing` = nothing can start with this account, the others are about `chooseSettings`. */
export interface SettingsState {
  state: 'missing' | 'behind' | 'changed' | 'own';
  files: string[];
}

const memoryFile = (seatDir: string): string => path.join(seatDir, `${BRAND.packageName}-settings.json`);

function load(seatDir: string): Record<string, Kept> {
  const files = readJson<{ files?: Record<string, Kept> } | null>(memoryFile(seatDir), null)?.files;
  const out: Record<string, Kept> = {};
  for (const name of LINK_FILES) {
    const { put, main, own } = files?.[name] ?? {};
    out[name] = { ...(typeof put === 'string' ? { put } : {}), ...(typeof main === 'string' ? { main } : {}), ...(typeof own === 'string' ? { own } : {}) };
  }
  return out;
}

/** Is there anything with this name? Throws when Windows does not say. */
function isThere(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

function sameFile(a: string, b: string): boolean {
  const sa = fs.statSync(a, { bigint: true });
  const sb = fs.statSync(b, { bigint: true });
  return sa.ino === sb.ino && sa.dev === sb.dev && sa.ino !== 0n;
}

const hashOf = (p: string): string => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

/** Every sign that is safe in an import line: tried with the installed version. (`_` around a word is Markdown, `#` ends the path.) */
const PLAIN_PATH = /^(?:[\p{L}\p{M}\p{N} /:.,'()+~-]|(?<=[\p{L}\p{N}])_(?=[\p{L}\p{N}]))+$/u;

/**
 * The line that CLAUDE.md of a seat consists of: it imports the user's own one, by its full path, or as `~` when a sign
 * in that path would end or change it. null = neither is possible.
 */
export function importLine(homeClaudeDir: string): string | null {
  const full = path.join(homeClaudeDir, 'CLAUDE.md').replace(/\\/g, '/');
  if (PLAIN_PATH.test(full)) return `@${full.replace(/ /g, '\\ ')}`;
  return path.relative(homeClaudeDir, path.join(os.homedir(), '.claude')) === '' ? '@~/.claude/CLAUDE.md' : null;
}

/**
 * What can take an import line further down away from Claude Code: code, HTML, a comment, a front matter, the name of a
 * reference that has its target on the next line. Any of it above the line counts, also where it has ended before the
 * line: a question too many does no harm.
 */
const HIDES = /`|~~~|<[a-z/!?]|^\s*---|\]:[ \t]*$/im;

/** The lines of a CLAUDE.md, without what makes no difference: the mark that some editors put at the start, spaces at the end of a line. (Four in front of one make it code.) */
const linesOf = (text: string): string[] => text.replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.trimEnd());

/** Does this CLAUDE.md import the main one? As a line of its own; other lines may stand above and below it. */
function importsMain(text: string, homeClaudeDir: string): boolean {
  const lines = linesOf(text);
  const line = importLine(homeClaudeDir);
  const at = line ? lines.indexOf(line) : -1;
  return at >= 0 && !HIDES.test(lines.slice(0, at).join('\n'));
}

/** One file, right now. `main` and `file` are the hashes of the two, for the memory. */
function look(homeClaudeDir: string, seatDir: string, name: string, kept: Kept): { state: FileState; main: string; file: string } {
  const main = path.join(homeClaudeDir, name);
  const file = path.join(seatDir, name);
  try {
    const m = isThere(main) ? hashOf(main) : GONE;
    const there = isThere(file);
    const f = !there ? '' : m !== GONE && sameFile(main, file) ? m : hashOf(file);
    const answer = (state: FileState) => ({ state, main: m, file: f });
    let imported = false;
    if (name === 'CLAUDE.md' && there) {
      const text = fs.readFileSync(file, 'utf8');
      // the line leads to whatever the main file says at the moment, also when that is nothing any more
      if (linesOf(text).filter(Boolean).join('\n') === importLine(homeClaudeDir)) return answer('same');
      imported = importsMain(text, homeClaudeDir);
    } else if (there && f === m) return answer('same');
    // (when all of ~/.claude is gone, nothing starts and nothing is asked: seatGate.ts)
    if (m === GONE && (!there || (kept.put ?? kept.own) === undefined || !fs.existsSync(homeClaudeDir))) return answer('none');
    if (!there || (m !== GONE && (f === m || f === kept.put))) return answer('due');
    if (kept.own !== undefined) return answer(imported || kept.own === m ? 'own' : 'behind');
    return answer(imported || (kept.main ?? kept.put) === m ? 'changed' : 'behind');
  } catch {
    return { state: 'missing', main: GONE, file: '' };
  }
}

/** What to remember of a file that is there as it should be. */
const asPut = (it: { main: string; file: string }): Kept => ({ put: it.file, ...(it.main === it.file ? {} : { main: it.main }) });

/** `<name>.<package>-<digits><end>`: the names that only AI-Shift gives in a seat. */
const ownName = (name: string, end: string): RegExp => new RegExp(`^${name.replace(/\./g, '\\.')}\\.${BRAND.packageName}-(\\d+)\\.${end}$`);

/** Makes what belongs in the seat under this name, as the new file `next`. */
function make(homeClaudeDir: string, name: string, next: string): void {
  if (name === 'CLAUDE.md') {
    const line = importLine(homeClaudeDir);
    if (!line) throw new Error('the path of the main file cannot stand in an import');
    fs.writeFileSync(next, `${line}\n`);
    return;
  }
  const main = path.join(homeClaudeDir, name);
  // (a link to the file itself: ~/.claude/settings.json can be a link into another folder)
  try { fs.linkSync(fs.realpathSync.native(main), next); } catch { fs.copyFileSync(main, next); }
}

/**
 * Puts the user's file in the seat. The new one takes the place of the old one in one step, so a session that starts
 * in this moment finds one of them. Throws when that does not work.
 */
function put(homeClaudeDir: string, seatDir: string, name: string): void {
  const file = path.join(seatDir, name);
  const next = `${file}.${BRAND.packageName}-${crypto.randomInt(2 ** 47)}.tmp`;
  try {
    make(homeClaudeDir, name, next);
    try {
      fs.renameSync(next, file);
    } catch {
      // Windows does not replace a read-only file, or one that is being read, in one step
      const old = `${file}.${BRAND.packageName}-${crypto.randomInt(2 ** 47)}.tmp`;
      fs.renameSync(file, old);
      try {
        fs.renameSync(next, file);
      } catch (err) {
        fs.renameSync(old, file);
        throw err;
      }
      fs.unlinkSync(old);
    }
  } catch (err) {
    try { fs.unlinkSync(next); } catch { /* none was made */ }
    throw err;
  }
}

/** Deletes what is left of an interrupted `put`, and the backups that are too many or too old: files directly in the seat, by their names. */
function tidy(seatDir: string, name: string, now: number): void {
  try {
    const files = fs.readdirSync(seatDir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
    const backups = files.flatMap((n) => { const m = ownName(name, 'bak').exec(n); return m ? [{ n, at: Number(m[1]) }] : []; }).sort((a, b) => b.at - a.at);
    const gone = [...files.filter((n) => ownName(name, 'tmp').test(n)), ...backups.filter((b, i) => i >= KEEP_BACKUPS || now - b.at > KEEP_BACKUP_MS).map((b) => b.n)];
    for (const n of gone) try { fs.unlinkSync(path.join(seatDir, n)); } catch { /* busy: next time */ }
  } catch { /* next time */ }
}

export interface SettingsReport {
  created: string[];
  fixed: string[];
  /** the user has them, and they are not in the seat as they are now: nothing may start on it */
  missing: string[];
  /** the user has none */
  skipped: string[];
}

/** Puts the files in the seat that are not there yet, and renews those that the user did not change in this account. */
export function syncSettings(seatDir: string, homeClaudeDir: string, now: number): SettingsReport {
  const rep: SettingsReport = { created: [], fixed: [], missing: [], skipped: [] };
  const memory = load(seatDir);
  const before = JSON.stringify(memory);
  for (const name of LINK_FILES) {
    tidy(seatDir, name, now);
    let it = look(homeClaudeDir, seatDir, name, memory[name]);
    if (it.state === 'due') {
      const first = !fs.existsSync(path.join(seatDir, name));
      try { put(homeClaudeDir, seatDir, name); } catch { /* looked at right below */ }
      it = look(homeClaudeDir, seatDir, name, memory[name]);
      if (it.state === 'same') (first ? rep.created : rep.fixed).push(name);
    }
    if (it.state === 'same') memory[name] = asPut(it);
    else if (it.state === 'due' || it.state === 'missing') rep.missing.push(name);
    else if (it.state === 'none') rep.skipped.push(name);
  }
  if (JSON.stringify(memory) !== before) {
    // when this fails, the next check knows no more than this one did: it asks rather than undoes
    try { writeJsonAtomic(memoryFile(seatDir), { v: 1, files: memory }); } catch { /* next time */ }
  }
  return rep;
}

/** What the user should know about the settings of this account; null = they are the main ones. It only looks. */
export function settingsState(seatDir: string, homeClaudeDir: string): SettingsState | null {
  const memory = load(seatDir);
  const now = LINK_FILES.map((name) => ({ name, state: look(homeClaudeDir, seatDir, name, memory[name]).state }));
  const those = (...states: FileState[]): string[] => now.filter((f) => states.includes(f.state)).map((f) => f.name);
  const missing = those('missing', 'due');
  if (missing.length) return { state: 'missing', files: missing };
  const differ = those('behind', 'changed');
  if (differ.length) return { state: those('behind').length ? 'behind' : 'changed', files: differ };
  const own = those('own');
  return own.length ? { state: 'own', files: own } : null;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * A settings file as Claude Code reads it (tried with the installed version): UTF-8, or UTF-16 with the mark at its
 * start, which Windows PowerShell writes; strict JSON, so no comment in it and no comma too many. An empty one says
 * nothing; null = it cannot be read.
 */
function parsed(bytes: Buffer): Record<string, unknown> | null {
  try {
    const text = bytes.toString(bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
    const v: unknown = text.trim() ? JSON.parse(text) : {};
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}
function settingsOf(file: string): Record<string, unknown> | null {
  try {
    return isThere(file) ? parsed(fs.readFileSync(file)) : {};
  } catch {
    return null;
  }
}

/** The same text for the same value, in whatever order its fields stand. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join()}]`;
  if (!isObject(v)) return JSON.stringify(v) ?? 'null';
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join()}}`;
}

/** Every hook on its own, with the event and the tools it belongs to: how they are grouped does not matter. */
function hooksOf(settings: Record<string, unknown>): string[] {
  const hooks = isObject(settings.hooks) ? settings.hooks : {};
  return Object.keys(hooks).flatMap((event) => listOf(hooks[event]).filter(isObject).flatMap((group) => {
    const { matcher, hooks: each, ...rest } = group;
    return listOf(each).map((hook) => canonical([event, matcher || '*', rest, hook])); // (no matcher = every tool)
  }));
}

const permissionsOf = (settings: Record<string, unknown>): Record<string, unknown> => (isObject(settings.permissions) ? settings.permissions : {});

/**
 * The settings that change neither what Claude may do nor what runs: the model and how much it thinks, the language,
 * how Claude Code looks (code.claude.com/docs/en/settings-reference). One where that is not certain is not in the list.
 */
const HARMLESS = new Set([
  'model', 'effortLevel', 'modelSettings', 'alwaysThinkingEnabled', 'language',
  'theme', 'tui', 'verbose', 'editorMode', 'autoScrollEnabled', 'prefersReducedMotion', 'showTurnDuration', 'spinnerTipsEnabled', 'terminalProgressBarEnabled', 'timeFormat',
]);
/** The settings that are looked at on their own: in `hasAllRules`, and the periods in `keepPeriod`. */
const APART = new Set(['permissions', 'hooks', 'disableAllHooks', 'cleanupPeriodDays', 'desktopSessionCleanupPeriodDays']);

/**
 * All the others, and of `permissions` every key but the four lists. So also one that only a later Claude Code knows: a
 * question too many does no harm.
 */
const limitsOf = (settings: Record<string, unknown>): string => {
  const { allow, deny, ask, additionalDirectories, ...limits } = permissionsOf(settings);
  const others = Object.entries(settings).filter(([key]) => !HARMLESS.has(key) && !APART.has(key));
  return canonical([Object.fromEntries(others), limits]);
};

/**
 * A rule for files whose path begins with `!` is an exception: it takes files out of the rules that stand before it in
 * the same list (code.claude.com/docs/en/permissions).
 */
const isException = (rule: unknown): boolean => typeof rule === 'string' && /(?:^|\()\s*(?:\.\/)?!/.test(rule); // (Claude Code takes a `./` off first)

/**
 * Does settings.json of the account still have every deny rule, every ask rule and every hook of the main one, and the
 * same limits (another value counts as a difference, whichever of the two allows more)? Where a list of the account has
 * an exception in it, the order counts and one more rule can allow more: it has to be the same as the main one. false
 * also when nobody can tell, because one of the two files cannot be read.
 */
function hasAllRules(main: string, file: string): boolean {
  const m = settingsOf(main);
  const f = settingsOf(file);
  if (!m || !f) return false;
  const rules = (settings: Record<string, unknown>, kind: string): unknown[] => listOf(permissionsOf(settings)[kind]);
  const holds = (kind: string, there: unknown[]): boolean => {
    const [wanted, own] = [rules(m, kind), rules(f, kind)];
    return own.some(isException) ? canonical(wanted) === canonical(own) : wanted.every((r) => there.includes(r));
  };
  const forbidden = rules(f, 'deny');
  const asked = [...rules(f, 'ask'), ...(forbidden.some(isException) ? [] : forbidden)]; // forbidden is more than asked
  const hooks = new Set(hooksOf(f));
  return holds('deny', forbidden) && holds('ask', asked) && limitsOf(m) === limitsOf(f)
    && hooksOf(m).every((h) => hooks.has(h)) && Boolean(f.disableAllHooks) === Boolean(m.disableAllHooks);
}

/**
 * Has the user to answer first, before a conversation goes to this account? Yes while the main files say something that
 * the account does not have, and when a change inside the account took one of the user's rules away: in settings.json,
 * or in CLAUDE.md the line that imports the main one. Not at every change there: another model is one too, and so are
 * lines of its own next to that line. `s` = `settingsState`.
 */
export function waitsForAnswer(s: SettingsState | null, seatDir: string, homeClaudeDir: string): boolean {
  if (s?.state !== 'changed') return s?.state === 'behind';
  const lost = (name: string): boolean => {
    const file = path.join(seatDir, name);
    try {
      return name === 'CLAUDE.md' ? !importsMain(fs.readFileSync(file, 'utf8'), homeClaudeDir) : !hasAllRules(path.join(homeClaudeDir, name), file);
    } catch {
      return true;
    }
  };
  return s.files.some(lost);
}

/**
 * Is there a settings.json in the seat that Claude Code cannot read? It leaves such a file out as a whole, with every
 * rule and hook in it. In a window it asks first, and two of its three answers go on without them (tried with the
 * installed version). It can be the main file, or the one of this account.
 */
export const settingsBroken = (seatDir: string): boolean => settingsOf(path.join(seatDir, 'settings.json')) === null;

/** After how many days Claude Code deletes old conversations when no settings say it (code.claude.com/docs/en/settings-reference). */
const DEFAULT_DAYS = 30;

/** The period that these settings name; `none` when they name no period at all; a very long one when nobody can tell which. */
function daysOf(settings: Record<string, unknown> | null, none: number): number {
  if (settings && settings.cleanupPeriodDays === undefined) return none;
  const n = settings?.cleanupPeriodDays;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : KEEP_DAYS;
}

/**
 * After how many days these settings delete the conversations of the Claude app too, once `cleanupPeriodDays` is over;
 * 0 = never, and so when they do not say it (code.claude.com/docs/en/settings-reference).
 */
function appDaysOf(settings: Record<string, unknown> | null): number {
  const n = settings?.desktopSessionCleanupPeriodDays;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : 0;
}

/** The longest period that the settings of a folder name, for `keepPeriod`; 0 = none. (It can be a folder on a server: read in the background.) */
export async function folderPeriod(cwd: string | null): Promise<number> {
  if (!cwd) return 0;
  const said = await Promise.all(['settings.json', 'settings.local.json'].map((n) => fs.promises.readFile(path.join(cwd, '.claude', n)).then(parsed, () => null)));
  return Math.max(...said.map((v) => daysOf(v ?? {}, 0)));
}

/**
 * What goes with a window of Claude Code on this account, in front of its other arguments; [] = nothing. All accounts
 * share the user's conversations, and a session deletes the old ones by the settings of the account it runs on. So where
 * settings.json is not the main one, the longer period of the two counts, and a longer one of the folder it starts in:
 * this argument stands above that too. Where a period cannot be read, the window deletes nothing: Claude Code does the
 * same. The conversations of the Claude app have a period of their own, which no folder can name: it goes with the
 * window when the settings of the account name one.
 */
export function keepPeriod(seatDir: string, homeClaudeDir: string, inFolder: number): string[] {
  const main = path.join(homeClaudeDir, 'settings.json');
  const file = path.join(seatDir, 'settings.json');
  try {
    if (!isThere(file) || (isThere(main) && hashOf(main) === hashOf(file))) return [];
  } catch { /* cannot be read: the longest period */ }
  const [m, f] = [main, file].map(settingsOf);
  const periods: Record<string, number> = { cleanupPeriodDays: Math.max(inFolder, daysOf(m, DEFAULT_DAYS), daysOf(f, DEFAULT_DAYS)) };
  if (appDaysOf(f)) periods.desktopSessionCleanupPeriodDays = appDaysOf(m) && Math.max(appDaysOf(m), appDaysOf(f)); // (never is the longest)
  return ['--settings', JSON.stringify(periods)];
}

/**
 * The user's answer for the files of this account that differ from the main ones: `main` = the main ones count here
 * again (what was there stays as a backup for a while), `own` = this account keeps its own until the user says otherwise;
 * a main file that changes after that is asked about again. When the user has no main file any more, `main` = the
 * account has none either.
 */
export function chooseSettings(seatDir: string, homeClaudeDir: string, use: 'main' | 'own', now: number): void {
  const memory = load(seatDir);
  for (const name of LINK_FILES) {
    const file = path.join(seatDir, name);
    const it = look(homeClaudeDir, seatDir, name, memory[name]);
    if (it.state !== 'changed' && it.state !== 'behind' && it.state !== 'own') continue;
    if (use === 'own') {
      memory[name] = { own: it.main };
      continue;
    }
    const backup = `${file}.${BRAND.packageName}-${now}.bak`;
    fs.copyFileSync(file, backup);
    if (it.main === GONE) {
      fs.unlinkSync(file);
      memory[name] = {};
      continue;
    }
    put(homeClaudeDir, seatDir, name);
    const hash = hashOf(file);
    memory[name] = asPut({ file: hash, main: name === 'CLAUDE.md' ? it.main : hash });
  }
  writeJsonAtomic(memoryFile(seatDir), { v: 1, files: memory });
}
