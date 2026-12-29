// The publisher of a program file, read from its Authenticode signature by Windows itself
// (WinVerifyTrust): what `createTrust` (src/engine/trust.ts) asks before AI-Shift starts a program.
//   - The whole file is hashed and compared with the signature, and the certificate chain has to be valid,
//     so an unsigned, changed or self-signed file gives null.
//   - The file is opened for reading only, without sharing it for writing or deleting, and read through that
//     handle. Until it is closed Windows lets nobody change, replace, rename or delete the file (or rename a
//     folder it is in), but the program in it can be started.
//   - No window and no network: revocation lists and missing certificates are not fetched.
//   - It says who made the file, not that the file is new: an old version that the vendor signed passes. Only
//     the first signature in the file itself counts; a program that is signed through a catalog gives null.
//   - It runs on a worker thread of koffi: the programs are several hundred MB.
// The same open file without a look at the signature (`loadHoldFile`) is what the installer of an update is kept with:
// its content is compared with the signed manifest instead (update/install.ts).
import { system32 } from '../engine/systemTools.ts';
import type { OpenSigned, SignedFile } from '../engine/trust.ts';
import type { Log } from './log.ts';
import { nodeRequire } from './nodeRequire.ts';

/** WINTRUST_ACTION_GENERIC_VERIFY_V2 {00AAC56B-CD44-11D0-8CC2-00C04FC295EE} */
const GENERIC_VERIFY_V2 = Buffer.from('6bc5aa0044cdd0118cc200c04fc295ee', 'hex');
const NO_WINDOW = -1n; // INVALID_HANDLE_VALUE: there is nobody to ask
const WTD_UI_NONE = 2;
const WTD_CHOICE_FILE = 1;
const WTD_STATEACTION_VERIFY = 1;
const WTD_STATEACTION_CLOSE = 2;
const PROV_FLAGS = 0x10 /* REVOCATION_CHECK_NONE */ | 0x1000 /* CACHE_ONLY_URL_RETRIEVAL */ | 0x2000 /* DISABLE_MD2_MD4 */;
const CERT_NAME_ATTR_TYPE = 3;
const OID_ORGANISATION = '2.5.4.10';
const GENERIC_READ = 0x80000000;
const FILE_SHARE_READ = 1;
const OPEN_EXISTING = 3;
const INVALID_HANDLE = -1;

interface Api {
  koffi: any;
  FILE_INFO: any;
  DATA: any;
  PROVIDER_CERT: any;
  WinVerifyTrust: any;
  ProvDataFromStateData: any;
  GetProvSignerFromChain: any;
  GetProvCertFromChain: any;
  CertGetNameStringW: any;
  CreateFileW: any;
  GetFinalPathNameByHandleW: any;
  GetLastError: any;
  CloseHandle: any;
}

let loaded: Api | null = null; // once per process: koffi takes the name of a struct only once

function load(): Api {
  const koffi = nodeRequire('koffi');
  const wintrust = koffi.load(system32(process.env, 'wintrust.dll'));
  const crypt32 = koffi.load(system32(process.env, 'crypt32.dll'));
  const kernel32 = koffi.load(system32(process.env, 'kernel32.dll'));
  return {
    koffi,
    FILE_INFO: koffi.struct('SHIFT_WINTRUST_FILE_INFO', { cbStruct: 'uint32', pcwszFilePath: 'void*', hFile: 'intptr_t', pgKnownSubject: 'void*' }),
    DATA: koffi.struct('SHIFT_WINTRUST_DATA', {
      cbStruct: 'uint32',
      pPolicyCallbackData: 'void*',
      pSIPClientData: 'void*',
      dwUIChoice: 'uint32',
      fdwRevocationChecks: 'uint32',
      dwUnionChoice: 'uint32',
      pFile: 'void*',
      dwStateAction: 'uint32',
      hWVTStateData: 'void*',
      pwszURLReference: 'void*',
      dwProvFlags: 'uint32',
      dwUIContext: 'uint32',
      pSignatureSettings: 'void*',
    }),
    PROVIDER_CERT: koffi.struct('SHIFT_CRYPT_PROVIDER_CERT', { cbStruct: 'uint32', pCert: 'void*' }), // the first two members
    WinVerifyTrust: wintrust.func('int32 __stdcall WinVerifyTrust(intptr_t hwnd, void* action, void* data)'),
    ProvDataFromStateData: wintrust.func('void* __stdcall WTHelperProvDataFromStateData(void* state)'),
    GetProvSignerFromChain: wintrust.func('void* __stdcall WTHelperGetProvSignerFromChain(void* provData, uint32 signer, int counterSigner, uint32 idx)'),
    GetProvCertFromChain: wintrust.func('void* __stdcall WTHelperGetProvCertFromChain(void* signer, uint32 idx)'),
    CertGetNameStringW: crypt32.func('uint32 __stdcall CertGetNameStringW(void* cert, uint32 type, uint32 flags, str para, _Out_ uint8_t* name, uint32 cch)'),
    CreateFileW: kernel32.func('intptr_t __stdcall CreateFileW(str16 file, uint32 access, uint32 share, void* security, uint32 how, uint32 flags, void* like)'),
    GetFinalPathNameByHandleW: kernel32.func('uint32 __stdcall GetFinalPathNameByHandleW(intptr_t h, _Out_ uint8_t* path, uint32 chars, uint32 flags)'),
    GetLastError: kernel32.func('uint32 __stdcall GetLastError()'),
    CloseHandle: kernel32.func('bool __stdcall CloseHandle(intptr_t h)'),
  };
}

const call = (fn: any, ...args: unknown[]): Promise<number> =>
  new Promise((ok, fail) => fn.async(...args, (err: unknown, r: number) => (err ? fail(err) : ok(r))));

/** The organisation of the first signer; read while the verification state is still open. */
function organisation(a: Api, state: bigint): string | null {
  const provData = a.ProvDataFromStateData(state);
  const signer = provData && a.GetProvSignerFromChain(provData, 0, 0, 0);
  const cert = signer && a.GetProvCertFromChain(signer, 0);
  const pCert = cert && a.koffi.decode(cert, a.PROVIDER_CERT).pCert;
  if (!pCert) return null;
  const buf = Buffer.alloc(1024);
  const n = a.CertGetNameStringW(pCert, CERT_NAME_ATTR_TYPE, 0, OID_ORGANISATION, buf, buf.length / 2);
  return n > 1 ? buf.toString('utf16le', 0, (n - 1) * 2) : null;
}

/** Where an open file really is, as a plain drive path; a network file keeps the prefix. */
function finalPath(a: Api, h: number | bigint): string {
  const buf = Buffer.alloc(2 * 32768);
  const n = a.GetFinalPathNameByHandleW(h, buf, buf.length / 2, 0);
  return buf.toString('utf16le', 0, n * 2).replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
}

/** An open file: nobody can change, replace, rename or delete it until `close`. */
export interface HeldFile {
  /** where the open file really is */
  path: string;
  close(): void;
}
/** Throws when the file cannot be opened like that. */
export type HoldFile = (file: string) => HeldFile;

function hold(a: Api, file: string): HeldFile & { h: number | bigint } {
  const h = a.CreateFileW(file, GENERIC_READ, FILE_SHARE_READ, null, OPEN_EXISTING, 0, null);
  if (Number(h) === INVALID_HANDLE) throw new Error(`the file cannot be opened (error ${a.GetLastError()})`);
  let open = true;
  const close = (): void => {
    if (open) a.CloseHandle(h);
    open = false;
  };
  try {
    return { h, path: finalPath(a, h), close };
  } catch (e) {
    close();
    throw e;
  }
}

async function openSigned(a: Api, file: string): Promise<SignedFile> {
  const { h, path, close } = hold(a, file);
  try {
    return { path, signer: await signer(a, file, h), close };
  } catch (e) {
    close();
    throw e;
  }
}

/** `h` = the open file: Windows reads through it, `file` is only its name. */
async function signer(a: Api, file: string, h: number | bigint): Promise<string | null> {
  const { koffi } = a;
  // memory that stays in place while the call runs on another thread
  const blocks: bigint[] = [];
  const alloc = (type: unknown, n = 1): bigint => {
    const p = koffi.alloc(type, n);
    blocks.push(p);
    return p;
  };
  // copied with `encode`: Electron does not allow buffers over foreign memory (`koffi.view`), node does
  const copy = (bytes: Buffer): bigint => {
    const p = alloc('uint8', bytes.length);
    koffi.encode(p, 'uint8', bytes, bytes.length);
    return p;
  };
  try {
    const path = copy(Buffer.from(`${file}\0`, 'utf16le'));
    const action = copy(GENERIC_VERIFY_V2);
    const info = alloc(a.FILE_INFO);
    koffi.encode(info, a.FILE_INFO, { cbStruct: koffi.sizeof(a.FILE_INFO), pcwszFilePath: path, hFile: h, pgKnownSubject: null });
    const data = alloc(a.DATA);
    const fields = {
      cbStruct: koffi.sizeof(a.DATA),
      pPolicyCallbackData: null,
      pSIPClientData: null,
      dwUIChoice: WTD_UI_NONE,
      fdwRevocationChecks: 0,
      dwUnionChoice: WTD_CHOICE_FILE,
      pFile: info,
      dwStateAction: WTD_STATEACTION_VERIFY,
      hWVTStateData: null,
      pwszURLReference: null,
      dwProvFlags: PROV_FLAGS,
      dwUIContext: 0,
      pSignatureSettings: null,
    };
    koffi.encode(data, a.DATA, fields);
    const status = await call(a.WinVerifyTrust, NO_WINDOW, action, data);
    const state = koffi.decode(data, a.DATA).hWVTStateData;
    try {
      return status === 0 && state ? organisation(a, state) : null;
    } finally {
      // whatever the answer was, Windows keeps the state until it is told to let go
      koffi.encode(data, a.DATA, { ...fields, dwStateAction: WTD_STATEACTION_CLOSE, hWVTStateData: state });
      await call(a.WinVerifyTrust, NO_WINDOW, action, data);
    }
  } finally {
    for (const p of blocks) koffi.free(p);
  }
}

/** undefined = not available; `without` = what that means, for the log. */
function api(log: Log, without: string): Api | undefined {
  if (process.platform !== 'win32') return undefined;
  try {
    return (loaded ??= load());
  } catch (e) {
    log('warn', without, { error: String(e) });
    return undefined;
  }
}

/** undefined = the check is not available; then only the installed app packages are started. */
export function loadOpenSigned(log: Log): OpenSigned | undefined {
  const a = api(log, 'signatures cannot be read: only the installed app packages are started');
  return a && ((file) => openSigned(a, file));
}

/** For the installer of an update (update/install.ts). undefined = not available; then no update is installed. */
export function loadHoldFile(log: Log): HoldFile | undefined {
  const a = api(log, 'files cannot be held: no update is installed');
  return a && ((file) => hold(a, file));
}
