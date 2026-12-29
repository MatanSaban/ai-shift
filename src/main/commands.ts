// What AI-Shift does instead of starting when it is called with one of these switches:
//   --quit         asks the running AI-Shift of this channel to quit and waits until it has let go of the data folder
//   --remove-hook  the same, then takes the automatic continue out of the Claude Code folder
//   --remove-data  the same as both, then removes the data folder and the "start with Windows" entry
// All run before Electron is ready, without window, tray or engine, and leave nothing behind. The
// uninstaller calls them (installer/installer.nsh); they work the same from a terminal. `--remove-data` asks
// nothing: the uninstaller has asked, and whoever types it means it. A program of the same user could delete
// the folder without us.
// The running AI-Shift is asked, and quits by itself. One that hangs, and gives no answer for 20 s, is ended by
// Chromium: that is how Electron's single-instance lock works. The engine writes its files in one step each
// (temp file, then rename), so even then none is left half written.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { RECORD_FILE } from '../engine/claude/autoContinue/ledger.ts';
import { ownsDataDir, RemovalRefused, removeDataFolder, type Removal } from '../engine/dataFolder.ts';

export type Command = 'quit' | 'remove-hook' | 'remove-data';

export const commandOf = (argv: string[]): Command | null => (['remove-data', 'remove-hook', 'quit'] as const).find((c) => argv.includes(`--${c}`)) ?? null;

export const EXIT = {
  done: 0,
  /** the running AI-Shift did not quit in time; nothing was removed */
  running: 3,
  /** the folder is not this app's data folder; nothing in it was touched */
  refused: 4,
  /** something of the data folder is still there */
  left: 5,
  /** a terminal window that AI-Shift opened on one of its accounts is still open; nothing was removed */
  open: 6,
  /** done, but something stays on purpose: conversations that exist nowhere else, or files that are not AI-Shift's */
  kept: 7,
  /** added to one of the others: something of the automatic continue is still in the Claude Code folder */
  inClaude: 8,
} as const;

/** The parts of Electron the commands need. */
export interface CommandHost {
  dataDir: string;
  /** The single-instance lock. When another AI-Shift has it, that one gets our command line, and quits (main.ts). */
  requestLock(): boolean;
  releaseLock(): void;
  /** seats with a terminal window that AI-Shift opened and that is still open (terminals.ts) */
  openTerminals(): string[];
  /** Takes the automatic continue out of the Claude Code folder. The paths of what is still there. */
  leaveClaude(): string[];
  removeLoginItem(): void;
  sleep(ms: number): void;
  now(): number;
}

/** What the command prints, as JSON. `conversations` and `foreign` (what stays on purpose) are full paths here. */
export interface CommandResult extends Omit<Removal, 'ok'> {
  code: number;
  reason: string | null;
  /** the seats of EXIT.open */
  open: string[];
  /** what of the automatic continue is still in the Claude Code folder */
  claude: string[];
}

const result = (): CommandResult => ({ code: EXIT.done, reason: null, links: 0, files: 0, left: [], conversations: [], foreign: [], open: [], claude: [] });

/**
 * There while an AI-Shift with this data folder runs. Windows deletes it when that one lets go of it, early in its exit:
 * the engine has written everything by then, but on a busy PC the processes can stay for a minute and more. Whoever
 * needs the program file itself waits for them too (installer/installer.nsh).
 */
const LOCK_FILE = join('electron', 'lockfile');
const QUIT_MAX_MS = 20_000;
const ASK_AGAIN_MS = 3_000;
const DELETE_TRIES = 12;

/** Ends a running AI-Shift. true = none works any more, and this process has the lock, so none can start either. */
function takeOver(h: CommandHost): boolean {
  const lock = join(h.dataDir, LOCK_FILE);
  const until = h.now() + QUIT_MAX_MS;
  while (!h.requestLock()) {
    const again = Math.min(until, h.now() + ASK_AGAIN_MS);
    do h.sleep(100);
    while (existsSync(lock) && h.now() < again);
    if (h.now() >= until) return false;
  }
  return true;
}

function quitRunning(h: CommandHost): CommandResult {
  const out = result();
  if (!existsSync(join(h.dataDir, LOCK_FILE))) return out; // nothing runs, and asking leaves no trace
  if (!takeOver(h)) return { ...out, code: EXIT.running, reason: 'the running app did not quit' };
  h.releaseLock();
  return out;
}

function removeHook(h: CommandHost): CommandResult {
  const out = quitRunning(h); // a running one would hold on to what the record said
  if (out.code === EXIT.done) out.claude = h.leaveClaude();
  return out;
}

function removeData(h: CommandHost): CommandResult {
  const out = result();
  /** A program that is just closing can hold a file for a moment. */
  const remove = (how: { keep?: string[]; emptyOnly?: boolean }): boolean => {
    for (let i = 1; ; i++) {
      const r = removeDataFolder(h.dataDir, how);
      out.links += r.links;
      out.files += r.files;
      out.left = r.left;
      out.conversations = r.conversations.map((p) => join(h.dataDir, p));
      out.foreign = r.foreign.map((p) => join(h.dataDir, p));
      if (r.ok || i === DELETE_TRIES) return r.ok;
      h.sleep(250);
    }
  };
  const somethingOpen = (): boolean => {
    out.open = h.openTerminals();
    if (out.open.length) Object.assign(out, { code: EXIT.open, reason: 'a terminal window on one of the accounts is still open' });
    return out.open.length > 0;
  };
  try {
    if (existsSync(h.dataDir)) {
      if (!ownsDataDir(h.dataDir)) throw new RemovalRefused("the folder is not this app's");
      if (somethingOpen()) return out; // before the running app is asked to quit
      if (!takeOver(h)) return { ...out, code: EXIT.running, reason: 'the running app did not quit' };
      if (somethingOpen()) { // one more, in the meantime
        h.releaseLock();
        return out;
      }
      out.claude = h.leaveClaude();
      // the record of what was made there goes last: when something is in use, the next try needs it again
      const gone = remove({ keep: [LOCK_FILE, RECORD_FILE] }) && remove({ keep: [LOCK_FILE] });
      h.releaseLock(); // the lock file is in the folder too
      if (!gone || !remove({ emptyOnly: true })) return Object.assign(out, { code: EXIT.left, reason: 'in use' });
      if (out.conversations.length || out.foreign.length) Object.assign(out, { code: EXIT.kept, reason: 'something stays on purpose' });
    } else out.claude = h.leaveClaude();
  } catch (e) {
    h.releaseLock();
    const untouched = e instanceof RemovalRefused && !out.links && !out.files; // not on a second try
    return Object.assign(out, { code: untouched ? EXIT.refused : EXIT.left, reason: e instanceof Error ? e.message : String(e) });
  }
  h.removeLoginItem(); // only now: while the data is still there, AI-Shift is still in use
  return out;
}

export function runCommand(command: Command, h: CommandHost): CommandResult {
  const out = command === 'quit' ? quitRunning(h) : command === 'remove-hook' ? removeHook(h) : removeData(h);
  // the code goes on speaking for the data, and Claude Code comes on top: neither hides the other
  return out.claude.length ? { ...out, code: out.code + EXIT.inClaude, reason: out.reason ?? 'something is still in the Claude Code folder' } : out;
}
