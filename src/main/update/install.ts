// From a verified manifest to the running installer. The installer replaces AI-Shift, so it is started only after all
// of this went well, in this order:
//   1. Room. The installer removes the old version before it unpacks the new one, and in silent mode it goes on when
//      the space runs out. So the drives of all three places it writes to are asked first.
//   2. Download, into a new folder of its own below the data folder, and under a name that nobody starts by accident.
//   3. Hold. The finished file is opened so that nobody can change, replace, rename or delete it (../signature.ts).
//   4. Hash. What is read is the held file. From here on it is the file that the manifest was signed for, and it stays
//      held until AI-Shift ends. The installer opens itself in the same way at its start, so somebody always holds it.
//   5. Start: the place where the held file really is, with two fixed arguments, without a shell.
// What goes wrong ends as an UpdateError, with the file deleted. The version that runs is not touched by any of this.
//
// What this cannot keep out is a program that already runs as the same user: that one can change AI-Shift itself.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, rmdirSync } from 'node:fs';
import { open, rename, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { deleteFile, filesOf, ownFolder } from '../../engine/ownFiles.ts';
import { system32 } from '../../engine/systemTools.ts';
import { childEnvironment } from '../launcher.ts';
import type { HeldFile, HoldFile } from '../signature.ts';
import { fetchExactly, type FetchOptions } from './fetch.ts';
import { UpdateError, type Manifest } from './manifest.ts';

type Env = Record<string, string | undefined>;

/** Silent, and start AI-Shift again at the end: exactly this, every time. */
export const INSTALLER_ARGS: readonly string[] = ['/S', '--force-run'];

/** The download, its package unpacked in the temp folder and the installed files together, with some to spare. */
export const ROOM = 1536 * 1024 * 1024;

/** Below the data folder. In it: one folder per download, and what the updater remembers (updater.ts). */
export const UPDATE_FOLDER = ['cache', 'update'] as const;
const RANDOM_NAME = /^[0-9a-f]{16}$/;

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Can an installer replace this copy of the app? null = yes, else the reason, for the log. Without an uninstaller
 * beside it the app was unpacked somewhere, not installed. A copy that was started from inside another app sees a data
 * folder of its own (../privateCopy.ts), and so would the installer.
 */
export function whyByHand(o: { packaged: boolean; exe: string; name: string; privateCopy: boolean }): string | null {
  if (!o.packaged) return 'not packaged';
  if (!existsSync(win32.join(win32.dirname(o.exe), `Uninstall ${o.name}.exe`))) return 'not installed';
  return o.privateCopy ? 'started from inside another app' : null;
}

/** The three places the installer writes to. It asks Windows for the temp folder, and Windows takes TMP first. */
export const roomPlaces = (env: Env, dataDir: string, installDir: string): string[] => [env.TMP || env.TEMP || tmpdir(), dataDir, installDir];

const freeBytes = async (dir: string): Promise<number> => {
  const s = await statfs(dir);
  return s.bavail * s.bsize;
};

/** Throws 'space' unless there is room on the drive of every folder. No answer from Windows counts as none. */
export async function checkRoom(dirs: string[], free: (dir: string) => Promise<number> = freeBytes): Promise<void> {
  for (const dir of dirs) {
    const bytes = await free(dir).catch((e: unknown) => {
      throw new UpdateError('space', `the free space is not known: ${errText(e)}`);
    });
    if (!(bytes >= ROOM)) throw new UpdateError('space', `only ${Math.floor(bytes / (1024 * 1024))} MB free`);
  }
}

/** A new folder that nobody made before; the way to it has to consist of plain folders. */
function newFolder(dataDir: string): string {
  mkdirSync(join(dataDir, ...UPDATE_FOLDER), { recursive: true });
  const dir = join(ownFolder(dataDir, ...UPDATE_FOLDER)!, randomBytes(8).toString('hex'));
  mkdirSync(dir);
  return dir;
}

/** A virus scanner opens a file the moment it was written, and for that long Windows gives it to nobody else. */
async function patiently<T>(step: () => T | Promise<T>, signal: AbortSignal): Promise<T> {
  for (let left = 10; ; left--) {
    try {
      return await step();
    } catch (e) {
      if (!left) throw e;
    }
    await sleep(300, undefined, { signal });
  }
}

async function sha512Of(file: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha512');
  for await (const piece of createReadStream(file, { signal })) hash.update(piece as Buffer);
  return hash.digest('hex');
}

/** A verified installer that nobody can change any more. */
export interface ReadyInstaller {
  /** where it really is: this is what has to be started */
  path: string;
  /** lets go of the file and deletes it */
  drop(): void;
}

export interface GetOptions {
  dataDir: string;
  hold: HoldFile;
  fetch: FetchOptions;
  /** whole percents of the download */
  progress(percent: number): void;
}

/** Steps 2 to 4. */
export async function getInstaller(url: string, m: Manifest, o: GetOptions): Promise<ReadyInstaller> {
  const { signal } = o.fetch;
  let dir = '';
  let held: HeldFile | null = null;
  const drop = (): void => {
    held?.close();
    held = null;
    if (!dir) return;
    for (const name of [`${m.file}.part`, m.file]) deleteFile(join(dir, name));
    try {
      rmdirSync(dir);
    } catch {
      /* somebody still looks at the file: `sweepInstallers` finds it later */
    }
  };
  try {
    dir = newFolder(o.dataDir);
    const file = join(dir, m.file);
    const out = await open(`${file}.part`, 'wx');
    try {
      await fetchExactly(url, m.size, async (piece, got) => {
        await out.appendFile(piece);
        o.progress(Math.floor((100 * got) / m.size));
      }, o.fetch);
    } finally {
      await out.close();
    }
    await patiently(() => rename(`${file}.part`, file), signal);
    const h = (held = await patiently(() => o.hold(file), signal));
    if (!/^[a-z]:\\/i.test(h.path)) throw new Error('Windows does not say where the file is');
    if ((await sha512Of(h.path, signal)) !== m.sha512) throw new UpdateError('damaged', 'another content than signed');
    signal.throwIfAborted();
    return { path: h.path, drop };
  } catch (e) {
    drop();
    if (e instanceof UpdateError) throw e;
    throw new UpdateError((e as NodeJS.ErrnoException)?.code === 'ENOSPC' ? 'space' : 'damaged', errText(e));
  }
}

export interface RunningInstaller {
  /** its exit code. AI-Shift is usually gone before: the installer asks it to quit */
  ended: Promise<number | null>;
  /** Ends it, and only it. As long as it has not asked AI-Shift to quit it has changed nothing (installer/installer.nsh). */
  kill(): void;
}

/** Step 5. Rejects when Windows does not start the program. */
export function startInstaller(file: string, env: Env, run: typeof spawn = spawn): Promise<RunningInstaller> {
  return new Promise((ok, fail) => {
    // detached: Node ends every other child together with AI-Shift, and this one goes on after it
    const child = run(file, [...INSTALLER_ARGS], { cwd: system32(env), env: childEnvironment(env, undefined), detached: true, stdio: 'ignore', shell: false });
    const ended = new Promise<number | null>((r) => child.on('exit', r));
    child.on('error', fail);
    child.on('spawn', () => {
      child.unref();
      ok({ ended, kill: () => void child.kill() });
    });
  });
}

/**
 * Deletes what earlier downloads left behind, by the names that only AI-Shift gives. Never called while one is under
 * way. Returns how many files stayed: the installer that has just started this version may still be ending.
 */
export function sweepInstallers(dataDir: string, installerName: string): number {
  const dir = ownFolder(dataDir, ...UPDATE_FOLDER);
  if (dir === null) return 0;
  const names = new RegExp(`^${installerName}-\\d+\\.\\d+\\.\\d+\\.exe(\\.part)?$`);
  let stayed = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || !RANDOM_NAME.test(e.name)) continue;
    const one = ownFolder(dataDir, ...UPDATE_FOLDER, e.name);
    if (one === null) continue;
    stayed += filesOf(one, names).filter((f) => !deleteFile(f.path)).length;
    try {
      rmdirSync(one);
    } catch {
      /* not empty yet */
    }
  }
  return stayed;
}
