// The gate of a Claude seat: nothing runs on a seat that is not whole. Whatever starts Claude Code on one asks
// `seatProblem` right before: the checks in the background (`auth status`, `/usage`), a sign-in, a conversation
// that moves to the account.
//
// Why: a session uses the folders it finds in its seat. Where a link to the user's ~/.claude is missing, what it
// saves lies in the seat alone, and goes when the account is removed. In a folder that is not the seat
// AI-Shift made, it would work with somebody else's files. And without the user's settings it would do what they
// forbid. The same when the user keeps them in another folder than ~/.claude: a seat has only what is there.
//
// It only looks, at what is there right now, whoever made or repaired it (`ensureSharedBrain` in seats.ts).
import fs from 'node:fs';
import path from 'node:path';
import { seatFolder } from '../dataFolder.ts';
import { errText, isInside } from '../util.ts';
import { LINK_DIRS, samePath } from './seats.ts';
import { settingsState } from './seatSettings.ts';

export interface SeatProblem {
  /**
   * The user's text about it is `surface.cli_<what>`:
   *   folder  the seat folder is not certainly the one AI-Shift made
   *   moved   the user's Claude folder is another one than ~/.claude (`movedAway`)
   *   home    the user has no ~/.claude right now
   *   links   not every shared folder is linked
   *   settings  the user's settings.json or CLAUDE.md could not be put there (seatSettings.ts)
   */
  what: 'folder' | 'moved' | 'home' | 'links' | 'settings';
  /** for the log */
  detail: string;
}

/** A folder, also one that a link leads to. */
function isFolder(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/** `link` is a link to exactly this path, and there is a folder behind it. */
function leadsTo(link: string, target: string): boolean {
  try { return samePath(fs.readlinkSync(link), target) && isFolder(link); } catch { return false; }
}

/** The real path of a folder; of one that is not there, the one it would have. */
function realPath(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    const up = path.dirname(dir);
    return up === dir ? dir : path.join(realPath(up), path.basename(dir));
  }
}

/** A path that begins with the name of a server, also behind `\\?\UNC\`. */
const ON_SERVER = /^[\\/]{2}(?:[?.][\\/]UNC[\\/]|(?![?.][\\/]))/i;

/**
 * The folder that CLAUDE_CONFIG_DIR gives to the user's own Claude Code, by its real path; null = the variable is not
 * set. Claude Code takes the text as it stands (tried with the installed version): with a `~` in front or a space at the
 * end it is another folder; capitals, slashes, a short name (NAME~1) and a link make no difference.
 *
 * To be asked once, when AI-Shift starts: the variable stays as it is while AI-Shift runs, and a drive that does not
 * answer would hold up the whole app at every look. For the same reason a folder on a server is never looked at.
 */
export function namedFolder(configDir: string | undefined): string | null {
  if (!configDir) return null;
  return ON_SERVER.test(configDir) ? configDir : realPath(configDir);
}

/**
 * Is that another folder than ~/.claude? One of AI-Shift says nothing: then AI-Shift was started from a window that it
 * opened on an account.
 */
export function movedAway(named: string | null, homeClaudeDir: string, dataDir: string): boolean {
  if (named === null || samePath(named, homeClaudeDir)) return false;
  return !samePath(named, realPath(homeClaudeDir)) && !isInside(named, realPath(dataDir));
}

/** Why nothing may run on this seat right now; null = it is whole. `named` = `namedFolder`. */
export function seatProblem(dataDir: string, seatDir: string, homeClaudeDir: string, named: string | null = null): SeatProblem | null {
  try {
    seatFolder(dataDir, path.basename(seatDir), [homeClaudeDir]);
  } catch (err) {
    return { what: 'folder', detail: errText(err) };
  }
  if (movedAway(named, homeClaudeDir, dataDir)) return { what: 'moved', detail: 'CLAUDE_CONFIG_DIR names another folder' };
  if (!isFolder(homeClaudeDir)) return { what: 'home', detail: 'no Claude folder' };
  const apart = LINK_DIRS.filter((name) => !leadsTo(path.join(seatDir, name), path.join(homeClaudeDir, name)));
  if (apart.length) return { what: 'links', detail: apart.join() };
  const settings = settingsState(seatDir, homeClaudeDir);
  if (settings?.state === 'missing') return { what: 'settings', detail: settings.files.join() };
  return null;
}
