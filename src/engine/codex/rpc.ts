// Minimal JSON-RPC client for `codex app-server` over stdio (one JSON object per line, no
// "jsonrpc" field). Only the read-only methods AI-Shift needs can be sent: the allow-list below is
// the single place that decides it. Requests coming FROM the server (approvals and the like) are
// never answered.

import type { LaunchHandle } from '../../shared/contract.ts';

export const ALLOWED_REQUESTS: ReadonlySet<string> = new Set(['initialize', 'account/read', 'account/rateLimits/read']);
export const ALLOWED_NOTIFICATIONS: ReadonlySet<string> = new Set(['initialized']);

export interface Timers {
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(t: unknown): void;
}

export const realTimers: Timers = {
  setTimeout: (cb, ms) => setTimeout(cb, ms),
  clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
};

export class RpcError extends Error {
  code: number | null;
  data: unknown;
  /** what the server wrote. It may name a conversation or a folder, so it is not in `message`, which gets into the log */
  said: string;
  constructor(message: string, code: number | null, data?: unknown, said = '') {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
    this.said = said;
  }
}

interface Pending { resolve(v: unknown): void; reject(e: Error): void; timer: unknown; method: string; }

export class RpcSession {
  handle: LaunchHandle;
  timers: Timers;
  exited = false;
  exitCode: number | null = null;
  private nextId = 1;
  private buf = '';
  private pending = new Map<number, Pending>();
  private notificationListeners: Array<(method: string, params: unknown) => void> = [];
  private exitListeners: Array<(code: number | null) => void> = [];
  private onLog: (level: 'debug' | 'warn', msg: string, data?: unknown) => void;

  constructor(handle: LaunchHandle, timers: Timers, onLog: (level: 'debug' | 'warn', msg: string, data?: unknown) => void) {
    if (typeof handle.write !== 'function' || typeof handle.onStdout !== 'function') {
      throw new Error('launcher returned a child without stdio');
    }
    this.handle = handle;
    this.timers = timers;
    this.onLog = onLog;
    handle.onStdout((chunk) => this.feed(chunk));
    handle.onExit((code) => {
      this.exited = true;
      this.exitCode = code;
      for (const [id, p] of this.pending) {
        this.timers.clearTimeout(p.timer);
        p.reject(new RpcError(`app-server exited (${code}) during ${p.method}`, null));
        this.pending.delete(id);
      }
      for (const l of this.exitListeners) l(code);
    });
  }

  onNotification(cb: (method: string, params: unknown) => void): void {
    this.notificationListeners.push(cb);
  }

  onExit(cb: (code: number | null) => void): void {
    this.exitListeners.push(cb);
  }

  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (!ALLOWED_REQUESTS.has(method)) return Promise.reject(new Error(`method not allowed: ${method}`));
    if (this.exited) return Promise.reject(new RpcError('app-server is not running', null));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = this.timers.setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError(`timeout waiting for ${method}`, null));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      const msg: Record<string, unknown> = { id, method };
      if (params !== undefined) msg.params = params;
      this.send(msg);
    });
  }

  notify(method: string, params: unknown): void {
    if (!ALLOWED_NOTIFICATIONS.has(method)) throw new Error(`notification not allowed: ${method}`);
    this.send({ method, params });
  }

  close(): void {
    for (const [id, p] of this.pending) {
      this.timers.clearTimeout(p.timer);
      p.reject(new RpcError('session closed', null));
      this.pending.delete(id);
    }
    if (!this.exited) {
      try {
        this.handle.kill();
      } catch {
        // already gone
      }
    }
  }

  private send(msg: Record<string, unknown>): void {
    (this.handle.write as (d: string) => void)(`${JSON.stringify(msg)}\n`);
  }

  private feed(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (line) this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.onLog('debug', 'codex app-server: non-JSON line ignored');
      return;
    }
    const hasId = typeof msg.id === 'number' || typeof msg.id === 'string';
    if (typeof msg.method === 'string') {
      if (hasId) {
        // A request from the server (e.g. an approval). AI-Shift never answers those.
        this.onLog('warn', 'codex app-server sent a request; ignored', { method: msg.method });
        return;
      }
      for (const l of this.notificationListeners) l(msg.method, msg.params);
      return;
    }
    if (!hasId) return;
    const p = this.pending.get(Number(msg.id));
    if (!p) return;
    this.pending.delete(Number(msg.id));
    this.timers.clearTimeout(p.timer);
    if (msg.error && typeof msg.error === 'object') {
      const e = msg.error as { message?: unknown; code?: unknown; data?: unknown };
      const code = typeof e.code === 'number' ? e.code : null;
      p.reject(new RpcError(`app-server answered ${p.method} with error ${code ?? 'without a code'}`, code, e.data, typeof e.message === 'string' ? e.message : ''));
    } else {
      p.resolve(msg.result);
    }
  }
}
