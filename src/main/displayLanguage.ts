// The language in which Windows shows its own windows to this user. The app speaks it until the user has chosen a
// language in the settings (src/engine/settings.ts): Hebrew when it is Hebrew, English for every other one.
import type { Settings } from '../shared/contract.ts';
import { system32 } from '../engine/systemTools.ts';
import { nodeRequire } from './nodeRequire.ts';

const HEBREW = 0x0d; // LANG_HEBREW

/** The lower 10 bits of a Windows language id are the language, the rest is the country. */
export function languageOf(langId: number): Settings['language'] {
  return (langId & 0x3ff) === HEBREW ? 'he' : 'en';
}

/** English when Windows could not be asked. */
export function displayLanguage(): Settings['language'] {
  if (process.platform !== 'win32') return 'en';
  try {
    const kernel32 = nodeRequire('koffi').load(system32(process.env, 'kernel32.dll'));
    return languageOf(kernel32.func('uint16 __stdcall GetUserDefaultUILanguage()')());
  } catch {
    return 'en';
  }
}
