// The stored briefs (<dataDir>\handoffs): how long they stay, and how they go.
//
// A brief quotes a conversation, so it does not stay for ever: BRIEF_KEEP_MS after its move ended it is deleted, also
// when the move failed or was cancelled. A brief of the copy button belongs to no move and counts from when it was
// written. The settings also have a button that deletes them all at once.
import { deleteFile, filesOf, ownFolder } from '../ownFiles.ts';
import { plainFs as fs } from '../plainFs.ts';

export const BRIEF_FOLDER = 'handoffs';
export const BRIEF_KEEP_MS = 7 * 24 * 3600_000;
/** How often the engine looks for briefs that are too old. */
export const BRIEF_SWEEP_EVERY_MS = 3600_000;
/** A half-written file of an interrupted write (util.ts writeTextAtomic) is as private as a brief: it goes after this. */
const TMP_KEEP_MS = 10 * 60_000;

/** `briefFileName` (prompt.ts), "copy-" = made for the copy button. */
const BRIEFS = /^(?:copy-)?\d{8}-\d{6}-[A-Za-z0-9]{0,8}\.md(?:\.\d+\.[0-9a-f]+\.tmp)?$/i;

/** What a transfer record says about its brief. */
export interface BriefUse {
  /** file name of the brief */
  name: string;
  /** the move still runs or waits: its brief stays */
  active: boolean;
  /** when the move ended */
  endedAt: number;
}

/**
 * Deletes what is too old. The records of finished moves are dropped after a few days (rules.ts pruneRecords), so the
 * end of a move is also kept as the time of the file: this has to run before records are dropped.
 */
export function sweepBriefs(dataDir: string, now: number, uses: BriefUse[]): number {
  const dir = ownFolder(dataDir, BRIEF_FOLDER);
  if (!dir) return 0;
  let gone = 0;
  for (const f of filesOf(dir, BRIEFS)) {
    const mine = uses.filter((u) => u.name.toLowerCase() === f.name.toLowerCase());
    if (mine.some((u) => u.active)) continue;
    // (a time ahead of the clock was written by a wrong clock: it counts from now)
    const since = Math.min(now, Math.max(f.at, ...mine.map((u) => u.endedAt)));
    if (now - since >= (/\.tmp$/i.test(f.name) ? TMP_KEEP_MS : BRIEF_KEEP_MS)) {
      if (deleteFile(f.path)) gone++;
    } else if (Math.abs(since - f.at) > 1000) {
      try { fs.lutimesSync(f.path, since / 1000, since / 1000); } catch { /* the next round tries again */ }
    }
  }
  return gone;
}

/** Deletes every stored brief. `left` = files that another program holds. */
export function deleteBriefs(dataDir: string): { deleted: number; left: number } {
  const res = { deleted: 0, left: 0 };
  const dir = ownFolder(dataDir, BRIEF_FOLDER);
  if (dir) for (const f of filesOf(dir, BRIEFS)) if (deleteFile(f.path)) res.deleted++; else res.left++;
  return res;
}
