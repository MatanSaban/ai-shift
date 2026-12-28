// Claude desktop profile discovery.
//
// The app is an MSIX package. Its writes to %LOCALAPPDATA%\ClaudeProfile-<Id> are redirected into
// %LOCALAPPDATA%\Packages\Claude_<publisher>\LocalCache\Local\ClaudeProfile-<Id>. So:
//   - READ the second profile from the Packages path (the unvirtualized folder is empty), and
//   - LAUNCH it with the %LOCALAPPDATA%\ClaudeProfile-<Id> path, exactly as the running instance
//     got it when it was started: Electron's single-instance lock is per
//     --user-data-dir string, and inside the container that string maps to the redirected folder.
import fs from 'node:fs';
import path from 'node:path';

export interface ClaudeProfile {
  id: string;                     // 'main' | profile suffix, e.g. 'Work'
  original: boolean;              // the app's own default profile
  dataDir: string;                // real folder to read
  launchUserDataDir: string | null; // --user-data-dir to pass when launching (null = default profile)
}

function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function listDirs(p: string): string[] {
  try {
    return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

export function localAppData(env: Record<string, string | undefined>): string {
  if (env.LOCALAPPDATA) return env.LOCALAPPDATA;
  const home = env.USERPROFILE || env.HOME || '';
  return path.join(home, 'AppData', 'Local');
}

/** All desktop profiles that hold a claude-code-sessions folder. */
export function discoverProfiles(env: Record<string, string | undefined>): ClaudeProfile[] {
  const lad = localAppData(env);
  const out: ClaudeProfile[] = [];
  const has = (d: string) => isDir(path.join(d, 'claude-code-sessions'));

  // default profile of the MSIX app: %LOCALAPPDATA%\Claude-Data\claude_<publisher> (real folder)
  for (const name of listDirs(path.join(lad, 'Claude-Data'))) {
    const d = path.join(lad, 'Claude-Data', name);
    if (has(d) && !out.some((p) => p.original)) out.push({ id: 'main', original: true, dataDir: d, launchUserDataDir: null });
  }
  // non-MSIX installs keep the default profile in %APPDATA%\Claude
  if (!out.some((p) => p.original) && env.APPDATA) {
    const d = path.join(env.APPDATA, 'Claude');
    if (has(d)) out.push({ id: 'main', original: true, dataDir: d, launchUserDataDir: null });
  }

  // extra profiles: redirected location first (real data), then the plain one
  const extras = new Map<string, ClaudeProfile>();
  for (const pkg of listDirs(path.join(lad, 'Packages')).filter((n) => /^Claude_/i.test(n))) {
    const base = path.join(lad, 'Packages', pkg, 'LocalCache', 'Local');
    for (const name of listDirs(base)) {
      const m = /^ClaudeProfile-(.+)$/.exec(name);
      if (!m) continue;
      const d = path.join(base, name);
      if (has(d) && !extras.has(m[1].toLowerCase())) {
        extras.set(m[1].toLowerCase(), { id: m[1], original: false, dataDir: d, launchUserDataDir: path.join(lad, name) });
      }
    }
  }
  for (const name of listDirs(lad)) {
    const m = /^ClaudeProfile-(.+)$/.exec(name);
    if (!m || extras.has(m[1].toLowerCase())) continue;
    const d = path.join(lad, name);
    if (has(d)) extras.set(m[1].toLowerCase(), { id: m[1], original: false, dataDir: d, launchUserDataDir: d });
  }
  out.push(...[...extras.values()].sort((a, b) => a.id.localeCompare(b.id)));
  return out;
}

/** Parse the `claude` protocol handler command line into the desktop exe path. */
export function exeFromProtocolCommand(cmd: string): string | null {
  const m = /^\s*"([^"]+\.exe)"/i.exec(cmd) ?? /^\s*(\S+\.exe)/i.exec(cmd);
  return m ? m[1] : null;
}

/** Parse `reg query HKCU\Software\Classes\claude\shell\open\command` output. */
export function parseRegQueryDefault(out: string): string | null {
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*\(Default\)\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(line);
    if (m) return m[1].trim();
  }
  return null;
}

/** Fallback when the registry cannot be read: the MSIX app execution alias. */
export function desktopAliasExe(env: Record<string, string | undefined>): string | null {
  const p = path.join(localAppData(env), 'Microsoft', 'WindowsApps', 'claude-desktop.exe');
  try { fs.statSync(p); return p; } catch { return null; }
}
