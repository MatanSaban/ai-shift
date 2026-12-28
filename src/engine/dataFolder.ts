// The data folder: whether it is AI-Shift's own, and how it, or one seat in it, is removed.
//
// Why removing is more than one recursive delete: a seat holds junctions into ~/.claude (projects, skills,
// hooks...) and a hard link to its settings.json (claude/seatSettings.ts). A delete that goes through
// one of them destroys the user's own Claude data. So nothing here deletes recursively:
//   1. A link is whatever the listing of its folder calls one: junctions, symbolic links and mounted
//      volumes. Nothing else is asked about it: `lstat` alone calls a volume a plain folder, and of a link to a
//      volume that is not there it says "unknown" or even "nothing". A file that has a second name somewhere
//      (hard link) and a folder whose real path is not its own path are links too. When Windows does not say
//      where a folder really is, the removal is refused: "unknown" is never taken for "plain folder".
//   2. First every link is unlinked. None is ever followed, and each one has to be gone from the listing. One
//      that stays ends the removal right there, with everything else still in place.
//   3. A fresh scan must find no link any more.
//   4. Only then the files are deleted, one by one, and the folders, which have to be empty by then. Each
//      folder is checked once more before its files go. A folder that is swapped for a link within that
//      moment is not noticed; only a program of the same user could do it, and that one can delete the
//      files behind the link itself.
// What stays on purpose, untouched and named in the result:
//   - conversations that exist nowhere else. A Claude seat keeps them in the user's own ~/.claude, through a
//     link; one with a real `projects` folder with something in it holds the only copy;
//   - names directly in the data folder that AI-Shift does not make.
// Synchronous on purpose: `--remove-data` runs before Electron is ready (src/main/commands.ts). A file that
// another program still holds stays behind and is reported in `left`; the callers try again.
import type { BigIntStats, Dirent } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BRAND } from '../shared/brand.ts';
import { plainFs as fs } from './plainFs.ts';
import { ensureDir, isInside, readJson, writeJsonAtomic } from './util.ts';

/** Says that the folder belongs to this app. */
export const OWNER_FILE = 'data-folder.json';
/** Terminal windows that AI-Shift opened on one of its seats (src/main/terminals.ts). */
export const TERMINALS_FILE = 'open-terminals.json';

/** What AI-Shift creates directly in its data folder: also temp files of an interrupted write, and a settings file that could not be read (settingsFile.ts). */
const OWN_NAMES = /^((settings|engine-state|activity|claude-[a-z-]+|codex-seats|data-folder|open-terminals)\.json(\.\d+(\.[0-9a-f]{8})?\.tmp)?|settings\.json\.bad|electron|logs|cache|probe-cwd|handoffs|seats)$/i;
const SEAT_NAMES = /^(claude-[0-9a-z]{8}|codex|codex-s\d+)$/;

const isWin = process.platform === 'win32';
const sameText = (a: string, b: string): boolean => (isWin ? a.toLowerCase() === b.toLowerCase() : a === b);

/** The path is not one that may be removed. Nothing was touched. */
export class RemovalRefused extends Error {
  /** the folder that is the reason */
  at: string | null;
  constructor(message: string, at: string | null = null) {
    super(message);
    this.at = at;
  }
}

const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException).code ?? 'unknown error';

// Three questions about a path. No answer from Windows = refused (1 above).

/** null = there is nothing */
function lstat(p: string): BigIntStats | null {
  try {
    return fs.lstatSync(p, { bigint: true });
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return null;
    throw new RemovalRefused(`Windows does not say what "${path.basename(p)}" is (${codeOf(e)})`, p);
  }
}

/** The path with every link on the way resolved, as Windows itself answers it. */
function realPath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch (e) {
    throw new RemovalRefused(`Windows does not say where "${path.basename(p)}" really is (${codeOf(e)})`, p);
  }
}

function entriesOf(dir: string): Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return []; // gone in the meantime
    throw new RemovalRefused(`"${path.basename(dir)}" cannot be listed (${codeOf(e)})`, dir);
  }
}

/** What an entry `e` of a real folder is, by the rules of 1 above; `p` = its path. null = gone in the meantime. */
function kindOf(p: string, e: Dirent): 'link' | 'folder' | 'file' | null {
  if (e.isSymbolicLink()) return 'link';
  const st = lstat(p);
  if (!st) return null;
  if (st.isSymbolicLink()) return 'link';
  if (!st.isDirectory()) return st.nlink > 1n ? 'link' : 'file';
  try {
    return sameText(realPath(p), p) ? 'folder' : 'link';
  } catch (err) {
    if (!lstat(p)) return null;
    throw err;
  }
}

interface OwnerFile {
  v: 1;
  /** app id (src/shared/brand.ts) */
  app: string;
  /** one-time messages the user has seen (`firstTime`) */
  told?: string[];
}

const readOwner = (dir: string): Partial<OwnerFile> | null => readJson<Partial<OwnerFile> | null>(path.join(dir, OWNER_FILE), null);

/** Names directly in the folder that AI-Shift does not make. */
export const foreignNames = (dir: string): string[] => fs.readdirSync(dir).filter((n) => !OWN_NAMES.test(n));

/**
 * Is the folder this app's? The owner file says so. A folder that lost it still is, when every name in it is
 * one that AI-Shift makes and there is a sign that no other program leaves: the engine's state file, or `seats`
 * with nothing but seats in it (a terminal can write its seat again after everything was removed, and a
 * removal can leave conversations there).
 */
export function ownsDataDir(dir: string, app: string = BRAND.appId): boolean {
  const owner = readOwner(dir);
  if (owner?.app !== undefined) return owner.app === app;
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => !sameText(n, OWNER_FILE));
    if (!names.length || !names.every((n) => OWN_NAMES.test(n))) return false;
    if (names.includes('engine-state.json')) return true;
    if (!names.includes('seats')) return false;
    const seats = fs.readdirSync(path.join(dir, 'seats'));
    return seats.length ? seats.every((n) => SEAT_NAMES.test(n)) : names.length === 1;
  } catch {
    return false; // not there, or not a folder
  }
}

/** true the first time it is asked about `what`; the owner file remembers it. */
export function firstTime(dir: string, what: string): boolean {
  const owner = readOwner(dir);
  if (!owner?.app || owner.told?.includes(what)) return false;
  writeJsonAtomic(path.join(dir, OWNER_FILE), { ...owner, told: [...(owner.told ?? []), what] });
  return true;
}

/**
 * Take the folder over at start: 'ours' (new, empty, or already this app's: `ownsDataDir`) or 'foreign'
 * (another program's folder: nothing is written to it).
 */
export function claimDataDir(dir: string, app: string = BRAND.appId): 'ours' | 'foreign' {
  ensureDir(dir);
  if (readOwner(dir)?.app === app) return 'ours';
  if (fs.readdirSync(dir).length > 0 && !ownsDataDir(dir, app)) return 'foreign';
  writeJsonAtomic(path.join(dir, OWNER_FILE), { v: 1, app } satisfies OwnerFile);
  return 'ours';
}

export interface Removal {
  /** everything that had to go is gone; what `keep` names and what stays on purpose does not count */
  ok: boolean;
  /** links (1 above) that were taken away without following them */
  links: number;
  files: number;
  /** what could not be removed, as paths below the folder ('' = the folder itself) */
  left: string[];
  /** stays on purpose: folders with conversations that exist nowhere else, as paths below the folder */
  conversations: string[];
  /** stays on purpose: names directly in the data folder that are not AI-Shift's */
  foreign: string[];
}

const nothing = (): Removal => ({ ok: true, links: 0, files: 0, left: [], conversations: [], foreign: [] });

interface Plan {
  /** files that go at the very end */
  last: string[];
  /** files that stay for now (removeDataFolder) */
  keep: string[];
  /** delete nothing but empty folders and `last`; anything else that is there ends it (removeDataFolder) */
  emptyOnly: boolean;
  /** which folders hold conversations, as paths below the folder; null = none */
  conversations: RegExp | null;
  /** a name directly in the folder that is not AI-Shift's */
  foreign: (name: string) => boolean;
}

interface Scan {
  links: string[];
  /** real folders, parents first; the folder itself is the first one */
  dirs: Array<{ dir: string; files: string[] }>;
  conversations: string[];
  foreign: string[];
}

/** Sorts everything below `root` (a real path) by what it is. Never looks behind a link, nor into what stays. */
function scan(root: string, plan: Plan): Scan {
  const out: Scan = { links: [], dirs: [], conversations: [], foreign: [] };
  const walk = (dir: string, entries: Dirent[]): void => {
    const here = { dir, files: [] as string[] };
    out.dirs.push(here);
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (dir === root && plan.foreign(e.name)) {
        out.foreign.push(p);
        continue;
      }
      const kind = kindOf(p, e);
      if (kind === 'link') out.links.push(p);
      else if (kind === 'file') here.files.push(p);
      else if (kind === 'folder') {
        const inside = entriesOf(p);
        if (inside.length && plan.conversations?.test(path.relative(root, p))) out.conversations.push(p);
        else walk(p, inside);
      }
    }
  };
  walk(root, entriesOf(root));
  return out;
}

/** `rmdir` for what `unlink` refuses (a mounted volume). Neither call reaches behind the link. */
function unlinkLink(p: string): void {
  try {
    fs.unlinkSync(p);
  } catch {
    fs.rmdirSync(p);
  }
}

/** Which of these links are still there, as the listing of their folder says it. No answer = still there. */
function stillListed(links: string[]): string[] {
  const names = new Map<string, Set<string> | null>();
  for (const dir of new Set(links.map((p) => path.dirname(p)))) {
    try {
      names.set(dir, new Set(entriesOf(dir).map((e) => e.name)));
    } catch {
      names.set(dir, null);
    }
  }
  return links.filter((p) => names.get(path.dirname(p))?.has(path.basename(p)) ?? true);
}

// Two questions about files and plain folders, once something was taken away already: no answer = no.
const isGone = (p: string): boolean => { try { return !lstat(p); } catch { return false; } };
const isStillThere = (dir: string): boolean => { try { return sameText(realPath(dir), dir); } catch { return false; } };

/** The removal itself. `root` = real path of a folder the caller has checked. */
function removeTree(root: string, plan: Plan): Removal {
  const res: Removal = { ...nothing(), ok: false };
  const below = (p: string): string => path.relative(root, p);
  const late = [...plan.last, ...plan.keep].map((n) => path.join(root, n));
  const isLate = (f: string): boolean => late.some((l) => sameText(l, f));
  const look = (): Scan => {
    const s = scan(root, plan);
    res.conversations = s.conversations.map(below);
    res.foreign = s.foreign.map(below);
    return s;
  };
  const attempt = (p: string, f: () => void): boolean => {
    try {
      f();
      return true;
    } catch (e) {
      if (codeOf(e) === 'ENOENT') return true;
      res.left.push(below(p));
      return false;
    }
  };

  const first = look(); // refused here = nothing was touched
  if (plan.emptyOnly) {
    res.left = [...first.links, ...first.dirs.flatMap((d) => d.files).filter((f) => !isLate(f))].map(below);
    if (res.left.length) return res;
  }
  const unlinked = first.links.filter((p) => attempt(p, () => unlinkLink(p)));
  const stay = stillListed(unlinked);
  res.links = unlinked.length - stay.length;
  res.left.push(...stay.map(below));
  if (res.left.length) return res;

  let plain: Scan;
  try {
    plain = look();
  } catch (e) {
    if (!(e instanceof RemovalRefused)) throw e;
    res.left.push(below(e.at ?? root));
    return res;
  }
  if (plain.links.length) {
    res.left = plain.links.map(below); // something is still making links here
    return res;
  }

  const staying = [...late, ...plain.conversations, ...plain.foreign]; // the folders they are in stay too
  for (const { dir, files } of plain.dirs.reverse()) {
    if (isGone(dir)) continue;
    if (!isStillThere(dir)) {
      res.left.push(below(dir)); // swapped for a link since the scan
      return res;
    }
    for (const f of files) {
      if (!isLate(f) && attempt(f, () => fs.unlinkSync(f))) res.files++;
    }
    if (dir !== root && !staying.some((l) => isInside(l, dir))) attempt(dir, () => fs.rmdirSync(dir));
  }
  res.ok = !res.left.length;
  if (!res.ok || plan.keep.length) return res;
  for (const n of plan.last) {
    const p = path.join(root, n);
    if (!isGone(p) && attempt(p, () => fs.unlinkSync(p))) res.files++;
  }
  if (!plain.conversations.length && !plain.foreign.length) attempt(root, () => fs.rmdirSync(root));
  res.ok = !res.left.length;
  return res;
}

/**
 * The real path of a folder that is a plain folder itself; null = it does not exist. What it is, the listing
 * of the folder it lies in says, as for everything below it (1 above). Refused too: a data folder that Windows
 * keeps somewhere else for this process. A program started inside a packaged app (a terminal in the Claude app)
 * gets such a copy of %LOCALAPPDATA%.
 */
function plainFolder(dir: string, what: string): string | null {
  if (!lstat(path.dirname(dir))) return null;
  const parent = realPath(path.dirname(dir));
  const entry = entriesOf(parent).find((e) => sameText(e.name, path.basename(dir)));
  if (!entry) {
    if (!lstat(dir)) return null;
    throw new RemovalRefused(`${what} is not listed where its path says`, dir);
  }
  const real = path.join(parent, entry.name);
  const kind = kindOf(real, entry);
  if (kind === 'link') throw new RemovalRefused(`${what} is a link, or really lies somewhere else`, dir);
  if (kind === 'file') throw new RemovalRefused(`${what} is not a folder`, dir);
  return kind && real;
}

/** These paths, and where a link in them really leads. */
function withRealPaths(paths: string[]): string[] {
  return paths.flatMap((p) => {
    try {
      return [p, fs.realpathSync.native(p)];
    } catch (e) {
      // Not there; or on a volume without a drive letter, and there is no folder of AI-Shift on such a one. ELOOP:
      // a link that leads nowhere right now, so nothing that is there can lie behind it.
      if (codeOf(e) === 'ENOENT' || codeOf(e) === 'ELOOP') return [p];
      throw new RemovalRefused(`Windows does not say where "${path.basename(p)}" really is (${codeOf(e)})`, p);
    }
  });
}

/** The folders of the user that no path handed in here may be, contain or (Claude, Codex, `more`) lie in. */
function refuseUserFolders(dir: string, more: string[] = []): void {
  // both the profile folder of the account and what USERPROFILE says (the Claude and Codex programs follow that)
  const homes = withRealPaths([os.userInfo().homedir, os.homedir()]);
  const vendors = withRealPaths([...homes.flatMap((h) => [path.join(h, '.claude'), path.join(h, '.codex')]), ...more]);
  if (path.dirname(dir) === dir) throw new RemovalRefused('a whole drive');
  if ([...homes, ...vendors].some((p) => isInside(p, dir))) throw new RemovalRefused("contains the user's own folders");
  if (vendors.some((p) => isInside(dir, p))) throw new RemovalRefused("lies in the user's own Claude or Codex folder");
}

/**
 * Removes the data folder with everything that is AI-Shift's. Throws RemovalRefused unless the folder is this
 * app's (`ownsDataDir`).
 * `keep` = files below it that stay for now, with the folders they are in and the owner file: the lock file
 * that Electron holds open while `--remove-data` works. The second call finishes, with `emptyOnly`: the lock
 * is free by then, so another AI-Shift may have started, and what that one writes must not be deleted.
 */
export function removeDataFolder(dataDir: string, o: { app?: string; keep?: string[]; emptyOnly?: boolean } = {}): Removal {
  if (!path.isAbsolute(dataDir)) throw new RemovalRefused('not an absolute path');
  refuseUserFolders(path.resolve(dataDir));
  const root = plainFolder(path.resolve(dataDir), 'the data folder');
  if (root === null) return nothing();
  refuseUserFolders(root);
  if (!ownsDataDir(root, o.app)) throw new RemovalRefused("the folder is not this app's");
  return removeTree(root, {
    last: [OWNER_FILE],
    keep: o.keep ?? [],
    emptyOnly: o.emptyOnly === true,
    conversations: /^seats[\\/]claude-[0-9a-z]{8}[\\/]projects$/i,
    foreign: (name) => !OWN_NAMES.test(name),
  });
}

/**
 * The real path of one seat folder: <dataDir>\seats\claude-<account8>, \codex or \codex-s<N>, a plain folder that
 * really lies there; null = there is none. Everything else throws RemovalRefused. Asked before anything acts on
 * a seat folder: a sign-in, its removal. `usersOwn` = more folders of the user that it must not be.
 */
export function seatFolder(dataDir: string, seat: string, usersOwn: string[] = []): string | null {
  if (!path.isAbsolute(dataDir)) throw new RemovalRefused('not an absolute path');
  if (!SEAT_NAMES.test(seat)) throw new RemovalRefused('not the name of a seat folder');
  refuseUserFolders(path.join(dataDir, 'seats', seat), usersOwn);
  if (!lstat(dataDir)) return null;
  const seats = plainFolder(path.join(realPath(dataDir), 'seats'), 'the seats folder');
  const root = seats && plainFolder(path.join(seats, seat), 'the seat folder');
  if (root) refuseUserFolders(root, usersOwn);
  return root;
}

/** `seatFolder` for the providers, which ask before every use of a seat: the reason goes to the log, the user gets a text. */
export function requireSeatFolder(dataDir: string, seatDir: string, usersOwn: string[], log: (level: 'warn', msg: string, data?: unknown) => void): void {
  try {
    seatFolder(dataDir, path.basename(seatDir), usersOwn);
  } catch (e) {
    log('warn', 'seat folder refused', { folder: path.basename(seatDir), error: e instanceof Error ? e.message : String(e) });
    throw new Error('account.folder_refused');
  }
}

/** Removes one seat folder (`seatFolder`), and no other path. */
export function removeSeatFolder(dataDir: string, seat: string): Removal {
  const root = seatFolder(dataDir, seat);
  if (!root) return nothing();
  return removeTree(root, { last: [], keep: [], emptyOnly: false, conversations: seat.startsWith('claude-') ? /^projects$/i : null, foreign: () => false });
}

/**
 * For what AI-Shift puts into a folder that is not its own (claude/autoContinue/places.ts): what the entry `name`
 * directly in `dir` is, by the rules of 1 above. `dir` = a real path. null = there is no such entry.
 */
export function whatIs(dir: string, name: string): 'link' | 'folder' | 'file' | null {
  const entry = entriesOf(dir).find((e) => sameText(e.name, name));
  return entry ? kindOf(path.join(dir, entry.name), entry) : null;
}
