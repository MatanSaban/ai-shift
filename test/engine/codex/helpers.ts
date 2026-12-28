// Shared test doubles for the Codex provider: fake clock, fake Launcher (spawns the fake
// app-server with the real child_process), temp folders.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { LaunchHandle, LaunchSpec, Launcher, ProviderContext } from '../../../src/shared/contract.ts';
import type { Timers } from '../../../src/engine/codex/rpc.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const FAKE_SERVER = join(here, 'fixtures', 'fake-app-server.mjs');

// Every temp folder made through tempDir() in this test process, removed when the file's tests end.
const madeDirs: string[] = [];
const launchers: FakeLauncher[] = [];

export function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), `shift-codex-${prefix}-`));
  madeDirs.push(d);
  return d;
}

after(async () => {
  for (const l of launchers) l.killAll();
  await new Promise((r) => setTimeout(r, 150)); // let killed children release their cwd
  for (const d of madeDirs.splice(0)) {
    // only folders this process created (exact paths from mkdtempSync, under the OS temp folder)
    if (dirname(d) !== tmpdir() || !basename(d).startsWith('shift-codex-')) continue;
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // still busy: left behind
    }
  }
});

export class FakeClock implements Timers {
  t: number;
  private seq = 0;
  private timers = new Map<number, { at: number; cb: () => void }>();
  constructor(start = Date.UTC(2026, 11, 5, 12, 0, 0)) {
    this.t = start;
  }
  now = (): number => this.t;
  setTimeout = (cb: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.timers.set(id, { at: this.t + Math.max(0, ms), cb });
    return id;
  };
  clearTimeout = (id: unknown): void => {
    this.timers.delete(id as number);
  };
  /** Earliest pending timer time, or null. */
  nextAt(): number | null {
    let best: number | null = null;
    for (const { at } of this.timers.values()) if (best === null || at < best) best = at;
    return best;
  }
  pendingTimes(): number[] {
    return [...this.timers.values()].map((x) => x.at).sort((a, b) => a - b);
  }
  /** Move time forward to `target`, firing due timers in order. */
  advanceTo(target: number): void {
    for (;;) {
      let pick: [number, { at: number; cb: () => void }] | null = null;
      for (const e of this.timers) if (e[1].at <= target && (!pick || e[1].at < pick[1].at)) pick = e;
      if (!pick) break;
      this.timers.delete(pick[0]);
      this.t = Math.max(this.t, pick[1].at);
      pick[1].cb();
    }
    this.t = Math.max(this.t, target);
  }
  advance(ms: number): void {
    this.advanceTo(this.t + ms);
  }
}

export async function waitFor(cond: () => boolean, timeoutMs = 8000, what = 'condition'): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export interface FakeLauncherOptions {
  /** Scenario for each app-server spawn (called per spawn). */
  scenario?: (spec: LaunchSpec) => string;
  pushUpdate?: boolean;
  /** Exit code of `codex login status`; null = it does not end. */
  loginStatusCode?: (spec: LaunchSpec) => number | null;
  /** Made-up identity the fake app-server reports for this spawn (per seat: look at spec.env.CODEX_HOME). */
  identity?: (spec: LaunchSpec) => { email?: string; accountId?: string };
}

/** A visible terminal the test ends by hand. */
export interface FakeTerminal {
  spec: LaunchSpec;
  killed: boolean;
  exit(code: number | null): void;
}

export class FakeLauncher implements Launcher {
  specs: LaunchSpec[] = [];
  urls: string[] = [];
  children: Array<ReturnType<typeof spawn>> = [];
  terminals: FakeTerminal[] = [];
  logFile: string;
  opts: FakeLauncherOptions;
  constructor(logDir: string, opts: FakeLauncherOptions = {}) {
    this.logFile = join(logDir, 'fake-server-log.jsonl');
    this.opts = opts;
    launchers.push(this);
  }

  received(): Array<{ method: string | null; id: unknown }> {
    if (!existsSync(this.logFile)) return [];
    return readFileSync(this.logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }

  appServerSpawns(): LaunchSpec[] {
    return this.specs.filter((s) => s.args.includes('app-server'));
  }

  liveChildren(): number {
    return this.children.filter((c) => c.exitCode === null && c.signalCode === null).length;
  }

  async openExternal(url: string): Promise<void> {
    this.urls.push(url);
  }

  async launch(spec: LaunchSpec): Promise<LaunchHandle> {
    this.specs.push(spec);
    if (spec.kind === 'child' && spec.args.includes('app-server')) {
      const idt = this.opts.identity ? this.opts.identity(spec) : {};
      const child = spawn(process.execPath, [FAKE_SERVER], {
        env: {
          ...spec.env, // LaunchSpec.env is the complete environment (contract)
          ...(idt.email ? { FAKE_EMAIL: idt.email } : {}),
          ...(idt.accountId ? { FAKE_ACCOUNT_ID: idt.accountId } : {}),
          FAKE_SCENARIO: this.opts.scenario ? this.opts.scenario(spec) : 'ok',
          FAKE_PUSH_UPDATE: this.opts.pushUpdate ? '1' : '0',
          FAKE_LOG: this.logFile,
        },
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
      this.children.push(child);
      child.stdout.setEncoding('utf8');
      child.stdin.on('error', () => undefined); // as in src/main/launcher.ts: the program may end while something is written to it
      return {
        pid: child.pid ?? null,
        onExit: (cb) => child.on('exit', (code) => cb(code)),
        kill: () => child.kill(),
        write: (d) => {
          child.stdin.write(d);
        },
        onStdout: (cb) => child.stdout.on('data', cb),
      };
    }
    if (spec.kind === 'child' && spec.args[0] === 'login' && spec.args[1] === 'status') {
      const code = this.opts.loginStatusCode ? this.opts.loginStatusCode(spec) : 0;
      return syntheticHandle(code, code !== null);
    }
    if (spec.kind === 'terminal') {
      const cbs: Array<(c: number | null) => void> = [];
      let done = false;
      const term: FakeTerminal = {
        spec,
        killed: false,
        exit: (code) => {
          if (done) return;
          done = true;
          cbs.forEach((cb) => cb(code));
        },
      };
      this.terminals.push(term);
      return { pid: null, onExit: (cb) => cbs.push(cb), kill: () => { term.killed = true; term.exit(1); } };
    }
    return syntheticHandle(null, false);
  }

  killAll(): void {
    for (const c of this.children) if (c.exitCode === null) c.kill();
  }
}

function syntheticHandle(code: number | null, exits = true): LaunchHandle {
  const cbs: Array<(c: number | null) => void> = [];
  if (exits) setTimeout(() => cbs.forEach((cb) => cb(code)), 5);
  return { pid: null, onExit: (cb) => cbs.push(cb), kill: () => {} };
}

/** Set for the Windows user, and not to be passed on: every comparison with the complete environment of a start checks it. */
const NOT_PASSED_ON = { CODEX_SQLITE_HOME: 'D:\\databases', CODEX_ACCESS_TOKEN: 'must-not-pass' };

export function makeCtx(dataDir: string, launcher: Launcher, clock: { now(): number }, env: Record<string, string | undefined> = {}): ProviderContext & { changes: number; logs: unknown[] } {
  const ctx = {
    dataDir,
    env: { USERPROFILE: dataDir, SystemRoot: 'C:\\Windows', ...NOT_PASSED_ON, ...env },
    now: () => clock.now(),
    log: (level: string, msg: string, data?: unknown) => {
      ctx.logs.push({ level, msg, data });
    },
    launcher,
    onChange: () => {
      ctx.changes++;
    },
    changes: 0,
    logs: [] as unknown[],
  };
  return ctx;
}
