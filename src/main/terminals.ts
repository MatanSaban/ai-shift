// Which terminal windows AI-Shift opened on one of its accounts (a seat: <dataDir>\seats\...) are still open.
//
// Such a window is a program of its own and stays open when AI-Shift quits. Deleting the seat under it would take
// away the sign-in and the conversation it is writing, and it could write its folder again afterwards. So the
// windows are kept in a small file of the data folder, for `--remove-data` (commands.ts) and for a later run.
// Windows gives the id of an ended process to another one, so a window counts as open only while a process
// with that id AND that start time runs. Windows that AI-Shift did not open are none of its business.
import { join, relative } from 'node:path';
import type { LaunchSpec, Launcher } from '../shared/contract.ts';
import { TERMINALS_FILE } from '../engine/dataFolder.ts';
import { system32 } from '../engine/systemTools.ts';
import { errText, isInside, readJson, writeJsonAtomic } from '../engine/util.ts';
import type { Log } from './log.ts';
import { nodeRequire } from './nodeRequire.ts';

export interface OpenTerminal {
  pid: number;
  /** `StartOf` of the process when it was started */
  started: string;
  /** name of the seat folder */
  seat: string;
}

/** When the process with this id started; null = no such process runs, '?' = Windows could not be asked. */
export type StartOf = (pid: number) => string | null;

const QUERY_AND_WAIT = 0x1000 | 0x100000; // PROCESS_QUERY_LIMITED_INFORMATION, SYNCHRONIZE
const WAIT_TIMEOUT = 258; // still running
const TIME = '_Out_ uint64_t*';

let k32: { OpenProcess: any; GetProcessTimes: any; WaitForSingleObject: any; CloseHandle: any } | null = null;

export const startOfProcess: StartOf = (pid) => {
  try {
    if (!k32) {
      const lib = nodeRequire('koffi').load(system32(process.env, 'kernel32.dll'));
      k32 = {
        OpenProcess: lib.func('intptr_t __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)'),
        GetProcessTimes: lib.func(`bool __stdcall GetProcessTimes(intptr_t h, ${TIME} created, ${TIME} ended, ${TIME} kernel, ${TIME} user)`),
        WaitForSingleObject: lib.func('uint32 __stdcall WaitForSingleObject(intptr_t h, uint32 ms)'),
        CloseHandle: lib.func('bool __stdcall CloseHandle(intptr_t h)'),
      };
    }
    const h = k32.OpenProcess(QUERY_AND_WAIT, false, pid);
    if (!Number(h)) return null; // nobody has this id, or a process of another user, which AI-Shift did not start
    try {
      if (k32.WaitForSingleObject(h, 0) !== WAIT_TIMEOUT) return null; // it has ended, somebody still holds it
      const created = [0n];
      return k32.GetProcessTimes(h, created, [0n], [0n], [0n]) ? String(created[0]) : '?';
    } finally {
      k32.CloseHandle(h);
    }
  } catch {
    try {
      process.kill(pid, 0); // only asks
      return '?';
    } catch {
      return null;
    }
  }
};

/** The windows that are still open. */
export function openTerminals(dataDir: string, startOf: StartOf = startOfProcess): OpenTerminal[] {
  const { terminals } = readJson<{ terminals?: Partial<OpenTerminal>[] }>(join(dataDir, TERMINALS_FILE), {});
  return (Array.isArray(terminals) ? terminals : []).filter((t): t is OpenTerminal => {
    if (!Number.isInteger(t?.pid) || typeof t.started !== 'string' || typeof t.seat !== 'string') return false;
    const now = startOf(t.pid!);
    return now !== null && (now === t.started || now === '?' || t.started === '?');
  });
}

/** Name of the seat folder a program is started on; null = none of this app's. */
function seatOf(dataDir: string, env: LaunchSpec['env']): string | null {
  const seats = join(dataDir, 'seats');
  const dir = [env?.CLAUDE_CONFIG_DIR, env?.CODEX_HOME].find((d) => d && isInside(d, seats));
  return dir ? relative(seats, dir).split(/[\\/]/)[0] || null : null;
}

/** The launcher, with a note of every terminal window it opens on a seat. */
export function rememberTerminals(launcher: Launcher, dataDir: string, log: Log, startOf: StartOf = startOfProcess): Launcher {
  /** The file holds the open windows only: ended ones drop out whenever it is written. */
  const save = (added: OpenTerminal[]): void => {
    try {
      writeJsonAtomic(join(dataDir, TERMINALS_FILE), { v: 1, terminals: [...openTerminals(dataDir, startOf), ...added] });
    } catch (err) {
      log('warn', 'the open terminal windows could not be saved', { error: errText(err) });
    }
  };
  return {
    openExternal: (url) => launcher.openExternal(url),
    terminalOpenOn(configDir, exceptPid) {
      const seat = seatOf(dataDir, { CODEX_HOME: configDir });
      return seat !== null && openTerminals(dataDir, startOf).some((t) => t.seat === seat && t.pid !== exceptPid);
    },
    async launch(spec) {
      const handle = await launcher.launch(spec);
      const seat = spec.kind === 'terminal' ? seatOf(dataDir, spec.env) : null;
      const started = seat && handle.pid !== null ? startOf(handle.pid) : null;
      if (seat && handle.pid !== null && started !== null) {
        save([{ pid: handle.pid, started, seat }]);
        handle.onExit(() => save([]));
      }
      return handle;
    },
  };
}
