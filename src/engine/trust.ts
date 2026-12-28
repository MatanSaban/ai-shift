// Which program files AI-Shift may start as "Claude" or "Codex".
//
// AI-Shift finds them on PATH, in the registry, in folders the user can write to and in the config file of
// another app, and hands them sign-ins. Finding one says nothing: a file counts only when it is
//   - inside the installed package of the vendor: %ProgramFiles%\WindowsApps\<name>_<version>_<arch>__<id>
//     (only Windows writes there, and the id belongs to the publisher), or
//   - signed: a valid Authenticode signature whose organisation is the vendor, AND it really lies (every link
//     resolved) in the user's own profile folder or in Program Files. Elsewhere another user of the PC may be
//     able to write, and a signed program can load what lies next to it. Never on a network or device path.
// Everything else is refused, also when the signature cannot be read at all. An unknown program is never
// started, not even for `--version`.
//
// Two ways to ask: the status display may use a remembered answer (`trust(file, vendor)`), a start may not
// (`trust.hold`): the file is opened so that nobody can change, replace, rename or delete it, its signature is
// read through that handle, and it is let go once the program runs.
//
// What this does not keep out: a program that runs as the same user. It can change the files of that user
// between two starts, put a DLL next to the program, or simply start something itself.
//
// The files are opened and read by the main process (src/main/signature.ts), handed in as `openSigned`.
import { realpathSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { win32 } from 'node:path';
import { DEV } from '../shared/build.ts';
import type { Launcher, LaunchHandle, ProviderId } from '../shared/contract.ts';
import { explorerExe } from './systemTools.ts';

/** Why a program that was found is not started: where it lies, its signature, or its file cannot be read right now. */
export type Refusal = 'place' | 'signature' | 'unreadable';

const WHY: Record<Refusal, string> = {
  place: 'it does not lie in the user folder, Program Files or the installed app',
  signature: 'no valid signature of the vendor',
  unreadable: 'its file cannot be read right now',
};

/** A program that may be started now. Nobody can change it until `release`. */
export interface HeldProgram {
  /** its real path: this is what has to be started */
  file: string;
  release(): void;
}

export interface ProgramTrust {
  /** May this file be started as the vendor's program? The signature of an unchanged file is remembered. */
  (file: string, vendor: ProviderId): Promise<boolean>;
  /** Why the last answer about this file was no; null = it was yes, or there is no such file. */
  why?(file: string): Refusal | null;
  /** The same question right before a start, never from memory; null = no. */
  hold?(file: string, vendor: ProviderId): Promise<HeldProgram | null>;
}

/** An open program file: nobody can change, replace, rename or delete it until `close`. */
export interface SignedFile {
  /** where the open file really is */
  path: string;
  /** organisation in its valid signature; null = unsigned or not valid */
  signer: string | null;
  close(): void;
}
/** Rejects when the file cannot be opened like that, or not be read. */
export type OpenSigned = (file: string) => Promise<SignedFile>;

interface VendorFacts {
  /** package family = <package>_<publisherId> */
  package: string;
  publisherId: string;
  organisation: string;
}

export const VENDORS: Record<ProviderId, VendorFacts> = {
  claude: { package: 'Claude', publisherId: 'pzs8sxrjxfjjc', organisation: 'Anthropic, PBC' },
  codex: { package: 'OpenAI.Codex', publisherId: '2p2nqsd0c76g0', organisation: 'OpenAI OpCo, LLC' },
};

export const familyOf = (vendor: ProviderId): string => `${VENDORS[vendor].package}_${VENDORS[vendor].publisherId}`;

type Env = Record<string, string | undefined>;

const isDrivePath = (p: string): boolean => /^[a-z]:[\\/]/i.test(p);
const lower = (p: string): string => win32.normalize(p).toLowerCase();
const isBelow = (file: string, dir: string): boolean => lower(file).startsWith(`${lower(dir).replace(/\\+$/, '')}\\`);

/** A program folder from a variable; the usual one when it holds no drive path. */
const programDir = (value: string | undefined, usual: string): string => (isDrivePath((value ?? '').trim()) ? value!.trim() : usual);

/** %ProgramFiles%\WindowsApps: only Windows itself can write there. */
export function windowsAppsDir(env: Env): string {
  return win32.join(programDir(env.ProgramW6432 ?? env.ProgramFiles, 'C:\\Program Files'), 'WindowsApps');
}

/** Is `file` below the install folder of the vendor's package? Compares the path only, reads nothing. */
export function insidePackage(file: string, vendor: ProviderId, env: Env): boolean {
  if (!win32.isAbsolute(file)) return false;
  const root = `${windowsAppsDir(env)}\\`.toLowerCase();
  const path = win32.normalize(file).toLowerCase();
  if (!path.startsWith(root)) return false;
  const [dir, ...below] = path.slice(root.length).split('\\');
  const v = VENDORS[vendor];
  const head = `${v.package}_`.toLowerCase();
  const m = /^(\d+(?:\.\d+){1,3})_[a-z0-9]+__([a-z0-9]+)$/.exec(dir.startsWith(head) ? dir.slice(head.length) : '');
  return !!m && m[2] === v.publisherId && below.length > 0 && below.every(Boolean);
}

/** The folders a signed program may lie in: the user's own (from Windows, not from USERPROFILE) and both program folders. */
function programPlaces(env: Env): string[] {
  const dirs = [userInfo().homedir, programDir(env.ProgramW6432 ?? env.ProgramFiles, 'C:\\Program Files'), programDir(env['ProgramFiles(x86)'], 'C:\\Program Files (x86)')];
  return dirs.map((d) => {
    try {
      return realpathSync.native(d);
    } catch {
      return d;
    }
  });
}

export interface TrustOptions {
  env: Env;
  /** missing = only the installed packages count */
  openSigned?: OpenSigned;
  log?(level: 'warn', msg: string, data?: unknown): void;
}

interface Found {
  file: string;
  /** in the vendor's package: nothing more to ask */
  packaged: boolean;
  stamp: string;
}

interface Answer {
  signer: string | null;
  error?: string;
}

export function createTrust(o: TrustOptions): ProgramTrust {
  // a program of several hundred MB is not hashed again for every look at the status
  const known = new Map<string, { stamp: string; answer: Promise<Answer> }>();
  const refusals = new Map<string, Refusal>();
  const logged = new Set<string>();

  function refuse(file: string, vendor: ProviderId, why: Refusal, stamp: string, data: Record<string, unknown> = {}): null {
    refusals.set(lower(file), why);
    const line = `${lower(file)}|${vendor}|${why}|${stamp}`;
    if (!logged.has(line)) {
      logged.add(line);
      o.log?.('warn', `program not started: ${WHY[why]}`, { vendor, file, ...data });
    }
    return null;
  }

  /** Where the file really is; null = there is none, or it lies where nothing is started from. */
  function locate(file: string, vendor: ProviderId): Found | null {
    refusals.delete(lower(file));
    if (!win32.isAbsolute(file)) return null;
    if (insidePackage(file, vendor, o.env)) return { file, packaged: true, stamp: '' };
    if (!isDrivePath(file)) return refuse(file, vendor, 'place', ''); // network or device: not even looked at
    let stamp = '';
    try {
      const st = statSync(file, { bigint: true });
      if (!st.isFile()) return null;
      stamp = `${st.size}:${st.mtimeNs}:${st.ino}`;
    } catch {
      return null;
    }
    let real: string;
    try {
      real = realpathSync.native(file);
    } catch (e) {
      return refuse(file, vendor, 'place', stamp, { error: String(e) });
    }
    if (insidePackage(real, vendor, o.env)) return { file: real, packaged: true, stamp };
    if (!isDrivePath(real) || !programPlaces(o.env).some((dir) => isBelow(real, dir))) return refuse(file, vendor, 'place', stamp, { real });
    return { file: real, packaged: false, stamp };
  }

  /** Opens the file and reads who signed it. The caller closes it. */
  async function open(at: Found): Promise<Answer & { close(): void }> {
    if (!o.openSigned) return { signer: null, close() {} };
    try {
      const f = await o.openSigned(at.file);
      // moved in between: what is open now is not the file whose place was looked at
      if (lower(f.path) !== lower(at.file)) return f.close(), { signer: null, error: 'the file was moved', close() {} };
      return { signer: f.signer, close: () => f.close() };
    } catch (e) {
      return { signer: null, error: String(e), close() {} };
    }
  }

  /** What the status display remembers. A failed attempt is not remembered: the next one reads the file again. */
  function remember(at: Found, answer: Promise<Answer>): Promise<Answer> {
    const key = lower(at.file);
    const entry = { stamp: at.stamp, answer };
    known.set(key, entry);
    void answer.then((a) => {
      if (a.error && known.get(key) === entry) known.delete(key);
    });
    return answer;
  }

  const isVendor = (a: Answer, vendor: ProviderId): boolean => a.signer === VENDORS[vendor].organisation;
  // a file that another program has open, for example during its own update, says nothing about who signed it
  const refuseSigner = (file: string, vendor: ProviderId, at: Found, a: Answer): null =>
    refuse(file, vendor, a.error ? 'unreadable' : 'signature', at.stamp, a.error ? { error: a.error } : { signer: a.signer });

  const trust = async (file: string, vendor: ProviderId): Promise<boolean> => {
    const at = locate(file, vendor);
    if (!at || at.packaged) return !!at;
    const entry = known.get(lower(at.file));
    const answer = await (entry?.stamp === at.stamp ? entry.answer : remember(at, open(at).then((f) => (f.close(), { signer: f.signer, error: f.error }))));
    return isVendor(answer, vendor) || !!refuseSigner(file, vendor, at, answer);
  };

  const hold = async (file: string, vendor: ProviderId): Promise<HeldProgram | null> => {
    const at = locate(file, vendor);
    if (!at) return null;
    if (at.packaged) return { file: at.file, release() {} };
    const f = await open(at);
    void remember(at, Promise.resolve({ signer: f.signer, error: f.error })); // the display follows
    if (isVendor(f, vendor)) return { file: at.file, release: () => f.close() };
    f.close();
    return refuseSigner(file, vendor, at, f);
  };

  return Object.assign(trust, { hold, why: (file: string) => refusals.get(lower(file)) ?? null });
}

/** `trust.hold`, or for a check that cannot hold (tests) its plain answer. */
export async function holdProgram(trust: ProgramTrust, file: string, vendor: ProviderId): Promise<HeldProgram | null> {
  if (trust.hold) return trust.hold(file, vendor);
  return await trust(file, vendor) ? { file, release() {} } : null;
}

/** What `launch` rejects with when `stillOk` said no: called off, not a failure. */
export const NOT_WANTED = 'not wanted any more';

/**
 * The launcher as a provider gets it. It starts explorer.exe (which opens an installed app by its package name)
 * and the vendor's own program, checked anew and held until it runs. Nothing else. The check reads the whole
 * file, and that can take seconds, so `stillOk` is asked after it.
 */
export function checkedLauncher(launcher: Launcher, trust: ProgramTrust, vendor: ProviderId, env: Env): Launcher {
  return {
    openExternal: (url) => launcher.openExternal(url),
    terminalOpenOn: (dir, exceptPid) => launcher.terminalOpenOn?.(dir, exceptPid) ?? false,
    async launch(spec, stillOk) {
      const start = (file: string): Promise<LaunchHandle> => {
        if (stillOk?.() === false) throw new Error(NOT_WANTED);
        return launcher.launch({ ...spec, file });
      };
      if (lower(spec.file) === lower(explorerExe(env))) return start(spec.file);
      if (DEV && vendor === 'codex' && spec.file === env.SHIFT_CODEX_EXE) return start(spec.file); // given by hand, taken as it is
      const program = await holdProgram(trust, spec.file, vendor);
      if (!program) throw new Error('program.refused');
      try {
        return await start(program.file);
      } finally {
        program.release();
      }
    },
  };
}
