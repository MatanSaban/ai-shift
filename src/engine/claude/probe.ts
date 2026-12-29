// Read-only probes of official binaries (`--version`, `auth status`, the usage numbers, `reg query`).
// These do not act on anything, so they do not go through the Launcher seam (which is for
// everything that starts or changes something the user sees). Tests inject a fake runner.
import { execFile } from 'node:child_process';
import { cleanChildEnv } from '../childEnv.ts';
import { errText } from '../util.ts';

/** A period after which nothing is old enough to be deleted. */
export const KEEP_DAYS = 36_500;

/**
 * Goes with every run of Claude Code that AI-Shift starts without a window, and with a sign-in. A session deletes old
 * conversations by itself, in the background: the ones older than `cleanupPeriodDays`, 30 days when no settings say
 * anything. The seats share the user's own conversations, so a run of AI-Shift must never be the one that deletes them.
 * (Those of the Claude app go only when they are older than this period too.) The windows the user works in follow the
 * user's own settings (`keepPeriod` in seatSettings.ts).
 */
export const KEEP_CONVERSATIONS = ['--settings', JSON.stringify({ cleanupPeriodDays: KEEP_DAYS })];

/** A check that gave no answer (it could not run, or it took too long) is tried again after this long. */
export const TRY_AGAIN_MS = 60_000;

export interface ProbeResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** no answer to what was asked: the program was not started (refused, or Windows could not start it), or AI-Shift itself ended it */
  notRun?: true;
}

export type ProbeRunner = (
  file: string,
  args: string[],
  /** `input` = everything the program gets on its standard input, which is closed behind it */
  opts: { env: Record<string, string>; cwd?: string; timeoutMs: number; signal?: AbortSignal; input?: string },
) => Promise<ProbeResult>;

/** The program runs when this returns (the promise is its end); `signal` ends it. */
export const execProbe: ProbeRunner = (file, args, opts) =>
  new Promise((resolve) => {
    try {
      const child = execFile(
        file,
        args,
        { env: opts.env, cwd: opts.cwd, timeout: opts.timeoutMs, signal: opts.signal, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
        (err, stdout, stderr) => {
          const e = err as (NodeJS.ErrnoException & { code?: unknown; killed?: boolean; signal?: string }) | null;
          resolve({
            code: e ? (typeof e.code === 'number' ? e.code : null) : 0,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            timedOut: !!(e && e.killed && e.signal === 'SIGTERM'),
            ...(e?.syscall?.startsWith('spawn') ? { notRun: true } : {}),
          });
        },
      );
      if (opts.input === undefined) return;
      child.stdin?.on('error', () => {}); // a program that ends without reading it: its answer says what happened
      child.stdin?.end(opts.input);
    } catch (err) {
      // some refusals of Windows come at once, like the one of a file that is being written
      resolve({ code: null, stdout: '', stderr: errText(err), timedOut: false, notRun: true });
    }
  });

/** Claude flavour of cleanChildEnv (shared with the Codex provider): adds CLAUDE_CONFIG_DIR for a non-default seat. */
export function cleanClaudeEnv(env: Record<string, string | undefined>, configDir: string | null): Record<string, string> {
  return cleanChildEnv(env, configDir ? { CLAUDE_CONFIG_DIR: configDir } : {});
}
