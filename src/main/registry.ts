// Reads text values of the registry through Windows itself (advapi32.dll): no reg.exe, no window.
import { system32 } from '../engine/systemTools.ts';
import { nodeRequire } from './nodeRequire.ts';

export const HKEY_CURRENT_USER = -0x7fffffff; // 0x80000001, sign-extended
export const HKEY_LOCAL_MACHINE = -0x7ffffffe;
export const WINDOWS_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion';

const RRF_TEXT_AS_IS = 0x2 | 0x4 | 0x10000000; // REG_SZ or REG_EXPAND_SZ, variables not filled in
const ERROR_FILE_NOT_FOUND = 2;

/** The value as it is stored; '' = there is none; null = Windows could not be asked, or it is not a (short) text. */
export function registryText(root: number, key: string, name: string): string | null {
  try {
    const advapi32 = nodeRequire('koffi').load(system32(process.env, 'advapi32.dll'));
    const RegGetValueW = advapi32.func('int32 __stdcall RegGetValueW(intptr_t root, str16 key, str16 name, uint32 flags, void* type, _Out_ uint8_t* data, _Inout_ uint32* size)');
    const buf = Buffer.alloc(2048);
    const error = RegGetValueW(root, key, name, RRF_TEXT_AS_IS, null, buf, [buf.length]);
    if (error === ERROR_FILE_NOT_FOUND) return '';
    return error === 0 ? buf.toString('utf16le').split('\0')[0] : null;
  } catch {
    return null;
  }
}
