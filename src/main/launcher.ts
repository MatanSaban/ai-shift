// The real Launcher: the only way anything outside AI-Shift gets started.
// - `spec.env`, when given, is the child's COMPLETE environment (never merged with AI-Shift's).
// - `terminal`: a new visible console running the program itself (CreateProcessW, no shell);
//   `onExit` gets the program's real exit code; arguments arrive exactly.
// - `child`: no shell, stdio pipes, write / onStdout / onExit / kill, hidden window.
// - `detached`: no shell, outlives AI-Shift (desktop apps, explorer.exe shell:AppsFolder\...).
// In a dry run (dev builds, SHIFT_DRY_RUN=1) nothing starts. In both cases the log gets the kind, the name of the
// program and the number of its arguments: they can hold a prompt, a folder or the title of a conversation.
import { spawn, type ChildProcess } from 'node:child_process';
import { win32 as winPath } from 'node:path';
import { DEV } from '../shared/build.ts';
import type { LaunchHandle, LaunchSpec, Launcher } from '../shared/contract.ts';
import { familyOf } from '../engine/trust.ts';
import { linkFamily } from './linkHandler.ts';
import type { Log } from './log.ts';
import { newConsoleAvailable, startInNewConsole } from './newConsole.ts';

export { quoteArg } from './quote.ts';

/**
 * All that may be handed to Windows to open: the links of the two apps. Never http, file or any other scheme. And
 * only while Windows gives them to the app of that company: the caller learns `link.other_app` when it would not.
 */
const APP_LINK = /^(claude|codex):[^\s"'\\]+$/i;

/** All that the log says about a link: `claude://code/new?q=...` holds a prompt and a folder. */
const schemeOf = (url: string): string | null => /^[a-z][a-z0-9+.-]*:/i.exec(url)?.[0].toLowerCase() ?? null;

export interface LauncherOptions {
  env: Record<string, string | undefined>;
  log: Log;
  openExternal(url: string): Promise<void>;
  dryRun: boolean;
  /** which app gets the links of a scheme (tests answer it themselves) */
  linkFamily?: (scheme: string) => string | null;
}

/** Environment for a child: `spec.env` as is when given, else AI-Shift's own minus Electron switches. */
export function childEnvironment(own: Record<string, string | undefined>, specEnv: Record<string, string> | undefined): Record<string, string> {
  if (specEnv) return { ...specEnv };
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(own)) if (v !== undefined) env[k] = v;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  if (DEV) delete env.SHIFT_RENDERER_URL;
  return env;
}

/** What the log says about a start. */
export function describeSpec(spec: LaunchSpec): { kind: LaunchSpec['kind']; program: string; args: number } {
  return { kind: spec.kind, program: winPath.basename(spec.file), args: spec.args.length };
}

function handleOf(child: ChildProcess): LaunchHandle {
  const exitCbs: ((code: number | null) => void)[] = [];
  let exited: { code: number | null } | null = null;
  const done = (code: number | null) => {
    if (exited) return;
    exited = { code };
    for (const cb of exitCbs) cb(code);
  };
  child.on('exit', (code) => done(code));
  child.on('error', () => done(null));
  const h: LaunchHandle = {
    pid: child.pid ?? null,
    onExit(cb) {
      if (exited) cb(exited.code);
      else exitCbs.push(cb);
    },
    kill() {
      if (exited || child.pid === undefined) return;
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    },
  };
  if (child.stdin) {
    child.stdin.on('error', () => undefined);
    h.write = (data) => void child.stdin?.write(data);
  }
  if (child.stdout) {
    child.stdout.setEncoding('utf8');
    h.onStdout = (cb) => void child.stdout?.on('data', (c: string) => cb(c));
  }
  return h;
}

/** Dry run: nothing starts. A `child` stays silent (callers time out), others "exit" with 0. */
function dryHandle(kind: LaunchSpec['kind']): LaunchHandle {
  const h: LaunchHandle = {
    pid: null,
    onExit: (cb) => {
      if (kind !== 'child') setTimeout(() => cb(0), 0);
    },
    kill() {},
  };
  if (kind === 'child') {
    h.write = () => undefined;
    h.onStdout = () => undefined;
  }
  return h;
}

export function createLauncher(opts: LauncherOptions): Launcher {
  const { log, dryRun } = opts;
  return {
    async launch(spec) {
      const shown = describeSpec(spec);
      if (dryRun) {
        log('info', 'launcher dry run', shown);
        return dryHandle(spec.kind);
      }
      log('info', 'launch', shown);
      const env = childEnvironment(opts.env, spec.env);
      switch (spec.kind) {
        case 'terminal': {
          if (newConsoleAvailable()) return startInNewConsole({ file: spec.file, args: spec.args, cwd: spec.cwd, env, title: spec.title });
          // Fallback without koffi: Node gives a detached child its own console window on Windows.
          log('warn', 'terminal launch without koffi: console window via Node detached spawn');
          return handleOf(spawn(spec.file, spec.args, { cwd: spec.cwd, env, detached: true, stdio: 'inherit', windowsHide: false, shell: false }));
        }
        case 'detached': {
          const child = spawn(spec.file, spec.args, { cwd: spec.cwd, env, detached: true, stdio: 'ignore', windowsHide: true, shell: false });
          child.unref();
          return handleOf(child);
        }
        case 'child': {
          const child = spawn(spec.file, spec.args, { cwd: spec.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false });
          child.stderr?.setEncoding('utf8');
          child.stderr?.on('data', (c: string) => log('debug', 'child stderr', { program: shown.program, chars: c.length }));
          return handleOf(child);
        }
      }
    },
    async openExternal(url) {
      if (!APP_LINK.test(url)) {
        log('warn', 'link refused: only claude: and codex: links are opened', { scheme: schemeOf(url) });
        throw new Error('link refused');
      }
      if (dryRun) {
        log('info', 'launcher dry run: openExternal', { scheme: schemeOf(url) });
        return;
      }
      const vendor = /^claude:/i.test(url) ? 'claude' : 'codex';
      if ((opts.linkFamily ?? linkFamily)(vendor)?.toLowerCase() !== familyOf(vendor).toLowerCase()) {
        log('warn', 'link not opened: Windows would not give it to the app of the vendor', { scheme: schemeOf(url) });
        throw new Error('link.other_app');
      }
      log('info', 'openExternal', { scheme: schemeOf(url) });
      await opts.openExternal(url);
    },
  };
}
