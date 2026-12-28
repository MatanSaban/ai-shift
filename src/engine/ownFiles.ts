// Files that AI-Shift wrote into its data folder and deletes again by itself: briefs, working copies, logs.
//
// They go one by one, by names that only AI-Shift gives, and only out of a folder that really lies where its path
// says. What counts as a link is decided as in dataFolder.ts: what the listing or `lstat` calls one, and a folder
// whose real path is not its own path. When Windows does not say where a folder is, nothing in it is deleted.
// Nothing here goes into a folder below it, and a file name that is a link goes without what it points to.
import path from 'node:path';
import { plainFs as fs } from './plainFs.ts';

export interface OwnFile {
  name: string;
  path: string;
  /** last change, of the entry itself (never of what a link points to) */
  at: number;
  size: number;
}

const isWin = process.platform === 'win32';
const sameText = (a: string, b: string): boolean => (isWin ? a.toLowerCase() === b.toLowerCase() : a === b);

/**
 * The real path of <dataDir>\<names>, or null when there is no such folder. Throws when a step of the way is no plain
 * folder, and when there is one but Windows does not say where it is.
 */
export function ownFolder(dataDir: string, ...names: string[]): string | null {
  try {
    let dir = fs.realpathSync.native(dataDir);
    for (const name of names) {
      const e = fs.readdirSync(dir, { withFileTypes: true }).find((x) => sameText(x.name, name));
      if (!e) return null;
      const p = path.join(dir, e.name);
      if (!e.isDirectory() || !fs.lstatSync(p).isDirectory() || !sameText(fs.realpathSync.native(p), p)) throw new Error(`"${name}" is not a plain folder`);
      dir = p;
    }
    return dir;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' && !fs.existsSync(path.join(dataDir, ...names))) return null;
    throw e;
  }
}

/** The files directly in `dir` (an answer of `ownFolder`) whose name is one of `names`. */
export function filesOf(dir: string, names: RegExp): OwnFile[] {
  const out: OwnFile[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() || !names.test(e.name)) continue;
    const p = path.join(dir, e.name);
    try {
      const st = fs.lstatSync(p);
      if (!st.isDirectory()) out.push({ name: e.name, path: p, at: st.mtimeMs, size: st.size });
    } catch { /* gone in the meantime */ }
  }
  return out;
}

/** true = the name is gone. A file that another program holds stays for the next time. */
export function deleteFile(file: string): boolean {
  try {
    fs.unlinkSync(file);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
}
