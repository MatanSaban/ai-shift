// Claude desktop exe resolution that also works OUTSIDE the Claude MSIX container.
//
// The `claude` protocol handler (HKCU\Software\Classes\claude\shell\open\command) exists only in the
// container's virtualised registry view: a process started from a Claude session sees it, AI-Shift
// started from Explorer does not. With the handler alone the exe would not be found there, and a move
// would silently open a terminal. Order, first hit wins:
//   1. registry handler (container view; cheap)
//   2. cache <dataDir>\claude-desktop.json (only while the file still exists)
//   3. Get-AppxPackage -Name Claude -> InstallLocation\app\Claude.exe (works for the user, no admin)
//   4. the path of a running Claude.exe inside a WindowsApps\Claude_* folder
//   5. the exe the app execution alias %LOCALAPPDATA%\Microsoft\WindowsApps\claude-desktop.exe leads to
// Any program can register itself for `claude:` links or write the cache file, so every candidate must pass
// `trust` (../trust.ts): inside the installed Claude package, or signed by its publisher.
// Launching the WindowsApps exe by path runs it with the package identity, also
// from outside the container: that instance writes to the redirected Packages\...\LocalCache folder.
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJsonAtomic } from '../util.ts';
import { powershellExe, regExe, windowsDir } from '../systemTools.ts';
import { familyOf, type ProgramTrust, type Refusal } from '../trust.ts';
import type { ProbeRunner } from './probe.ts';
import { cleanClaudeEnv } from './probe.ts';
import { packageFamilyFromExe } from './launch.ts';
import { parseRegQueryDefault, exeFromProtocolCommand, desktopAliasExe } from './paths.ts';

export type DesktopSource = 'registry' | 'cache' | 'appx' | 'process' | 'alias';

export interface DesktopResolution {
  exe: string | null;
  source: DesktopSource | null;
  packageFamily: string | null;
  /** no exe although one was found: why it is not used */
  refused: Refusal | null;
}

export const DESKTOP_CACHE = 'claude-desktop.json';

/**
 * PowerShell (5.1) one-shot: package + running instances, as one JSON line. Read-only. The first statement:
 * commands come from the modules of Windows only. PowerShell always searches the user's Documents folder and
 * an inherited PSModulePath first.
 */
export const APPX_SCRIPT = [
  "$env:PSModulePath = $PSHOME + '\\Modules'",
  "$ErrorActionPreference='SilentlyContinue'",
  '$p = Get-AppxPackage -Name Claude | Sort-Object Version -Descending | Select-Object -First 1',
  "$procs = @(Get-Process -Name Claude | Where-Object { $_.Path -like '*\\WindowsApps\\Claude_*' } | ForEach-Object { $_.Path } | Select-Object -Unique)",
  "[pscustomobject]@{ loc = $(if ($p) { [string]$p.InstallLocation } else { $null }); family = $(if ($p) { [string]$p.PackageFamilyName } else { $null }); procs = $procs } | ConvertTo-Json -Compress",
].join('; ');

function exists(p: string | null | undefined): p is string {
  if (!p) return false;
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

export function parseAppxProbe(stdout: string): { loc: string | null; family: string | null; procs: string[] } {
  try {
    const line = stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{')).pop();
    if (!line) return { loc: null, family: null, procs: [] };
    const j = JSON.parse(line) as { loc?: unknown; family?: unknown; procs?: unknown };
    const procs = Array.isArray(j.procs) ? j.procs.filter((x): x is string => typeof x === 'string') : typeof j.procs === 'string' ? [j.procs] : [];
    return { loc: typeof j.loc === 'string' && j.loc ? j.loc : null, family: typeof j.family === 'string' && j.family ? j.family : null, procs };
  } catch {
    return { loc: null, family: null, procs: [] };
  }
}

function systemEnv(env: Record<string, string | undefined>): Record<string, string> {
  return { SystemRoot: windowsDir(env), PATH: env.PATH ?? env.Path ?? '' };
}

export async function resolveDesktopExe(opts: {
  probe: ProbeRunner;
  trust: ProgramTrust;
  env: Record<string, string | undefined>;
  dataDir: string;
  skipCache?: boolean;
}): Promise<DesktopResolution> {
  const { probe, env } = opts;
  let refused: Refusal | null = null;
  const usable = async (p: string | null | undefined): Promise<boolean> => {
    if (!exists(p)) return false;
    if (await opts.trust(p, 'claude')) return true;
    refused ??= opts.trust.why?.(p) ?? null;
    return false;
  };
  const done = (exe: string, source: DesktopSource, family?: string | null): DesktopResolution => {
    if (source === 'appx' || source === 'process') {
      try { writeJsonAtomic(path.join(opts.dataDir, DESKTOP_CACHE), { exe, at: Date.now() }); } catch { /* cache is optional */ }
    }
    return { exe, source, packageFamily: family ?? packageFamilyFromExe(exe), refused: null };
  };

  // 1. registry (inside the container only)
  try {
    const r = await probe(regExe(env), ['query', 'HKCU\\Software\\Classes\\claude\\shell\\open\\command', '/ve'], { env: systemEnv(env), timeoutMs: 10_000 });
    const cmd = parseRegQueryDefault(r.stdout);
    const exe = cmd ? exeFromProtocolCommand(cmd) : null;
    if (exe && await usable(exe)) return done(exe, 'registry');
  } catch { /* next */ }

  // 2. cache
  if (!opts.skipCache) {
    const c = readJson<{ exe?: unknown }>(path.join(opts.dataDir, DESKTOP_CACHE), {});
    if (typeof c.exe === 'string' && await usable(c.exe)) return done(c.exe, 'cache');
  }

  // 3. + 4. package and running instances (one PowerShell run)
  try {
    const r = await probe(powershellExe(env), ['-NoProfile', '-NonInteractive', '-Command', APPX_SCRIPT], { env: cleanClaudeEnv(env, null), timeoutMs: 20_000 });
    const a = parseAppxProbe(r.stdout);
    const family = a.family === familyOf('claude') ? a.family : null; // another publisher's package may be called Claude too
    if (a.loc) {
      for (const name of ['Claude.exe', 'claude.exe']) {
        const exe = path.join(a.loc, 'app', name);
        if (await usable(exe)) return done(exe, 'appx', family);
      }
    }
    for (const p of a.procs) if (await usable(p)) return done(p, 'process', family);
  } catch { /* next */ }

  // 5. app execution alias: a link in a folder the user can write to, so the exe behind it counts, not the link
  const alias = desktopAliasExe(env);
  if (alias) {
    let target: string | null = null;
    try { target = fs.readlinkSync(alias); } catch { /* not a link */ }
    if (target && await usable(target)) return done(target, 'alias');
  }
  return { exe: null, source: null, packageFamily: null, refused };
}
