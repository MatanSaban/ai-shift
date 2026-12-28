// Is AI-Shift running with full administrator rights? Everything it starts (consoles, the Claude and Codex
// apps) would inherit them, and an app started that way no longer talks to a copy started normally.
//   raised   "Run as administrator" on an account that also has a normal mode: AI-Shift refuses to start,
//            because starting it the normal way is always possible
//   always   the account has no normal mode (UAC switched off, the built-in Administrator): refusing would
//            mean AI-Shift never works there, so it starts and says so, once with a message (src/main/main.ts) and
//            from then on in the tray
// This protects from a wrong click, not from an attacker: when Windows does not answer, AI-Shift starts.
import { system32 } from '../engine/systemTools.ts';
import { nodeRequire } from './nodeRequire.ts';

export type Elevation = 'normal' | 'raised' | 'always';

const TOKEN_QUERY = 0x8;
const TOKEN_ELEVATION_TYPE = 18;
const TOKEN_ELEVATION = 20;
const TYPE_FULL = 2; // 1 = default (no second, normal token), 2 = full, 3 = limited (the normal half)

export function elevationOf(type: number, elevated: boolean): Elevation {
  if (!elevated) return 'normal';
  return type === TYPE_FULL ? 'raised' : 'always';
}

/** Reads this process's own token. Unreadable counts as normal: it must not keep AI-Shift from starting. */
export function readElevation(): Elevation {
  if (process.platform !== 'win32') return 'normal';
  try {
    const koffi = nodeRequire('koffi');
    const advapi32 = koffi.load(system32(process.env, 'advapi32.dll'));
    const kernel32 = koffi.load(system32(process.env, 'kernel32.dll'));
    const OpenProcessToken = advapi32.func('bool __stdcall OpenProcessToken(intptr_t process, uint32 access, _Out_ intptr_t* token)');
    const GetTokenInformation = advapi32.func('bool __stdcall GetTokenInformation(intptr_t token, int what, _Out_ uint32* value, uint32 size, _Out_ uint32* needed)');
    const CloseHandle = kernel32.func('bool __stdcall CloseHandle(intptr_t h)');
    const token = [0];
    if (!OpenProcessToken(-1 /* this process */, TOKEN_QUERY, token)) return 'normal';
    try {
      const read = (what: number): number => {
        const value = [0];
        if (!GetTokenInformation(token[0], what, value, 4, [0])) throw new Error(`token information ${what}`);
        return value[0];
      };
      return elevationOf(read(TOKEN_ELEVATION_TYPE), read(TOKEN_ELEVATION) !== 0);
    } finally {
      CloseHandle(token[0]);
    }
  } catch {
    return 'normal';
  }
}
