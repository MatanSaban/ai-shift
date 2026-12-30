// Small shared helpers for the engine: atomic JSON files, ids, path guards.
// The file functions are synchronous on purpose: the files are tiny and writes must be atomic. Only a folder of the
// user is asked about in the background (`folderExists`): it can be anywhere.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEV } from '../shared/build.ts';
import { BRAND } from '../shared/brand.ts';

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

/** Read a JSON file; any failure (missing, partial, invalid) returns the fallback. */
export function readJson<T>(file: string, fallback: T): T {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) return fallback;
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** Write JSON atomically: temp file in the same folder, then rename over the target. */
export function writeJsonAtomic(file: string, value: unknown): void {
  writeTextAtomic(file, JSON.stringify(value, null, 2));
}

/**
 * Write a text file atomically. The content is on the disk before the rename: after a power cut the target is the
 * old file or the new one, never an empty one.
 */
export function writeTextAtomic(file: string, text: string): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, text, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

/** How long a folder may take to say that it is there. */
export const FOLDER_ANSWER_MS = 5000;
/** Folders that have not answered yet, asked about once: every open question holds one of the few threads Node reads files with. */
const asked = new Map<string, Promise<FolderAnswer>>();
/** gone = Windows says that nothing is there, or no folder; unclear = it says something else, or nothing in time */
type FolderAnswer = 'there' | 'gone' | 'unclear';

/**
 * Is there a folder at this path? The engine runs in the process that also moves the bar, and Windows can take a minute
 * to say that a server does not answer. So the question waits in the background, and no answer in time means no.
 */
export async function folderExists(dir: string | null, limitMs = FOLDER_ANSWER_MS): Promise<boolean> {
  return (await askFolder(dir, limitMs)) === 'there';
}

/** A path with a drive letter. Of a folder on a server, or below no drive, the disk of this PC says nothing certain. */
export const onDrive = (dir: string | null): boolean => dir !== null && /^[A-Za-z]:[\\/]/.test(dir);

/** Is it certain that there is no folder at this path? No answer in time does not say so, and only a drive is asked. */
export async function folderGone(dir: string | null, limitMs = FOLDER_ANSWER_MS): Promise<boolean> {
  return onDrive(dir) && (await askFolder(dir, limitMs)) === 'gone';
}

async function askFolder(dir: string | null, limitMs: number): Promise<FolderAnswer> {
  if (!dir || !path.isAbsolute(dir)) return 'unclear';
  let answer = asked.get(dir);
  if (!answer) {
    answer = fs.promises.stat(dir)
      .then((s): FolderAnswer => (s.isDirectory() ? 'there' : 'gone'), (err): FolderAnswer => (/^(ENOENT|ENOTDIR)$/.test(err?.code) ? 'gone' : 'unclear'))
      .finally(() => asked.delete(dir));
    asked.set(dir, answer);
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([answer, new Promise<FolderAnswer>((r) => { timer = setTimeout(r, limitMs, 'unclear'); })]);
  } finally {
    clearTimeout(timer);
  }
}

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
}

/** First 8 characters of a uuid-like id (account / org ids are shown this way everywhere). */
export function id8(id: string): string {
  return String(id).replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toLowerCase();
}

export function shortHash(text: string, len = 12): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, len);
}

/** True when `child` is `parent` itself or lies below it (case-insensitive on Windows). */
export function isInside(child: string, parent: string): boolean {
  const c = path.resolve(child);
  const p = path.resolve(parent);
  const win = process.platform === 'win32';
  const cc = win ? c.toLowerCase() : c;
  const pp = win ? p.toLowerCase() : p;
  if (cc === pp) return true;
  const withSep = pp.endsWith(path.sep) ? pp : pp + path.sep;
  return cc.startsWith(withSep);
}

/**
 * AI-Shift's data dir: <local app data>\<BRAND.dataFolder>, and nothing the app is started with can move it.
 * The app hands in the local app data folder as Windows itself answers it (src/main/knownFolder.ts);
 * without that (the inspection CLI) the variables of the environment count. Dev builds: env SHIFT_DATA_DIR first.
 */
export function resolveDataDir(env: Record<string, string | undefined>, localAppData: string | null = null): string {
  const override = DEV ? env.SHIFT_DATA_DIR : undefined;
  if (override && override.trim()) return path.resolve(override.trim());
  const local = localAppData || env.LOCALAPPDATA || path.join(env.USERPROFILE || env.HOME || os.homedir(), 'AppData', 'Local');
  return path.join(local, BRAND.dataFolder);
}

/** On a normal quit a check that runs on a seat may end by itself for this long (`Provider.stop`). */
export const QUIT_GRACE_MS = 2000;

/**
 * What an account shows (`AccountState.seat.note`) when the check of its sign-in took too long `times` times in a
 * row. Such a check says nothing about the sign-in: the status stays, and it is tried again after a minute.
 */
export const lateNote = (times: number): { note?: string } => (times < 3 ? {} : { note: 'seat.auth_status_timeout' });

export function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Is this error text an i18n key ('codex.not_installed')? Texts of the system and of programs are not. */
export function isTextKey(text: string): boolean {
  return /^[a-z]+(?:\.[a-z0-9_]+)+$/.test(text);
}

/** Errors whose own text (an i18n key) tells the user what happened. */
const TELLING = new Set(['account.folder_refused', 'account.disconnect_in_use', 'program.refused', 'transfer.no_cwd']);

/** What the user gets to see of an error: its own text when it is one of these, else `general` (the log has the rest). */
export function errKey(err: unknown, general: string): string {
  const text = errText(err);
  return TELLING.has(text) ? text : general;
}

export function clampNumber(v: unknown, min: number, max: number): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.min(max, Math.max(min, v));
}

/** Compare dotted version strings numerically ("2.1.10" > "2.1.9"). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = b.split(/[^0-9]+/).filter(Boolean).map(Number);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}
