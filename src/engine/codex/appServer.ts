// Live usage for AI-Shift's own Codex seat: `codex app-server` under CODEX_HOME = <dataDir>\seats\codex.
//
// One poll = (login check while not known to be connected) -> app-server session -> `initialize`
// -> `initialized` -> `account/read` -> `account/rateLimits/read`. Polls are never closer than
// POLL_MS (300 s; an explicit refresh, and a login check that took too long, may poll after
// ON_DEMAND_MIN_MS = 60 s), failures back off exponentially, a child that dies is restarted with a
// capped backoff, and `account/rateLimits/updated` notifications are merged into the last full read.
//
// Mode 'per_poll' (default) runs one short-lived app-server per poll and kills it right after the
// read, so no codex process lingers between polls. Mode 'persistent' keeps one child alive to
// receive update notifications between polls.

import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import type { LaunchHandle, Launcher, ProviderContext } from '../../shared/contract.ts';
import { BRAND, VERSION } from '../../shared/brand.ts';
import { mergeRateLimitsUpdate } from './mapping.ts';
import { cleanChildEnv } from '../childEnv.ts';
import { RpcError, RpcSession } from './rpc.ts';
import type { Timers } from './rpc.ts';

export const POLL_MS = 300_000;
/** An explicit refresh (UI refresh action) may poll this soon after the previous poll, never sooner. */
export const ON_DEMAND_MIN_MS = 60_000;
export const MAX_ERROR_BACKOFF_MS = 15 * 60_000;
export const RESTART_BASE_MS = 15_000;
export const MAX_RESTART_BACKOFF_MS = 5 * 60_000;
/** A persistent child that lived this long resets the restart backoff when it dies. */
export const HEALTHY_SESSION_MS = 10 * 60_000;
export const NOT_CONNECTED_RECHECK_MS = 5 * 60_000;
export const RPC_TIMEOUT_MS = 15_000;
export const LOGIN_STATUS_TIMEOUT_MS = 20_000;

/**
 * On every Codex that runs on a seat home: the sign-in is a file in that folder, not an entry in the credential store
 * of Windows, which Codex can use too. The same for the sign-ins of MCP servers that the user makes in a window there:
 * they have a setting of their own, and without it Codex prefers the credential store (both are in the configuration
 * reference of its documentation). So all of them go with the folder when that is deleted, and nothing stays behind.
 * This counts above a `config.toml`; only what an administrator has set for Codex on this PC counts above this.
 */
export const FILE_STORE: readonly string[] = ['-c', 'cli_auth_credentials_store="file"', '-c', 'mcp_oauth_credentials_store="file"'];

/**
 * On a Codex window on a seat home, behind its other arguments: FILE_STORE, and no shared background server. That one
 * would go on with the sign-in when the window is closed, also after the folder was deleted. And the program inside
 * the Codex app cannot start it: the window would end with an error at once (tried with the installed version).
 */
export const WINDOW_ARGS: readonly string[] = [...FILE_STORE, '-c', 'features.daemon_auto_start=false'];

/**
 * Most restrictive sandbox / approval settings the binary offers, plus no plugin/app/update side work. What is switched
 * off stands in the settings, not behind `--disable`, which does the same: Codex ends at once on a name there that it
 * does not know, and an older one does not know them all. In the settings such a name does no harm (tried with the
 * installed version).
 */
export const APP_SERVER_ARGS: readonly string[] = [
  '-s', 'read-only',
  '-a', 'never',
  'app-server',
  '--listen', 'stdio://',
  '-c', 'sandbox_mode="read-only"',
  '-c', 'approval_policy="never"',
  '-c', 'features.plugins=false',
  '-c', 'features.plugin_discovery_prefetch=false',
  '-c', 'features.remote_plugin=false',
  '-c', 'features.in_app_updates=false',
  '-c', 'features.apps=false',
  '-c', 'features.daemon_auto_start=false',
];

export const CLIENT_INFO = { name: BRAND.packageName, title: BRAND.productName, version: VERSION };

export type SeatStatus = 'unknown' | 'missing' | 'not_connected' | 'connected';
export type AppServerMode = 'per_poll' | 'persistent';

export interface SeatAccount {
  key: string | null;      // 8 chars for the account id; never the email
  type: string | null;     // 'chatgpt' | 'apiKey' | ...
  planType: string | null;
  /** sha256 of (email or user id) + account id: compares two seats for "same ChatGPT account".
   *  Memory only: never stored, logged or shown. Null when the server gave nothing to compare. */
  identity: string | null;
}

export interface MonitorDeps {
  launcher: Launcher;
  seatHome: string;
  /** parent environment; every child gets cleanChildEnv(env) + CODEX_HOME as its COMPLETE env */
  env: Record<string, string | undefined>;
  checkHome(): void;                     // throws when no codex process may run on the seat home (index.ts)
  getExe(): Promise<string | null>;
  onLaunchFailure(): void;               // e.g. invalidate the cached binary path
  now(): number;
  timers: Timers;
  log: ProviderContext['log'];
  onUpdate(): void;
  mode: AppServerMode;
}

function shortKey(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const clean = v.replace(/^(user|account|org)-/i, '').replace(/[^A-Za-z0-9]/g, '');
  return clean.length >= 4 ? clean.slice(0, 8).toLowerCase() : null;
}

export class AppServerMonitor {
  deps: MonitorDeps;
  seat: SeatStatus = 'unknown';
  account: SeatAccount | null = null;
  rateLimits: unknown = null;            // last full `account/rateLimits/read` result, merged with updates
  lastReadAt: number | null = null;      // when `rateLimits` was last confirmed
  lastError: string | null = null;
  blockedReason: string | null = null;
  consecutiveFailures = 0;
  late = 0;                              // how often in a row `codex login status` took too long
  deaths = 0;
  pollCount = 0;                         // polls started (for tests / diagnostics)
  spawnCount = 0;
  lastPollAt = -Infinity;
  nextAt: number | null = null;
  running = false;
  private stopped = true;
  private timer: unknown = null;
  private session: RpcSession | null = null;
  private sessionStartedAt = 0;
  private lastLoginCheckAt = -Infinity;
  private forceLoginCheck = false;
  private idleWaiters: Array<() => void> = [];
  private loginHandle: LaunchHandle | null = null;

  constructor(deps: MonitorDeps) {
    this.deps = deps;
  }

  /** `delayMs` staggers the first poll (several seats must not all start in the same second). */
  start(delayMs = 0): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(this.deps.now() + Math.max(0, delayMs));
  }

  /** No further poll. One that is running goes on and ends by itself (`idle`), but starts nothing new. */
  finish(): void {
    this.stopped = true;
    this.clearTimer();
  }

  stop(): void {
    this.finish();
    this.closeSession();
    const h = this.loginHandle;
    this.loginHandle = null;
    if (h) {
      try {
        h.kill();
      } catch {
        // gone
      }
    }
  }

  /** Ask for a poll as soon as pacing allows. `recheckSeat` re-runs the login check. */
  async refresh(recheckSeat = false): Promise<void> {
    if (this.stopped) return;
    if (recheckSeat) this.forceLoginCheck = true;
    if (this.running) return; // it looks at forceLoginCheck again when it ends
    const at = Math.max(this.deps.now(), this.lastPollAt + ON_DEMAND_MIN_MS);
    if (at <= this.deps.now()) {
      this.clearTimer();
      await this.poll();
    } else if (this.nextAt === null || at < this.nextAt) {
      this.schedule(at);
    }
  }

  /** The sign-in is being deleted: nothing that was read before counts any more, the next poll asks again. */
  forget(): void {
    this.reset('unknown');
  }

  private reset(seat: SeatStatus): void {
    this.seat = seat;
    this.account = null;
    this.rateLimits = null;
    this.lastReadAt = null;
    this.late = 0;
  }

  /** Resolves when no poll is running. */
  idle(): Promise<void> {
    if (!this.running) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  private clearTimer(): void {
    if (this.timer !== null) this.deps.timers.clearTimeout(this.timer);
    this.timer = null;
    this.nextAt = null;
  }

  private schedule(at: number): void {
    this.clearTimer();
    if (this.stopped) return;
    this.nextAt = at;
    this.timer = this.deps.timers.setTimeout(() => {
      this.timer = null;
      this.nextAt = null;
      void this.poll();
    }, Math.max(0, at - this.deps.now()));
  }

  private closeSession(): void {
    const s = this.session;
    this.session = null;
    if (s) s.close();
  }

  private async seatHomeExists(): Promise<boolean> {
    try {
      return (await stat(this.deps.seatHome)).isDirectory();
    } catch {
      return false;
    }
  }

  private async launch(exe: string, args: string[], title: string): Promise<LaunchHandle> {
    this.deps.checkHome();
    try {
      this.spawnCount++;
      return await this.deps.launcher.launch({ kind: 'child', file: exe, args, cwd: this.deps.seatHome, env: cleanChildEnv(this.deps.env, { CODEX_HOME: this.deps.seatHome }), title });
    } catch (e) {
      this.deps.onLaunchFailure();
      throw e;
    }
  }

  /** `codex login status` under the seat home: exit code 0 = signed in; null = no answer in time. Output is ignored. */
  private async loginStatus(exe: string): Promise<boolean | null> {
    const h = await this.launch(exe, ['login', 'status', ...FILE_STORE], `${BRAND.productName} - codex login status`);
    this.loginHandle = h;
    return new Promise<boolean | null>((resolve) => {
      let settled = false;
      const timer = this.deps.timers.setTimeout(() => {
        if (settled) return;
        settled = true;
        if (this.loginHandle === h) this.loginHandle = null;
        try {
          h.kill();
        } catch {
          // gone
        }
        resolve(null);
      }, LOGIN_STATUS_TIMEOUT_MS);
      h.onExit((code) => {
        if (settled) return;
        settled = true;
        if (this.loginHandle === h) this.loginHandle = null;
        this.deps.timers.clearTimeout(timer);
        resolve(code === 0);
      });
    });
  }

  private async ensureSession(exe: string): Promise<RpcSession> {
    if (this.session && !this.session.exited) return this.session;
    const handle = await this.launch(exe, [...APP_SERVER_ARGS, ...FILE_STORE], `${BRAND.productName} - codex app-server`);
    const s = new RpcSession(handle, this.deps.timers, (level, msg, data) => this.deps.log(level, msg, data));
    this.session = s;
    this.sessionStartedAt = this.deps.now();
    s.onNotification((method, params) => this.onNotification(method, params));
    s.onExit((code) => this.onSessionExit(s, code));
    await s.request('initialize', { clientInfo: CLIENT_INFO }, RPC_TIMEOUT_MS);
    s.notify('initialized', {});
    return s;
  }

  private onNotification(method: string, params: unknown): void {
    if (method === 'account/rateLimits/updated') {
      if (this.rateLimits === null) return; // nothing to merge into; the next full read covers it
      this.rateLimits = mergeRateLimitsUpdate(this.rateLimits, params);
      this.lastReadAt = this.deps.now();
      this.deps.onUpdate();
    } else if (method === 'account/updated' && !this.running) { // a running poll reads the account itself
      void this.refresh(true);
    }
  }

  private onSessionExit(s: RpcSession, code: number | null): void {
    if (this.session !== s) return; // closed on purpose
    this.session = null;
    if (this.stopped || this.running) return; // a running poll handles its own failure
    if (this.deps.now() - this.sessionStartedAt > HEALTHY_SESSION_MS) this.deaths = 0;
    this.deaths++;
    const delay = Math.min(RESTART_BASE_MS * 2 ** (this.deaths - 1), MAX_RESTART_BACKOFF_MS);
    this.deps.log('warn', 'codex app-server exited; restart scheduled', { code, delayMs: delay });
    const at = Math.max(this.nextAt ?? 0, this.lastPollAt + POLL_MS, this.deps.now() + delay);
    this.schedule(at);
  }

  private summarizeAccount(result: unknown, rateLimitsAccountId: unknown): SeatAccount | null {
    const acct = (result as { account?: unknown } | null)?.account;
    if (!acct || typeof acct !== 'object') return null;
    const a = acct as Record<string, unknown>;
    let key = shortKey(rateLimitsAccountId) ?? shortKey(a.accountId) ?? shortKey(a.userId);
    if (!key && typeof a.email === 'string' && a.email) {
      key = createHash('sha256').update(a.email.toLowerCase()).digest('hex').slice(0, 8);
    }
    // Same person in two workspaces = two accounts with their own limits, so the account id is part of it.
    const who = typeof a.email === 'string' && a.email ? `e:${a.email.trim().toLowerCase()}`
      : typeof a.userId === 'string' && a.userId ? `u:${a.userId}` : null;
    const acctId = typeof rateLimitsAccountId === 'string' ? rateLimitsAccountId
      : typeof a.accountId === 'string' ? a.accountId : '';
    const identity = who || acctId ? createHash('sha256').update(`${who ?? ''}\n${acctId}`).digest('hex') : null;
    return {
      key,
      type: typeof a.type === 'string' ? a.type : null,
      planType: typeof a.planType === 'string' ? a.planType : null,
      identity,
    };
  }

  async poll(): Promise<void> {
    if (this.stopped || this.running) return;
    this.running = true;
    this.pollCount++;
    this.lastPollAt = this.deps.now();
    const recheck = this.forceLoginCheck;
    this.forceLoginCheck = false;
    let delay = POLL_MS;
    try {
      this.blockedReason = null;
      const exe = await this.deps.getExe();
      if (this.stopped) return;
      if (!exe) {
        this.blockedReason = 'codex.not_installed';
        this.closeSession();
        delay = NOT_CONNECTED_RECHECK_MS;
        return;
      }
      if (this.seat !== 'connected') {
        if (!(await this.seatHomeExists())) {
          this.seat = 'missing';
          delay = NOT_CONNECTED_RECHECK_MS;
          return;
        }
        if (this.stopped) return;
        const due = recheck || this.seat === 'unknown' || this.seat === 'missing'
          || this.deps.now() - this.lastLoginCheckAt >= NOT_CONNECTED_RECHECK_MS;
        if (due) {
          this.lastLoginCheckAt = this.deps.now();
          const signedIn = await this.loginStatus(exe);
          if (this.stopped) return;
          if (signedIn === null) { // that says nothing about the sign-in: the status stays, and Codex is asked again in a minute
            this.late++;
            this.forceLoginCheck = true;
          } else {
            this.late = 0;
            this.seat = signedIn ? 'connected' : 'not_connected';
          }
        }
        if (this.seat !== 'connected') {
          delay = NOT_CONNECTED_RECHECK_MS;
          return;
        }
      }
      const s = await this.ensureSession(exe);
      const acctResult = await s.request('account/read', {}, RPC_TIMEOUT_MS);
      if (!(acctResult as { account?: unknown } | null)?.account) {
        this.reset('not_connected');
        this.closeSession();
        delay = NOT_CONNECTED_RECHECK_MS;
        return;
      }
      const rl = await s.request('account/rateLimits/read', null, RPC_TIMEOUT_MS);
      this.account = this.summarizeAccount(acctResult, (rl as { accountId?: unknown } | null)?.accountId);
      this.rateLimits = rl;
      this.lastReadAt = this.deps.now();
      this.consecutiveFailures = 0;
      this.lastError = null;
    } catch (e) {
      this.consecutiveFailures++;
      this.lastError = e instanceof Error ? e.message : String(e);
      if (e instanceof RpcError && /authentication required/i.test(e.said)) this.reset('not_connected');
      this.deps.log('warn', 'codex app-server poll failed', { error: this.lastError, failures: this.consecutiveFailures });
      this.closeSession();
      delay = Math.min(POLL_MS * 2 ** (this.consecutiveFailures - 1), MAX_ERROR_BACKOFF_MS);
    } finally {
      if (this.deps.mode === 'per_poll') this.closeSession();
      this.running = false;
      if (!this.stopped) this.schedule(this.lastPollAt + Math.max(delay, POLL_MS));
      this.deps.onUpdate();
      // A sign-in can end just after this poll has asked Codex whether there is one, and an answer can take too long: ask again soon, not in 5 minutes.
      if (this.forceLoginCheck && this.seat !== 'connected') void this.refresh(true);
      if (!this.running) for (const w of this.idleWaiters.splice(0)) w();
    }
  }
}
