// Extra ChatGPT accounts ("added seats"): one Codex home per seat, owned by AI-Shift.
//
// - Records: <dataDir>\codex-seats.json = { version: 1, seats: [{ id: 's2', createdAt }] }.
// - Account id `codex:s<N>`, home <dataDir>\seats\codex-s<N>, N >= 2 (the main seat is
//   `codex:main` in <dataDir>\seats\codex and is not a record here).
// - A new seat takes the smallest N that has neither a record nor a folder, so an id is never
//   reused for a different seat while the old seat's folder still exists.
// - A seat folder is deleted by ../dataFolder.ts only: links in it are taken away, never followed, and a
//   path that is not really that seat's folder is refused.

import { lstatSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deleteSeatFolder } from '../seatFolders.ts';

export interface SeatRecord {
  n: number;           // 2, 3, ...
  createdAt: number;   // epoch ms
}

export const SEATS_FILE = 'codex-seats.json';
const ID_RE = /^s(\d+)$/;

export const seatAccountId = (n: number): string => `codex:s${n}`;
export const seatDirName = (n: number): string => `codex-s${n}`;
export const seatsRoot = (dataDir: string): string => join(dataDir, 'seats');
export const seatHomeOf = (dataDir: string, n: number): string => join(seatsRoot(dataDir), seatDirName(n));

/** `codex:s<N>` -> N (N >= 2), else null. */
export function seatNumberOf(accountId: string): number | null {
  const m = /^codex:s(\d+)$/.exec(accountId);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 2 && String(n) === m[1] ? n : null;
}

/** Reads the records file. Missing = no seats; unreadable = no seats plus a warning (folders stay, so
 *  numbering still skips them). */
export function loadSeatRecords(dataDir: string, warn: (msg: string, data?: unknown) => void): SeatRecord[] {
  const file = join(dataDir, SEATS_FILE);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  try {
    const o = JSON.parse(text.replace(/^﻿/, '')) as { version?: unknown; seats?: unknown };
    if (o.version !== 1 || !Array.isArray(o.seats)) throw new Error('unexpected shape');
    const out: SeatRecord[] = [];
    for (const s of o.seats as Array<{ id?: unknown; createdAt?: unknown }>) {
      const m = typeof s?.id === 'string' ? ID_RE.exec(s.id) : null;
      const n = m ? Number(m[1]) : NaN;
      if (!m || !Number.isSafeInteger(n) || n < 2 || String(n) !== m[1]) continue;
      if (out.some((r) => r.n === n)) continue;
      out.push({ n, createdAt: typeof s.createdAt === 'number' ? s.createdAt : 0 });
    }
    return out.sort((a, b) => a.n - b.n);
  } catch (e) {
    warn('codex seat records unreadable; starting without added seats', { error: String(e) });
    return [];
  }
}

/** Atomic write (temp file + rename) of the records file. */
export async function saveSeatRecords(dataDir: string, seats: SeatRecord[]): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  const file = join(dataDir, SEATS_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  const body = { version: 1, seats: [...seats].sort((a, b) => a.n - b.n).map((s) => ({ id: `s${s.n}`, createdAt: s.createdAt })) };
  await writeFile(tmp, JSON.stringify(body, null, 2) + '\n', 'utf8');
  await rename(tmp, file);
}

/** Smallest N >= 2 with no record, no reservation and no folder. Synchronous on purpose (no race). */
export function nextSeatNumber(dataDir: string, taken: Iterable<number>): number {
  const used = new Set(taken);
  for (let n = 2; ; n++) {
    if (used.has(n)) continue;
    if (lstatSync(seatHomeOf(dataDir, n), { throwIfNoEntry: false })) continue; // also a link that leads nowhere
    return n;
  }
}

/** Deletes ONE seat folder. Throws when it is refused or when something of it stays. */
export async function deleteSeatDir(dataDir: string, n: number): Promise<void> {
  await deleteSeatFolder(dataDir, seatDirName(n));
}
