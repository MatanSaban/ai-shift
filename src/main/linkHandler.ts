// Which app Windows gives the links of a scheme to. A link of the Codex app holds a prompt and a folder, and any
// program can register itself for `codex:`. So this is asked before one is opened (launcher.ts).
import { system32 } from '../engine/systemTools.ts';
import { nodeRequire } from './nodeRequire.ts';

const ASSOCF_IS_PROTOCOL = 0x1000;
const ASSOCSTR_COMMAND = 1;
const ASSOCSTR_APPID = 21;
const S_OK = 0;
const S_FALSE = 1; // there is an answer, longer than the buffer
const E_POINTER = 0x80004003 | 0; // the same

/** The package family of the installed app that gets the links of `scheme`; null = a program that is no app package, nobody, or no answer. */
export function linkFamily(scheme: string): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const query = nodeRequire('koffi').load(system32(process.env, 'shlwapi.dll'))
      .func('int32 __stdcall AssocQueryStringW(uint32 flags, int what, str16 assoc, str16 extra, _Out_ uint8_t* out, _Inout_ uint32* chars)');
    const ask = (what: number): { hr: number; text: string } => {
      const buf = Buffer.alloc(1024);
      const hr: number = query(ASSOCF_IS_PROTOCOL, what, scheme, null, buf, [buf.length / 2]);
      return { hr, text: hr === S_OK ? buf.toString('utf16le').split('\0')[0] : '' };
    };
    // an app package has no command line; a program that has one can write any app id next to it
    if ([S_OK, S_FALSE, E_POINTER].includes(ask(ASSOCSTR_COMMAND).hr)) return null;
    return /^([\w.-]+_[a-z0-9]{13})!/i.exec(ask(ASSOCSTR_APPID).text)?.[1] ?? null;
  } catch {
    return null;
  }
}
