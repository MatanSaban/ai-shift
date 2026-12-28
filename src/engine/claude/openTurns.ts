// Does a turn that a session record calls open still run?
//
// The Claude app writes into a record when a turn begins and takes that out when it ends. When the app ends first, the
// record goes on saying "open": the conversation would count as working, and could not be moved, until the app starts
// again. So an open turn counts only while the app that wrote it runs.
//
// The app holds a file `lockfile` in its profile folder while it runs: made when it starts, deleted by Windows together
// with the program. No file = the app does not run. A file that is newer than the turn = the app was started again since.
// After a power cut the file is still there, and the turn counts as open until the app was started once. The start of
// Windows would tell sooner, but it is only known as the clock minus the uptime: a clock that is set forward moves it
// past a turn that runs.
//
// A turn that is taken for over lets a second copy work on the same files; one that is taken for open only makes the
// user wait. So whatever is not certain counts as open:
//   - a missing file says nothing about a profile in which it was never seen (NOTE_FILE remembers the others), nor about
//     one whose records change while it is missing: that app works without the file;
//   - an answer other than "there is no such file", or a time ahead of the clock, says nothing;
//   - Claude Code can outlive the app for the step it is in: the conversation has to be quiet for QUIET_MS as well.
// The profile folders are only read.
import fs from 'node:fs';
import path from 'node:path';
import type { ProviderContext } from '../../shared/contract.ts';
import { errText, readJson, writeJsonAtomic } from '../util.ts';

const LOCK_FILE = 'lockfile';
/** The profile folders in which the file was seen. In AI-Shift's data folder. */
const NOTE_FILE = 'claude-app-locks.json';
/** Longer than one step of Claude Code goes on without a word. */
export const QUIET_MS = 15 * 60_000;

/** A look at the app of one profile folder. It comes before the look at its records. */
export interface AppLook {
  /** a record of the folder changed since the last look */
  written(): void;
  /** does a turn that a record calls open since `since` still run? `lastWrite` = when something was last written into the conversation */
  isOpen(since: number, lastWrite: () => number): boolean;
}

/** When the app of this folder was started; null = it does not run, undefined = not known. */
function runsSince(folder: string, now: number): number | null | undefined {
  try {
    // the last write: nothing writes into the file while the app runs. Its creation time can be that of the file
    // before, when that one was still there or was deleted only seconds ago
    const at = fs.lstatSync(path.join(folder, LOCK_FILE)).mtimeMs;
    return at > 0 && at <= now ? at : undefined;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined;
  }
}

export function createOpenTurns(o: Pick<ProviderContext, 'dataDir' | 'now' | 'log'>): (folder: string) => AppLook {
  const noteFile = path.join(o.dataDir, NOTE_FILE);
  const noted = readJson<{ folders?: unknown } | null>(noteFile, null)?.folders;
  const seen = new Set<string>(Array.isArray(noted) ? noted.filter((f) => typeof f === 'string') : []);
  /** folders without the file at the last look */
  const missing = new Set<string>();

  function note(folder: string, there: boolean): void {
    if (seen.has(folder) === there) return;
    if (there) seen.add(folder);
    else seen.delete(folder);
    try { writeJsonAtomic(noteFile, { version: 1, folders: [...seen] }); } catch (err) { o.log('warn', 'could not save which profiles have a lock file', errText(err)); }
  }

  return (folder) => {
    const since = runsSince(folder, o.now());
    const stillMissing = since === null && missing.has(folder);
    if (since === null) missing.add(folder);
    else missing.delete(folder);
    if (typeof since === 'number') note(folder, true);
    return {
      written() {
        if (stillMissing) note(folder, false);
      },
      isOpen(turn, lastWrite) {
        const gone = since === null ? seen.has(folder) : since !== undefined && turn < since;
        return !gone || o.now() - Math.max(turn, lastWrite()) <= QUIET_MS;
      },
    };
  };
}
