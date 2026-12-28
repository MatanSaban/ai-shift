// Daily log at <dataDir>\logs\<BRAND.packageName>-<YYYY-MM-DD>.log (main process and engine),
// mirrored to the console. Every line goes through scrub.ts, which says what may stand in it.
// A day's file that is full becomes `...-<YYYY-MM-DD>.1.log`, in the place of an older one of that day. What is
// older than KEEP_LOGS_MS goes, at the start and every few hours.
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { deleteFile, filesOf, ownFolder } from '../engine/ownFiles.ts';
import { BRAND } from '../shared/brand.ts';
import { DEV } from '../shared/build.ts';
import { cleanText, scrub } from './scrub.ts';

export type Level = 'debug' | 'info' | 'warn' | 'error';
export type Log = (level: Level, msg: string, data?: unknown) => void;

export const LOG_FOLDER = 'logs';
export const KEEP_LOGS_MS = 14 * 24 * 3600_000;
/** The most that one file holds: together with the one before it, a day has twice as much. */
export const MAX_LOG_BYTES = 2 * 1024 * 1024;
const SWEEP_EVERY_MS = 6 * 3600_000;
const MAX_LINE = 4000;

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function logFileName(d: Date): string {
  return `${BRAND.packageName}-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.log`;
}

const fullName = (name: string): string => name.replace(/\.log$/, '.1.log');
const OWN_NAME = new RegExp(`^${BRAND.packageName}-(\\d{4})-(\\d\\d)-(\\d\\d)(?:\\.1)?\\.log$`);

/** Deletes the log files that are too old (by the day in the name; one from a day far ahead was written under a wrong clock). Returns how many. */
export function sweepLogs(dataDir: string, now: number): number {
  const dir = ownFolder(dataDir, LOG_FOLDER);
  if (dir === null) return 0;
  return filesOf(dir, OWN_NAME).filter((f) => {
    const [, y, m, d] = OWN_NAME.exec(f.name)!.map(Number);
    return Math.abs(now - new Date(y, m - 1, d).getTime()) > KEEP_LOGS_MS && deleteFile(f.path);
  }).length;
}

/** The folders this process writes logs to: the file in use and its size, shared by the logs of the parts of the app. */
const open = new Map<string, { file: string; size: number }>();

function write(dir: string, name: string, line: string): void {
  const at = open.get(dir)!;
  const file = join(dir, name);
  if (at.file !== file) {
    at.file = file;
    try { at.size = statSync(file).size; } catch { at.size = 0; }
  }
  const bytes = Buffer.byteLength(line);
  if (at.size > 0 && at.size + bytes > MAX_LOG_BYTES) {
    renameSync(file, join(dir, fullName(name))); // when this fails the line is not written: a log does not grow without end
    at.size = 0;
  }
  appendFileSync(file, line);
  at.size += bytes;
}

export function createLog(dataDir: string, source = 'main', now: () => Date = () => new Date()): Log {
  const dir = join(dataDir, LOG_FOLDER);
  if (!open.has(dir)) {
    open.set(dir, { file: '', size: 0 });
    try { mkdirSync(dir, { recursive: true }); } catch { /* then there is no log */ }
    const sweep = (): void => {
      try { sweepLogs(dataDir, now().getTime()); } catch { /* next time */ }
    };
    sweep();
    setInterval(sweep, SWEEP_EVERY_MS).unref();
  }
  return (level, msg, data) => {
    if (level === 'debug' && !(DEV && process.env.SHIFT_DEBUG)) return;
    const at = now();
    const line = `${at.toISOString()} ${level.toUpperCase().padEnd(5)} [${source}] ${cleanText(msg)}${data === undefined ? '' : ` ${scrub(data)}`}`.slice(0, MAX_LINE);
    console.log(line);
    try {
      write(dir, logFileName(at), `${line}\n`);
    } catch {
      /* logging must never take the app down */
    }
  };
}
