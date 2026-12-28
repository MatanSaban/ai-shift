// Locate the codex.exe bundled with the installed OpenAI.Codex MSIX package (the "ChatGPT" app).
//
// `C:\Program Files\WindowsApps` cannot be listed by a normal user, and the install folder name
// changes with every app update. The package's App Execution Aliases under
// `%LOCALAPPDATA%\Microsoft\WindowsApps\OpenAI.Codex_<publisherId>\` are reparse points that
// Node's readlink resolves to the CURRENT install folder (Windows rewrites them on update):
//   chatgpt-desktop.exe -> C:\Program Files\WindowsApps\OpenAI.Codex_<version>_x64__<publisherId>\app\ChatGPT.exe
// From that folder the CLI is `app\resources\codex.exe`.
// Last resort: `CODEX_CLI_PATH` in the default home's config.toml (read-only).
// The user's own programs can write both the alias folder and config.toml, so the package must carry the
// publisher id of the real one and the exe must pass `trust` (../trust.ts).

import * as fsp from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { DEV } from '../../shared/build.ts';
import { createTrust, familyOf, VENDORS, type ProgramTrust, type Refusal } from '../trust.ts';

export interface CodexInstall {
  exe: string;                    // ...\app\resources\codex.exe
  installDir: string | null;      // ...\OpenAI.Codex_<ver>_<arch>__<pub>
  version: string | null;         // package version, e.g. 26.100.200.0
  packageFamilyName: string | null; // OpenAI.Codex_<pub>
  appUserModelId: string | null;  // <pfn>!App, for shell:AppsFolder
  asarPath: string | null;        // ...\app\resources\app.asar
  via: 'env' | 'alias' | 'config';
}

export interface ResolverFs {
  readdir(p: string): Promise<string[]>;
  readlink(p: string): Promise<string>;
  isFile(p: string): Promise<boolean>;
  readText(p: string): Promise<string>;
}

export const nodeResolverFs: ResolverFs = {
  readdir: (p) => fsp.readdir(p),
  readlink: (p) => fsp.readlink(p),
  isFile: async (p) => {
    try {
      return (await fsp.stat(p)).isFile();
    } catch {
      return false;
    }
  },
  readText: (p) => fsp.readFile(p, 'utf8'),
};

const PKG_DIR_RE = new RegExp(`^OpenAI\\.Codex_(\\d+(?:\\.\\d+){1,3})_[A-Za-z0-9]+__${VENDORS.codex.publisherId}$`, 'i');
const ALIAS_DIR = familyOf('codex'); // not OpenAI.CodexPrimaryRuntime.*, not another publisher's package
const PREFERRED_ALIASES = ['chatgpt-desktop.exe', 'codex-core-command-runner.exe', 'codex-chrome-native-host.exe'];

function compareVersions(a: string | null, b: string | null): number {
  const pa = (a ?? '0').split('.').map(Number);
  const pb = (b ?? '0').split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Split a path that points somewhere inside a package folder into its install folder facts. */
export function installFromPath(target: string): Omit<CodexInstall, 'via'> | null {
  const parts = win32.normalize(target).split('\\');
  const idx = parts.findIndex((p) => PKG_DIR_RE.test(p));
  if (idx < 0) return null;
  const m = PKG_DIR_RE.exec(parts[idx]) as RegExpExecArray;
  const installDir = parts.slice(0, idx + 1).join('\\');
  const pfn = familyOf('codex');
  return {
    exe: win32.join(installDir, 'app', 'resources', 'codex.exe'),
    installDir,
    version: m[1],
    packageFamilyName: pfn,
    appUserModelId: `${pfn}!App`,
    asarPath: win32.join(installDir, 'app', 'resources', 'app.asar'),
  };
}

export async function resolveCodexInstall(
  env: Record<string, string | undefined>,
  fs: ResolverFs = nodeResolverFs,
  trust: ProgramTrust = createTrust({ env }),
  /** an exe was found and refused */
  onRefused: (why: Refusal) => void = () => {},
): Promise<CodexInstall | null> {
  const usable = async (exe: string): Promise<boolean> => {
    if (!await fs.isFile(exe)) return false;
    if (await trust(exe, 'codex')) return true;
    const why = trust.why?.(exe);
    if (why) onRefused(why);
    return false;
  };

  // 1. explicit override (dev builds only)
  const override = DEV ? env.SHIFT_CODEX_EXE : undefined;
  if (DEV && override && (await fs.isFile(override))) {
    const facts = installFromPath(override);
    return facts ? { ...facts, exe: override, via: 'env' } : {
      exe: override, installDir: null, version: null, packageFamilyName: null, appUserModelId: null, asarPath: null, via: 'env',
    };
  }

  // 2. App Execution Aliases of the package
  const local = env.LOCALAPPDATA ?? (env.USERPROFILE ? join(env.USERPROFILE, 'AppData', 'Local') : null);
  if (local) {
    const aliasRoot = join(local, 'Microsoft', 'WindowsApps');
    let dirs: string[] = [];
    try {
      dirs = (await fs.readdir(aliasRoot)).filter((d) => d.toLowerCase() === ALIAS_DIR.toLowerCase());
    } catch {
      dirs = [];
    }
    let best: Omit<CodexInstall, 'via'> | null = null;
    for (const d of dirs) {
      let names: string[] = [];
      try {
        names = await fs.readdir(join(aliasRoot, d));
      } catch {
        continue;
      }
      const ordered = [...PREFERRED_ALIASES.filter((n) => names.includes(n)), ...names.filter((n) => !PREFERRED_ALIASES.includes(n))];
      for (const n of ordered) {
        let target: string;
        try {
          target = await fs.readlink(join(aliasRoot, d, n));
        } catch {
          continue;
        }
        const facts = installFromPath(target);
        if (!facts || !await usable(facts.exe)) continue;
        if (!best || compareVersions(facts.version, best.version) > 0) best = facts;
        break;
      }
    }
    if (best) return { ...best, via: 'alias' };
  }

  // 3. CODEX_CLI_PATH written by the app into the default home's config.toml (read-only)
  if (env.USERPROFILE) {
    try {
      const toml = await fs.readText(join(env.USERPROFILE, '.codex', 'config.toml'));
      const m = /CODEX_CLI_PATH\s*=\s*(?:'([^']+)'|"((?:[^"\\]|\\.)+)")/.exec(toml);
      const p = m ? (m[1] ?? m[2].replace(/\\\\/g, '\\')) : null;
      const facts = p ? installFromPath(p) : null;
      if (p && facts && await usable(p)) return { ...facts, exe: p, via: 'config' };
    } catch {
      // no config
    }
  }
  return null;
}

/** Caches the resolved install; `invalidate()` after a launch failure forces a re-resolve. */
export class CodexBinaryResolver {
  env: Record<string, string | undefined>;
  fs: ResolverFs;
  trust: ProgramTrust;
  /** no install although an exe was found: why it is not used */
  refused: Refusal | null = null;
  private cached: CodexInstall | null = null;
  private pending: Promise<CodexInstall | null> | null = null;

  constructor(env: Record<string, string | undefined>, fs: ResolverFs = nodeResolverFs, trust: ProgramTrust = createTrust({ env })) {
    this.env = env;
    this.fs = fs;
    this.trust = trust;
  }

  current(): CodexInstall | null {
    return this.cached;
  }

  invalidate(): void {
    this.cached = null;
  }

  async get(): Promise<CodexInstall | null> {
    if (this.cached) {
      const known = this.cached;
      // checked again before every use; an explicit path of a dev build (`env`) is taken as it is
      if (await this.fs.isFile(known.exe) && (known.via === 'env' || await this.trust(known.exe, 'codex'))) return known;
      this.cached = null; // app updated: old folder is gone
    }
    if (!this.pending) {
      let refused: Refusal | null = null;
      this.pending = resolveCodexInstall(this.env, this.fs, this.trust, (why) => { refused ??= why; }).then((install) => {
        this.refused = install ? null : refused;
        return install;
      }).finally(() => {
        this.pending = null;
      });
    }
    this.cached = await this.pending;
    return this.cached;
  }
}
