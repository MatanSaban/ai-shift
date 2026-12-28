// Claude Code CLI binary: the newest of the installed CLIs (its own install folder, then PATH) and the
// desktop-bundled ones (<profile>\claude-code\<version>\<hash>\claude.exe), resolved at run time. All of these
// folders can be written by the user's own programs, so only a file that passes `trust` (../trust.ts) is ever
// used, and nothing else is started to ask for its version.
import fs from 'node:fs';
import path from 'node:path';
import { compareVersions } from '../util.ts';
import type { ProgramTrust, Refusal } from '../trust.ts';
import type { ProbeRunner } from './probe.ts';
import { cleanClaudeEnv, KEEP_CONVERSATIONS } from './probe.ts';

export interface CliBinary {
  path: string;
  version: string;
  source: 'path' | 'bundled';
}

const EXE = process.platform === 'win32' ? 'claude.exe' : 'claude';

/** Bundled CLIs of the given profile data folders. Versions come from the folder names. */
export function bundledClis(profileDirs: string[]): CliBinary[] {
  const out: CliBinary[] = [];
  for (const p of profileDirs) {
    const base = path.join(p, 'claude-code');
    let versions: string[] = [];
    try { versions = fs.readdirSync(base); } catch { continue; }
    for (const v of versions) {
      if (!/^\d+\.\d+\.\d+/.test(v)) continue;
      let hashes: string[] = [];
      try { hashes = fs.readdirSync(path.join(base, v)); } catch { continue; }
      for (const h of hashes) {
        const exe = path.join(base, v, h, EXE);
        try {
          if (fs.statSync(exe).isFile()) out.push({ path: exe, version: v, source: 'bundled' });
        } catch { /* missing */ }
      }
    }
  }
  return out;
}

function isFile(p: string): boolean {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

/** A PATH entry on a drive: means the same folder whatever the current folder is, and is not on the network. */
const isFixedDir = (d: string): boolean => (process.platform === 'win32' ? /^[a-z]:[\\/]/i.test(d) : path.isAbsolute(d));

/**
 * Every claude executable that may be the installed one: in the standard install location (~/.local/bin), then
 * in the folders of PATH, in their order. Finding one says nothing, `trust` decides, so one that is refused
 * does not hide a good one behind it.
 */
export function pathCliCandidates(env: Record<string, string | undefined>): string[] {
  const home = env.USERPROFILE || env.HOME;
  const dirs = [...(home ? [path.join(home, '.local', 'bin')] : []), ...(env.PATH ?? env.Path ?? '').split(path.delimiter).map((d) => d.trim().replace(/^"(.*)"$/, '$1'))];
  const files = dirs.filter(isFixedDir).map((d) => path.join(d, EXE));
  return files.filter((f, i) => files.findIndex((g) => g.toLowerCase() === f.toLowerCase()) === i && isFile(f));
}

export function parseVersionOutput(out: string): string | null {
  const m = /(\d+\.\d+\.\d+)/.exec(out);
  return m ? m[1] : null;
}

/** Resolves and caches the newest trusted CLI. The version of an installed CLI is probed once per file mtime. */
export class CliResolver {
  env: Record<string, string | undefined>;
  probe: ProbeRunner;
  trust: ProgramTrust;
  profileDirs: () => string[];
  versionCache = new Map<string, { mtime: number; version: string | null }>();
  current: CliBinary | null = null;
  /** why the last `refresh` ended without a CLI although it found one; null = it has one, or found none */
  refused: Refusal | null = null;

  constructor(env: Record<string, string | undefined>, probe: ProbeRunner, trust: ProgramTrust, profileDirs: () => string[]) {
    this.env = env;
    this.probe = probe;
    this.trust = trust;
    this.profileDirs = profileDirs;
  }

  /**
   * `probePath` = also ask the installed CLIs for their version (starts a process each). Without it only the
   * bundled CLIs count (their version is the folder name), so no process is started at all.
   */
  async refresh(probePath = true): Promise<CliBinary | null> {
    let refused: Refusal | null = null;
    const usable = async (p: string): Promise<boolean> => {
      if (await this.trust(p, 'claude')) return true;
      refused ??= this.trust.why?.(p) ?? null;
      return false;
    };
    const all: CliBinary[] = bundledClis(this.profileDirs());
    for (const p of probePath ? pathCliCandidates(this.env) : []) {
      let mtime = 0;
      try { mtime = fs.statSync(p).mtimeMs; } catch { continue; }
      if (!await usable(p)) continue;
      let c = this.versionCache.get(p);
      if (!c || c.mtime !== mtime) {
        const r = await this.probe(p, ['--version', ...KEEP_CONVERSATIONS], { env: cleanClaudeEnv(this.env, null), timeoutMs: 20_000 });
        if (r.notRun) { // no answer, so nothing to remember
          refused ??= this.trust.why?.(p) ?? 'unreadable';
          continue;
        }
        c = { mtime, version: parseVersionOutput(r.stdout) };
        this.versionCache.set(p, c);
      }
      if (c.version) all.push({ path: p, version: c.version, source: 'path' });
    }
    const rank = (c: CliBinary): number => (c.source === 'path' ? 0 : 1);
    all.sort((a, b) => compareVersions(b.version, a.version) || rank(a) - rank(b)); // equal: in the order they were found
    let choice: CliBinary | null = null;
    for (const c of all) {
      if (!await usable(c.path)) continue;
      choice = c;
      break;
    }
    this.current = choice;
    this.refused = choice ? null : refused;
    return choice;
  }

  /** The cached choice if its file still exists (bundled versions vanish on app updates). */
  get(): CliBinary | null {
    if (this.current && fs.existsSync(this.current.path)) return this.current;
    return null;
  }

  /** The choice for starting it, resolved anew when it is gone or was replaced. The start itself checks it once more (../trust.ts). */
  async forStart(): Promise<CliBinary | null> {
    const c = this.get();
    if (c && await this.trust(c.path, 'claude')) return c;
    return this.refresh(true);
  }
}
