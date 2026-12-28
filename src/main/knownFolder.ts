// Some folders as Windows itself answers them. Not from the environment, and not from SHGetKnownFolderPath
// either (that one follows the USERPROFILE variable of the process): whoever starts AI-Shift can set those,
// and nothing AI-Shift is started with may move its data folder (src/engine/util.ts), change where it takes the
// Windows tools from (src/engine/systemTools.ts) or which apps count as installed (src/engine/trust.ts).
import { userInfo } from 'node:os';
import { join, normalize } from 'node:path';
import { nodeRequire } from './nodeRequire.ts';
import { HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, registryText, WINDOWS_KEY } from './registry.ts';

/** null = Windows could not be asked. */
export function windowsFolder(): string | null {
  if (process.platform !== 'win32') return null;
  try {
    // the only DLL named without its folder: it is in every process already, so no other file can answer
    const kernel32 = nodeRequire('koffi').load('kernel32.dll');
    const buf = Buffer.alloc(520);
    kernel32.func('uint32 __stdcall GetSystemWindowsDirectoryW(_Out_ uint8_t* dir, uint32 chars)')(buf, buf.length / 2);
    const dir = buf.toString('utf16le').split('\0')[0];
    return /^[a-z]:\\/i.test(dir) ? dir : null;
  } catch {
    return null;
  }
}

/** The program folder (the app packages are in WindowsApps below it), and the one for 32-bit programs. null = Windows could not be asked. */
export function programFilesDir(value: 'ProgramFilesDir' | 'ProgramFilesDir (x86)' = 'ProgramFilesDir'): string | null {
  const dir = registryText(HKEY_LOCAL_MACHINE, WINDOWS_KEY, value) ?? '';
  return /^[a-z]:\\[^%]+$/i.test(dir) ? normalize(dir) : null;
}

/** The path the user moved the folder to (his registry); null = it is where it always is. */
function movedTo(profile: string): string | null {
  const dir = registryText(HKEY_CURRENT_USER, `${WINDOWS_KEY}\\Explorer\\User Shell Folders`, 'Local AppData')?.replace(/^%USERPROFILE%/i, () => profile) ?? '';
  return /^([a-z]:|\\)\\[^%]+$/i.test(dir) ? normalize(dir) : null;
}

/** The local app data folder of the user this process runs as. */
export function localAppDataDir(): string {
  const profile = userInfo().homedir; // from the token of the process
  return movedTo(profile) ?? join(profile, 'AppData', 'Local');
}
