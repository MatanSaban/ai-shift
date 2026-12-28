// Full paths of the Windows tools and system DLLs AI-Shift uses. Never a bare name: Windows looks a bare
// program name up in the current folder (which is often a project folder) before PATH, and a bare DLL name
// next to the exe first.
import { win32 } from 'node:path';

type Env = Record<string, string | undefined>;

/** The Windows folder; anything that is not an absolute drive path counts as unset. */
export function windowsDir(env: Env): string {
  const dir = (env.SystemRoot ?? env.windir ?? '').trim();
  return /^[a-z]:[\\/]/i.test(dir) ? win32.normalize(dir) : 'C:\\Windows';
}

export const system32 = (env: Env, ...rest: string[]): string => win32.join(windowsDir(env), 'System32', ...rest);

export const regExe = (env: Env): string => system32(env, 'reg.exe');
export const cmdExe = (env: Env): string => system32(env, 'cmd.exe');
export const explorerExe = (env: Env): string => win32.join(windowsDir(env), 'explorer.exe');
export const powershellExe = (env: Env): string => system32(env, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
