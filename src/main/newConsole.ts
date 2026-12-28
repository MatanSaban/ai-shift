// Starts a program in a NEW visible console window with CreateProcessW (koffi),
// keeping its process handle: `onExit` reports the program's own exit code.
// The command line is built here with the MSVCRT / CommandLineToArgvW quoting
// rules and no shell is involved, so every argument arrives byte-for-byte
// (spaces, quotes, %, &, ^, Hebrew). The environment block is passed complete.
import type { LaunchHandle } from '../shared/contract.ts';
import { system32 } from '../engine/systemTools.ts';
import { nodeRequire } from './nodeRequire.ts';
import { quoteArg } from './quote.ts';

export interface NewConsoleSpec {
  file: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
  title?: string;
  /** Show the window without taking focus (default true). */
  noActivate?: boolean;
}

interface Api {
  koffi: any;
  CreateProcessW: any;
  WaitForSingleObject: any;
  GetExitCodeProcess: any;
  TerminateProcess: any;
  CloseHandle: any;
  STARTUPINFOW: any;
}

let api: Api | null | undefined;

function load(): Api | null {
  if (api !== undefined) return api;
  try {
    const koffi = nodeRequire('koffi');
    const k32 = koffi.load(system32(process.env, 'kernel32.dll'));
    const STARTUPINFOW = koffi.struct('SHIFT_STARTUPINFOW', {
      cb: 'uint32',
      lpReserved: 'void*',
      lpDesktop: 'void*',
      lpTitle: 'str16',
      dwX: 'uint32',
      dwY: 'uint32',
      dwXSize: 'uint32',
      dwYSize: 'uint32',
      dwXCountChars: 'uint32',
      dwYCountChars: 'uint32',
      dwFillAttribute: 'uint32',
      dwFlags: 'uint32',
      wShowWindow: 'uint16',
      cbReserved2: 'uint16',
      lpReserved2: 'void*',
      hStdInput: 'void*',
      hStdOutput: 'void*',
      hStdError: 'void*',
    });
    koffi.struct('SHIFT_PROCESS_INFORMATION', { hProcess: 'void*', hThread: 'void*', dwProcessId: 'uint32', dwThreadId: 'uint32' });
    api = {
      koffi,
      STARTUPINFOW,
      CreateProcessW: k32.func(
        'bool __stdcall CreateProcessW(str16 app, void* cmdLine, void* pa, void* ta, bool inherit, uint32 flags, void* env, str16 cwd, SHIFT_STARTUPINFOW* si, _Out_ SHIFT_PROCESS_INFORMATION* pi)',
      ),
      WaitForSingleObject: k32.func('uint32 __stdcall WaitForSingleObject(void* h, uint32 ms)'),
      GetExitCodeProcess: k32.func('bool __stdcall GetExitCodeProcess(void* h, _Out_ uint32* code)'),
      TerminateProcess: k32.func('bool __stdcall TerminateProcess(void* h, uint32 code)'),
      CloseHandle: k32.func('bool __stdcall CloseHandle(void* h)'),
    };
  } catch {
    api = null;
  }
  return api;
}

export function newConsoleAvailable(): boolean {
  return process.platform === 'win32' && load() !== null;
}

function utf16z(s: string): Buffer {
  return Buffer.from(`${s}\0`, 'utf16le');
}

/** Windows environment block: sorted (case-insensitive) "K=V\0...\0\0" in UTF-16. */
export function envBlock(env: Record<string, string>): Buffer {
  const keys = Object.keys(env).filter((k) => k && !k.includes('=') && !k.includes('\0'));
  keys.sort((a, b) => (a.toUpperCase() < b.toUpperCase() ? -1 : a.toUpperCase() > b.toUpperCase() ? 1 : 0));
  return Buffer.from(keys.map((k) => `${k}=${String(env[k]).replace(/\0/g, '')}\0`).join('') + '\0', 'utf16le');
}

export function commandLine(file: string, args: string[]): string {
  return [file, ...args].map(quoteArg).join(' ');
}

const CREATE_NEW_CONSOLE = 0x00000010;
const CREATE_UNICODE_ENVIRONMENT = 0x00000400;
const STARTF_USESHOWWINDOW = 0x00000001;
const SW_SHOWNOACTIVATE = 4;
const SW_SHOWNORMAL = 1;
const INFINITE = 0xffffffff;

export function startInNewConsole(spec: NewConsoleSpec): LaunchHandle {
  const a = load();
  if (!a) throw new Error('koffi unavailable');
  const si = {
    cb: a.koffi.sizeof(a.STARTUPINFOW),
    lpReserved: null,
    lpDesktop: null,
    lpTitle: spec.title ?? null,
    dwX: 0,
    dwY: 0,
    dwXSize: 0,
    dwYSize: 0,
    dwXCountChars: 0,
    dwYCountChars: 0,
    dwFillAttribute: 0,
    dwFlags: STARTF_USESHOWWINDOW,
    wShowWindow: spec.noActivate === false ? SW_SHOWNORMAL : SW_SHOWNOACTIVATE,
    cbReserved2: 0,
    lpReserved2: null,
    hStdInput: null,
    hStdOutput: null,
    hStdError: null,
  };
  const pi: Record<string, unknown> = {};
  const cmd = utf16z(commandLine(spec.file, spec.args)); // writable buffer, as CreateProcessW requires
  const ok = a.CreateProcessW(null, cmd, null, null, false, CREATE_NEW_CONSOLE | CREATE_UNICODE_ENVIRONMENT, envBlock(spec.env), spec.cwd ?? null, si, pi);
  if (!ok) throw new Error(`CreateProcessW failed for ${spec.file}`);
  const hProcess = pi.hProcess;
  a.CloseHandle(pi.hThread);

  const cbs: ((code: number | null) => void)[] = [];
  let exited: { code: number | null } | null = null;
  // Wait on a koffi worker thread (never blocks the main thread).
  a.WaitForSingleObject.async(hProcess, INFINITE, () => {
    const out = [0];
    const code = a.GetExitCodeProcess(hProcess, out) ? out[0] : null;
    a.CloseHandle(hProcess);
    exited = { code };
    for (const cb of cbs) cb(code);
  });
  return {
    pid: typeof pi.dwProcessId === 'number' ? pi.dwProcessId : null,
    onExit(cb) {
      if (exited) cb(exited.code);
      else cbs.push(cb);
    },
    kill() {
      if (!exited) a.TerminateProcess(hProcess, 1);
    },
  };
}
