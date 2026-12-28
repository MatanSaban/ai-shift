// Codex provider.
//
// - Binary: codex.exe bundled with the installed OpenAI.Codex package, resolved at run time (binary.ts).
// - Live usage: AI-Shift's own seat home <dataDir>\seats\codex, signed in once by the user with the
//   official `codex login`; read through `codex app-server` (appServer.ts).
// - Fallback: last rate limits in the newest rollout of the DEFAULT home, read-only (rollout.ts).
//   No codex process is ever started against the default home.
// - Hand-off target for `codex_brief`: the Codex app on a new pre-filled thread (deep link when the
//   installed app supports it, deeplink.ts), otherwise the app plus the prompt for the copy button.
//   The link also carries `mode` (work / codex, linkMode.ts) when the app supports it, so the
//   send starts a local Codex thread even if the app's home was last on "Chat".
// - Extra ChatGPT accounts ("added seats", seats.ts). Each is its own home
//   <dataDir>\seats\codex-s<N>, polled like the main seat (own monitor, staggered), signed in with the
//   official `codex login`. Hand-over into one = the bundled codex CLI, interactive, in a visible
//   terminal with the prompt as its initial prompt.
// - Disconnect and removal delete the seat home, and the sign-in with it: it is a file in there (FILE_STORE).
//   The vendor's own sign-out is not run. What else it ends at OpenAI is not known here, and it reports success
//   also when OpenAI refused, so nothing true could be said about it.

import { existsSync } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  AccountState, HandoffRequest, HandoffResult, LaunchHandle, ProgramFound, Provider, ProviderContext, Surface, UsageSnapshot, UsageWindow,
} from '../../shared/contract.ts';
import { DEV } from '../../shared/build.ts';
import { AppServerMonitor, FILE_STORE, POLL_MS, WINDOW_ARGS } from './appServer.ts';
import type { AppServerMode } from './appServer.ts';
import { CodexBinaryResolver } from './binary.ts';
import type { CodexInstall, ResolverFs } from './binary.ts';
import { buildNewThreadUrl, detectDeepLinkSupport } from './deeplink.ts';
import { readHomeComposerMode, readLinkMode } from './linkMode.ts';
import {
  blockedUntilFromWindows, bucketsFromReadResult, healthFromWindows, mapBuckets, planFromBuckets,
} from './mapping.ts';
import type { NormBucket } from './mapping.ts';
import { RolloutReader } from './rollout.ts';
import { CACHE_FOLDER, CodexCatalog, dropExtract, sweepCache, taskUrl, writeExtract } from './catalog.ts';
import type { CodexTaskRecord } from './catalog.ts';
import { GlobalStateReader } from './globalState.ts';
import { readCodexTranscript } from './transcript.ts';
import {
  deleteSeatDir, loadSeatRecords, nextSeatNumber, saveSeatRecords, seatAccountId, seatHomeOf, seatNumberOf,
} from './seats.ts';
import type { SeatRecord } from './seats.ts';
import { cleanChildEnv } from '../childEnv.ts';
import { errKey, errText, folderExists, lateNote, QUIT_GRACE_MS } from '../util.ts';
import { requireSeatFolder } from '../dataFolder.ts';
import { deleteSeatFolder } from '../seatFolders.ts';
import { conversationTitle, signInTitle } from '../texts.ts';
import { explorerExe } from '../systemTools.ts';
import { NOT_WANTED } from '../trust.ts';
import { cliPrompt, codexHandoffPrompt, isLimitMove } from '../handoff/prompt.ts';
import { realTimers } from './rpc.ts';
import type { Timers } from './rpc.ts';

/** One stable account id before and after the seat connects (settings.accounts / transfer.order never re-key). */
export const CODEX_ACCOUNT_ID = 'codex:main';
export const LOCAL_ACCOUNT_ID = CODEX_ACCOUNT_ID;
const TICK_MS = 60_000;
const TASK_TICK_MS = 15_000;
const STALE_AFTER_MS = 3 * POLL_MS;
/** First poll of the k-th added seat starts k * this after the main one (they then keep their spacing). */
export const SEAT_STAGGER_MS = 10_000;
/** How long removeAccount waits for a running poll of that seat to finish. */
const REMOVE_IDLE_WAIT_MS = 25_000;
/** How often left-over copies of the databases and of conversations are looked for (a read removes its own at once). */
export const CACHE_SWEEP_EVERY_MS = 10 * 60_000;
/** An event written this recently: the conversation still works, whatever its status says. */
const STILL_WRITING_MS = 90_000;
/** How long `stop` waits for a running read of the databases (the engine waits 5 s for `stop`, and up to 2 go to the polls). */
const STOP_WAIT_MS = 2_000;
/** While a draft is watched, the global state is checked (stat, then a read only if it changed) at most this often. */
export const DRAFT_WATCH_EVERY_MS = 10_000;

export interface CodexProviderOptions {
  timers?: Timers;
  resolverFs?: ResolverFs;
  /** Skip resolution and use this install (tests). */
  install?: CodexInstall | null;
  /** Default Codex home (read-only). Default: %USERPROFILE%\.codex */
  defaultCodexHome?: string;
  appServerMode?: AppServerMode;
  /** Override the static deep-link detection (tests). */
  deepLinkSupported?: boolean;
  /** Override the static detection of the link's `mode` parameter (tests). Default: same as deepLinkSupported. */
  deepLinkModeSupported?: boolean;
  /** How long the folder of a conversation may take to answer (tests). */
  folderAnswerMs?: number;
}

interface DeepLinkSupport { prompt: boolean; mode: boolean; }
const NO_DEEP_LINK: DeepLinkSupport = { prompt: false, mode: false };

/** Short prompt for the receiving Codex thread (the "continue" wording only after a limit stop). No em / en dashes (UI rule). */
export function buildHandoffPrompt(req: HandoffRequest, cwd: string | null): string {
  return codexHandoffPrompt(req.briefPath ?? '', cwd, isLimitMove(req.task), req.language ?? 'en', req.task.accountId.startsWith('codex:') ? 'codex' : 'claude');
}

/** One added seat (`codex:s<N>`). */
interface SeatRunner {
  n: number;
  id: string;
  home: string;
  createdAt: number;
  monitor: AppServerMonitor;
  /** official `codex login` terminal of this seat, while open */
  signIn: LaunchHandle | null;
  /** interactive codex terminals of this seat (hand-overs, openAccount) still running */
  sessions: Set<LaunchHandle>;
  removing: boolean;
  catalog: CodexCatalog;
}

/** Engine extensions of the Codex provider (not part of the shared contract). */
export interface CodexProviderExtras {
  /** scope kind of the prompt-history entry that holds this brief file name (= the draft was sent), or null */
  draftSentScope(briefName: string): string | null;
  /** deletes a working copy of `prepareTranscript` */
  releaseTranscript(file: string): void;
  /** a moment ago an event newer than `since` was written into the conversation */
  stillWriting(taskId: string, since: number | null): boolean;
}

export function createCodexProvider(ctx: ProviderContext, opts: CodexProviderOptions = {}): Provider & CodexProviderExtras {
  const env = ctx.env;
  const timers = opts.timers ?? realTimers;
  const seatHome = join(ctx.dataDir, 'seats', 'codex');
  const defaultHome = opts.defaultCodexHome ?? (env.USERPROFILE ? join(env.USERPROFILE, '.codex') : null);
  const mode: AppServerMode = opts.appServerMode
    ?? (DEV && env.SHIFT_CODEX_APPSERVER_MODE === 'persistent' ? 'persistent' : 'per_poll');

  const resolver = new CodexBinaryResolver(env, opts.resolverFs, ctx.trust);
  /** Why there is no Codex to start: it was not found, or found and refused (../trust.ts). */
  const noCodex = (): string => (resolver.refused ? `codex.refused_${resolver.refused}` : 'codex.not_installed');
  /** the first search for Codex is over, whatever it found */
  let searched = opts.install !== undefined;
  /** Codex was there in this run. An update of its app takes it away for a moment; the account does not come and go with it. */
  let seen = !!opts.install;
  const getInstall = async (): Promise<CodexInstall | null> => {
    if (opts.install !== undefined) return opts.install;
    try {
      const install = await resolver.get();
      if (install) seen = true;
      return install;
    } catch (e) {
      ctx.log('warn', 'codex binary resolution failed', { error: String(e) });
      return null;
    } finally {
      searched = true;
    }
  };
  const language = (): 'he' | 'en' => ctx.language?.() ?? 'en';
  const currentInstall = (): CodexInstall | null => (opts.install !== undefined ? opts.install : resolver.current());

  const rollout = defaultHome ? new RolloutReader(join(defaultHome, 'sessions'), () => ctx.now()) : null;
  const cacheDir = join(ctx.dataDir, ...CACHE_FOLDER);
  // one reader of the default home's global state, shared by the catalog and the draft watcher
  const globalState = defaultHome ? new GlobalStateReader(join(defaultHome, '.codex-global-state.json')) : null;
  const desktopCatalog = defaultHome ? new CodexCatalog(defaultHome, cacheDir, CODEX_ACCOUNT_ID, true, globalState) : null;
  const mainSeatCatalog = new CodexCatalog(seatHome, cacheDir, CODEX_ACCOUNT_ID, false);
  const taskDetails = new Map<string, { stamp: string; status: CodexTaskRecord['task']['status']; limit: CodexTaskRecord['task']['limit']; at: number }>();
  let taskRefresh: Promise<void> | null = null;
  /** a forced refresh asked for while another refresh runs (one more forced pass afterwards) */
  let taskRefreshAgain: Promise<void> | null = null;

  // ---- send detection of Codex desktop drafts -------------------------------------------------
  let draftCheckAt = 0;
  let draftCheckInFlight = false;

  /**
   * Has the hand-over prompt that names this brief file been SENT in the Codex app? Answers
   * from the last digest of the global state (scope kind of the prompt-history entry, or null). The
   * engine asks only while such a draft waits, and only those calls refresh the digest in the
   * background: a stat at most every DRAFT_WATCH_EVERY_MS, a read + parse only when the file changed.
   * Plain reads of the file only.
   */
  function draftSentScope(briefName: string): string | null {
    const t = ctx.now();
    const hit = globalState?.current()?.sentBriefs.get(briefName) ?? null;
    if (hit) return hit;
    if (globalState && !draftCheckInFlight && t - draftCheckAt >= DRAFT_WATCH_EVERY_MS) {
      draftCheckAt = t;
      draftCheckInFlight = true;
      void globalState.read().catch(() => null).finally(() => { draftCheckInFlight = false; });
    }
    return null;
  }

  function taskRecords(): CodexTaskRecord[] {
    return [...(desktopCatalog?.current() ?? []), ...mainSeatCatalog.current(), ...sortedRunners().flatMap(r => r.catalog.current())];
  }
  function tasksFor(accountId: string): CodexTaskRecord['task'][] {
    const seen = new Set<string>();
    return taskRecords().filter(r => r.task.accountId === accountId && !seen.has(r.task.id) && !!seen.add(r.task.id)).map(r => {
      const detail = r.rolloutPath ? taskDetails.get(r.rolloutPath) : null;
      if (!detail) return { ...r.task };
      const status = detail.status === 'running' && ctx.now() - detail.at > 5 * 60_000 ? 'idle' : detail.status;
      return { ...r.task, status, limit: detail.limit, lastActivityAt: Math.max(r.task.lastActivityAt, detail.at) };
    });
  }
  function refreshTasks(force = false): Promise<void> {
    if (taskRefresh) {
      // a forced refresh (start, the refresh button) is not swallowed by a routine one in flight
      if (!force) return taskRefresh;
      // not after stop() (no new database copy while quitting)
      return taskRefreshAgain ??= taskRefresh.then(() => { taskRefreshAgain = null; return started ? refreshTasks(true) : undefined; });
    }
    taskRefresh = (async () => {
      // asynchronous, read only on a stat change (at most once a minute) or forced (coalesced)
      if (desktopCatalog) await desktopCatalog.refresh(force, ctx.now());
      await mainSeatCatalog.refresh(force, ctx.now());
      for (const r of runners.values()) if (!r.removing) await r.catalog.refresh(force, ctx.now());
      recompute();
      // Only recently active local sessions need a status scan. Older conversations remain idle.
      for (const r of taskRecords().filter(r => r.rolloutPath && ctx.now() - r.task.lastActivityAt < 24 * 3600_000).slice(0, 30)) {
        if (!started) break;
        const file = r.rolloutPath!;
        try {
          const s = await stat(file), stamp = `${s.size}:${s.mtimeMs}`;
          if (taskDetails.get(file)?.stamp === stamp) continue;
          const parsed = await readCodexTranscript(file, ctx.now());
          taskDetails.set(file, { stamp, status: parsed.status, limit: parsed.limit, at: parsed.lastEventAt });
        } catch { /* Keep metadata available when a rollout is being rewritten. */ }
      }
      const paths = new Set(taskRecords().map(r => r.rolloutPath));
      for (const file of taskDetails.keys()) if (!paths.has(file)) taskDetails.delete(file);
      recompute();
    })().catch(() => ctx.log('warn', 'codex task catalog unavailable')).finally(() => { taskRefresh = null; });
    return taskRefresh;
  }

  let deepLink: Promise<DeepLinkSupport> | null = null;
  const deepLinkSupported = (install: CodexInstall): Promise<DeepLinkSupport> => {
    if (opts.deepLinkSupported !== undefined) {
      const prompt = opts.deepLinkSupported;
      return Promise.resolve({ prompt, mode: prompt && (opts.deepLinkModeSupported ?? prompt) });
    }
    if (!deepLink) {
      deepLink = detectDeepLinkSupport(install.asarPath, install.version, join(ctx.dataDir, 'cache', 'codex-app.json'), () => ctx.now())
        .then((i) => ({ prompt: i.newThreadPrompt, mode: i.newThreadPrompt && i.newThreadMode }))
        .catch((e) => {
          ctx.log('warn', 'codex deep-link detection failed', { error: String(e) });
          deepLink = null;
          return NO_DEEP_LINK;
        });
    }
    return deepLink;
  };

  let lastJson = '';
  let snapshot: AccountState[] | null = null;
  function recompute(): void {
    snapshot = buildAll();
    const json = JSON.stringify(snapshot) + found();
    if (json !== lastJson) {
      lastJson = json;
      ctx.onChange();
    }
  }

  /**
   * Asked before anything acts on a seat home: a codex process, a sign-in, its removal. It must be a plain
   * folder that really lies in the data folder, and not the user's own Codex home, whatever links lead there.
   */
  const checkHome = (home: string): void => requireSeatFolder(ctx.dataDir, home, defaultHome ? [defaultHome] : [], ctx.log);

  /**
   * Asked right before a window starts on a seat home: not while its sign-in is being deleted (that takes a while, a
   * poll gets its time to end, and whatever is written there meanwhile goes too), and not after its account was removed.
   */
  function checkStays(home: string): void {
    const stays = home === seatHome ? !disconnecting : [...runners.values()].some((r) => r.home === home && !r.removing);
    if (!stays) throw new Error('account.disconnect_in_use');
  }

  /**
   * The folder a conversation works in. null = gone, never known, or on a drive that does not answer, and then the
   * conversation is not opened and does not go on: another folder would be a wrong one, and those of AI-Shift hold a
   * sign-in or the briefs of other conversations, and are deleted one day. Asked before the look for the program:
   * between that and the start nothing may wait.
   */
  const folderOf = async (task: { cwd: string | null }): Promise<string | null> =>
    (await folderExists(task.cwd, opts.folderAnswerMs)) ? task.cwd : null;

  const monitor = new AppServerMonitor({
    launcher: ctx.launcher,
    seatHome,
    env,
    checkHome: () => checkHome(seatHome),
    getExe: async () => (await getInstall())?.exe ?? null,
    onLaunchFailure: () => resolver.invalidate(),
    now: () => ctx.now(),
    timers,
    log: ctx.log,
    onUpdate: () => {
      recompute();
      if (!hasFreshServerData()) void refreshRollout();
    },
    mode,
  });

  // ---- added seats ----------------------------------------------------------------------------

  const runners = new Map<number, SeatRunner>();
  /** numbers handed out by addAccount but not yet in `runners` (keeps allocation race-free) */
  const reserved = new Set<number>();

  function makeRunner(rec: SeatRecord): SeatRunner {
    const home = seatHomeOf(ctx.dataDir, rec.n);
    const r: SeatRunner = {
      n: rec.n,
      id: seatAccountId(rec.n),
      home,
      createdAt: rec.createdAt,
      signIn: null,
      sessions: new Set(),
      removing: false,
      catalog: new CodexCatalog(home, cacheDir, seatAccountId(rec.n), false),
      monitor: new AppServerMonitor({
        launcher: ctx.launcher,
        seatHome: home,
        env,
        checkHome: () => checkHome(home),
        getExe: async () => (await getInstall())?.exe ?? null,
        onLaunchFailure: () => resolver.invalidate(),
        now: () => ctx.now(),
        timers,
        log: (level, msg, data) => ctx.log(level, `[${seatAccountId(rec.n)}] ${msg}`, data),
        onUpdate: () => recompute(),
        mode,
      }),
    };
    return r;
  }

  for (const rec of loadSeatRecords(ctx.dataDir, (msg, data) => ctx.log('warn', msg, data))) runners.set(rec.n, makeRunner(rec));

  const sortedRunners = (): SeatRunner[] => [...runners.values()].sort((a, b) => a.n - b.n);
  const records = (): SeatRecord[] => sortedRunners().map((r) => ({ n: r.n, createdAt: r.createdAt }));
  const runnerOf = (accountId: string | undefined): SeatRunner | null => {
    if (!accountId) return null;
    const n = seatNumberOf(accountId);
    return n === null ? null : runners.get(n) ?? null;
  };

  // ---- snapshots ------------------------------------------------------------------------------

  function hasFreshServerData(): boolean {
    return monitor.rateLimits !== null && monitor.lastReadAt !== null && ctx.now() - monitor.lastReadAt <= STALE_AFTER_MS;
  }

  async function refreshRollout(force = false): Promise<void> {
    if (!rollout) return;
    try {
      await rollout.refresh(force);
    } catch (e) {
      ctx.log('warn', 'codex rollout read failed', { error: String(e) });
    }
    recompute();
  }

  function serverUsage(m: AppServerMonitor): { usage: UsageSnapshot; buckets: NormBucket[] } | null {
    if (m.rateLimits === null || m.lastReadAt === null) return null;
    const now = ctx.now();
    const buckets = bucketsFromReadResult(m.rateLimits);
    const stale = now - m.lastReadAt > STALE_AFTER_MS;
    return {
      buckets,
      usage: { windows: mapBuckets(buckets, now), source: 'app_server', dataAt: m.lastReadAt, stale, note: stale ? 'usage.last_known' : null },
    };
  }

  function buildUsage(connected: boolean): { usage: UsageSnapshot; buckets: NormBucket[] } {
    const now = ctx.now();
    const live = serverUsage(monitor);
    if (live) return live;
    const r = rollout?.current() ?? null;
    if (r && r.buckets.length > 0) {
      return {
        buckets: r.buckets,
        usage: { windows: mapBuckets(r.buckets, now), source: 'rollout', dataAt: r.dataAt, stale: true, note: 'usage.last_known' },
      };
    }
    return {
      buckets: [],
      usage: { windows: [], source: 'none', dataAt: null, stale: false, note: connected ? null : 'usage.needs_seat' },
    };
  }

  const isConnected = (m: AppServerMonitor): boolean => m.seat === 'connected' && m.account !== null;

  function buildMain(): AccountState {
    const install = currentInstall();
    const connected = isConnected(monitor);
    const { usage, buckets } = buildUsage(connected);
    const windows: UsageWindow[] = usage.windows;
    const health = windows.length > 0 ? healthFromWindows(windows) : 'unknown';
    const surfaces: Surface[] = [
      { kind: 'codex_app', ready: !!install && !!install.appUserModelId, detail: install ? null : noCodex() },
      { kind: 'codex_cli', ready: !!install && connected, detail: !install ? noCodex() : connected ? null : 'usage.needs_seat' },
    ];
    let seatDetail: string | null;
    if (!install) seatDetail = noCodex();
    else if (monitor.blockedReason) seatDetail = noCodex();
    else if (!connected) seatDetail = 'usage.needs_seat';
    else seatDetail = monitor.lastError ? 'codex.server_unreachable' : null;
    return {
      id: CODEX_ACCOUNT_ID,
      provider: 'codex',
      label: 'Codex',
      receiveMethod: null, // filled by the engine
      defaultLabel: 'Codex',
      origin: 'detected',
      pending: false,
      removable: false,
      plan: monitor.account?.planType ?? planFromBuckets(buckets),
      health,
      blockedUntil: health === 'exhausted' ? blockedUntilFromWindows(windows) : null,
      usage,
      surfaces,
      seat: { connected, detail: seatDetail, ...lateNote(monitor.late) },
      tasks: tasksFor(CODEX_ACCOUNT_ID),
      disconnectable: existsSync(seatHome),
    };
  }

  function buildAdded(r: SeatRunner, duplicate: boolean): AccountState {
    const install = currentInstall();
    const m = r.monitor;
    const connected = isConnected(m);
    const label = `Codex ${r.n}`;
    let usage: UsageSnapshot;
    let buckets: NormBucket[] = [];
    if (!connected) usage = { windows: [], source: 'none', dataAt: null, stale: false, note: 'account.pending_codex' };
    else if (duplicate) usage = { windows: [], source: 'none', dataAt: null, stale: false, note: 'account.duplicate' };
    else {
      const live = serverUsage(m);
      buckets = live?.buckets ?? [];
      usage = live?.usage ?? { windows: [], source: 'none', dataAt: null, stale: false, note: null };
    }
    const windows = usage.windows;
    const health = windows.length > 0 ? healthFromWindows(windows) : 'unknown';
    let seatDetail: string | null;
    if (!install) seatDetail = noCodex();
    else if (!connected) seatDetail = 'account.pending_codex';
    else if (duplicate) seatDetail = 'account.duplicate';
    else seatDetail = m.lastError ? 'codex.server_unreachable' : null;
    const cliDetail = !install ? noCodex() : !connected ? 'account.pending_codex' : duplicate ? 'account.duplicate' : null;
    return {
      id: r.id,
      provider: 'codex',
      label,
      receiveMethod: null, // filled by the engine
      defaultLabel: label,
      origin: 'added',
      pending: !connected,
      removable: true,
      plan: connected && !duplicate ? (m.account?.planType ?? planFromBuckets(buckets)) : null,
      health,
      blockedUntil: health === 'exhausted' ? blockedUntilFromWindows(windows) : null,
      usage,
      surfaces: [{ kind: 'codex_cli', ready: !!install && connected && !duplicate, detail: cliDetail }],
      seat: { connected, detail: seatDetail, ...lateNote(m.late) },
      tasks: connected && !duplicate ? tasksFor(r.id) : [],
    };
  }

  /** Main first, then added seats by number; a seat signed in to the same ChatGPT account as an
   *  earlier one is a duplicate (identities compared in memory only). */
  function duplicateSeats(): Set<number> {
    const seen = new Set<string>();
    const dup = new Set<number>();
    if (isConnected(monitor) && monitor.account?.identity) seen.add(monitor.account.identity);
    for (const r of sortedRunners()) {
      const idt = isConnected(r.monitor) ? r.monitor.account?.identity ?? null : null;
      if (!idt) continue;
      if (seen.has(idt)) dup.add(r.n);
      else seen.add(idt);
    }
    return dup;
  }

  function found(): ProgramFound {
    if (seen) return 'ok';
    if (!searched) return 'looking';
    return resolver.refused === 'unreadable' ? 'unreadable' : resolver.refused ? 'refused' : 'missing';
  }

  /**
   * Without Codex on this PC there is no Codex account to show. One that was refused is shown with the reason, and
   * so is a sign-in that is still there from before, so that it can be deleted.
   */
  const showMain = (): boolean => seen || resolver.refused !== null || existsSync(seatHome);

  function buildAll(): AccountState[] {
    const dup = duplicateSeats();
    return [...(showMain() ? [buildMain()] : []), ...sortedRunners().filter((r) => !r.removing).map((r) => buildAdded(r, dup.has(r.n)))];
  }

  // ---- lifecycle ------------------------------------------------------------------------------

  let tickTimer: unknown = null;
  let taskTimer: unknown = null;
  let started = false;
  /** the sign-in of the main account is being deleted: nothing is started on it */
  let disconnecting = false;
  const taskTick = (): void => {
    taskTimer = timers.setTimeout(async () => {
      taskTimer = null;
      if (!started) return;
      await refreshTasks();
      if (Math.abs(ctx.now() - sweptAt) >= CACHE_SWEEP_EVERY_MS) sweep();
      if (started) taskTick();
    }, TASK_TICK_MS);
  };
  const tick = (): void => {
    tickTimer = timers.setTimeout(async () => {
      tickTimer = null;
      if (!started) return;
      if (!hasFreshServerData()) await refreshRollout();
      else recompute();
      if (started) tick();
    }, TICK_MS);
  };

  let sweptAt = 0;
  /** Copies of the Codex databases and of conversations that were left behind go (catalog.ts). `all` = at exit. */
  function sweep(all = false): void {
    sweptAt = ctx.now();
    try {
      const swept = sweepCache(ctx.dataDir, all);
      if (swept.copies || swept.transcripts) ctx.log('info', 'codex cache swept', swept);
    } catch (e) {
      ctx.log('warn', 'codex cache not swept', errText(e));
    }
  }

  async function openApp(install: CodexInstall, stillOk?: () => boolean): Promise<void> {
    if (!install.appUserModelId) throw new Error(noCodex());
    await ctx.launcher.launch({ kind: 'detached', file: explorerExe(env), args: [`shell:AppsFolder\\${install.appUserModelId}`], title: 'Codex' }, stillOk);
  }

  /** false = not opened, because Windows would give the link to another program than the Codex app (src/main/launcher.ts). */
  async function openLink(url: string): Promise<boolean> {
    try {
      await ctx.launcher.openExternal(url);
      return true;
    } catch (e) {
      if (errText(e) === 'link.other_app') return false;
      throw e;
    }
  }

  /** Visible terminal running the official `codex login` with CODEX_HOME = `home`. */
  async function startSignIn(install: CodexInstall, home: string, title: string, m: AppServerMonitor): Promise<LaunchHandle> {
    checkStays(home);
    checkHome(home);
    await mkdir(home, { recursive: true });
    checkStays(home);
    checkHome(home); // now that it is there
    const h = await ctx.launcher.launch({
      kind: 'terminal',
      file: install.exe,
      args: ['login', ...FILE_STORE],
      cwd: home,
      env: cleanChildEnv(env, { CODEX_HOME: home }),
      title,
    });
    h.onExit(() => {
      void m.refresh(true).then(recompute);
    });
    void m.refresh(true).then(recompute);
    return h;
  }

  async function connectAdded(r: SeatRunner): Promise<void> {
    const install = await getInstall();
    if (!install) throw new Error(noCodex());
    const h = await startSignIn(install, r.home, signInTitle(language(), `Codex ${r.n}`), r.monitor);
    r.signIn = h;
    h.onExit(() => {
      if (r.signIn === h) r.signIn = null;
    });
  }

  /** Interactive codex CLI of an added seat in a visible terminal (default flags, WINDOW_ARGS behind them). */
  async function startSeatSession(r: SeatRunner, install: CodexInstall, cwd: string, args: string[], title: string, stillOk?: () => boolean): Promise<LaunchHandle> {
    checkStays(r.home);
    checkHome(r.home);
    const h = await ctx.launcher.launch({
      kind: 'terminal',
      file: install.exe,
      args: [...args, ...WINDOW_ARGS],
      cwd,
      env: cleanChildEnv(env, { CODEX_HOME: r.home }),
      title,
    }, stillOk);
    r.sessions.add(h);
    h.onExit(() => {
      r.sessions.delete(h);
    });
    return h;
  }

  async function addedHandoff(r: SeatRunner, req: HandoffRequest): Promise<HandoffResult> {
    if (req.method !== 'codex_brief') return { state: 'failed', detail: 'handoff.method_unsupported' };
    if (!req.briefPath) return { state: 'failed', detail: 'handoff.no_brief' };
    if (r.removing) return { state: 'failed', detail: 'account.pending_codex' };
    try {
      const cwd = await folderOf(req.task);
      const install = await getInstall();
      if (req.stillOk?.() === false) return { state: 'failed', detail: null };
      if (!install) return { state: 'failed', detail: noCodex() };
      if (!isConnected(r.monitor)) return { state: 'failed', detail: 'account.pending_codex' };
      if (duplicateSeats().has(r.n)) return { state: 'failed', detail: 'account.duplicate' };
      if (!cwd) return { state: 'failed', detail: 'transfer.no_cwd' };
      const prompt = buildHandoffPrompt(req, cwd);
      const h = await startSeatSession(r, install, cwd, [cliPrompt(prompt)], conversationTitle(language(), `Codex ${r.n}`), req.stillOk);
      h.onExit((code) => {
        if (code !== 0) ctx.log('info', 'codex_cli hand-off exited', { transferId: req.transferId, code });
        ctx.onHandoffUpdate?.(req.transferId, code === 0 ? 'done' : 'failed', code === 0 ? null : 'transfer.exit_failed');
        ctx.onChange();
      });
      return { state: 'running', detail: null, prompt };
    } catch (e) {
      if (errText(e) === NOT_WANTED) return { state: 'failed', detail: null };
      ctx.log('warn', 'codex hand-off failed', { account: r.id, error: errText(e) });
      return { state: 'failed', detail: errKey(e, 'handoff.failed') };
    }
  }

  /** Waits for a running poll of `m` to end, but not longer than `ms`. */
  function waitIdle(m: AppServerMonitor, ms: number): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const t = timers.setTimeout(() => {
        if (!done) {
          done = true;
          resolve();
        }
      }, ms);
      void m.idle().then(() => {
        if (done) return;
        done = true;
        timers.clearTimeout(t);
        resolve();
      });
    });
  }

  return {
    id: 'codex',

    async start(): Promise<void> {
      if (started) return;
      started = true;
      try {
        const install = await getInstall();
        if (install) void deepLinkSupported(install);
      } catch (e) {
        ctx.log('warn', 'codex provider start: setup failed', { error: String(e) });
      }
      sweep(); // what a crash left behind
      monitor.start();
      sortedRunners().forEach((r, i) => r.monitor.start((i + 1) * SEAT_STAGGER_MS));
      await refreshTasks(true);
      void refreshRollout(true);
      tick();
      taskTick();
      recompute();
    },

    async stop(atOnce = false): Promise<void> {
      started = false;
      if (tickTimer !== null) timers.clearTimeout(tickTimer);
      tickTimer = null;
      if (taskTimer !== null) timers.clearTimeout(taskTimer);
      taskTimer = null;
      const monitors = [monitor, ...[...runners.values()].map((r) => r.monitor)];
      if (!atOnce) { // a poll may be renewing the sign-in of its seat: it gets a moment to end by itself
        for (const m of monitors) m.finish();
        await Promise.all(monitors.map((m) => waitIdle(m, QUIT_GRACE_MS)));
      }
      for (const m of monitors) m.stop();
      // also a forced pass that was waiting for it
      const read = (async () => { await taskRefresh; await taskRefreshAgain; await taskRefresh; })();
      let timer: unknown = null;
      await Promise.race([read, new Promise<void>((r) => { timer = timers.setTimeout(r, STOP_WAIT_MS); })]);
      timers.clearTimeout(timer);
      sweep(true);
    },

    accounts(): AccountState[] {
      if (!snapshot) {
        snapshot = buildAll();
        lastJson = JSON.stringify(snapshot);
      }
      return [...snapshot];
    },

    async refresh(accountId?: string): Promise<void> {
      await refreshTasks(true);
      const r = runnerOf(accountId);
      if (accountId && accountId !== CODEX_ACCOUNT_ID && !r) return;
      if (!accountId || accountId === CODEX_ACCOUNT_ID) {
        await monitor.refresh(monitor.seat !== 'connected');
        if (!hasFreshServerData()) await refreshRollout();
      }
      // one after the other (never all seats in the same second); one seat's failure stays its own
      const targets = r ? [r] : accountId ? [] : sortedRunners();
      for (const x of targets) {
        if (x.removing) continue;
        try {
          await x.monitor.refresh(x.monitor.seat !== 'connected');
        } catch (e) {
          ctx.log('warn', 'codex seat refresh failed', { account: x.id, error: String(e) });
        }
      }
      recompute();
    },

    transcriptPath(taskId: string): string | null {
      return taskRecords().find(r => r.task.id === taskId)?.rolloutPath ?? null;
    },

    // engine extension (not part of the shared contract), see draftSentScope above
    draftSentScope,

    async prepareTranscript(taskId: string): Promise<string | null> {
      const record = taskRecords().find(r => r.task.id === taskId);
      if (!record?.rolloutPath) throw new Error(record?.task.note ?? 'codex.transcript_unavailable');
      const parsed = await readCodexTranscript(record.rolloutPath, ctx.now());
      if (!parsed.first) throw new Error('codex.transcript_unavailable');
      const rows = parsed.recent.includes(parsed.first) ? parsed.recent : [parsed.first, ...parsed.recent];
      return writeExtract(cacheDir, taskId, rows);
    },

    // engine extension: the brief is written
    releaseTranscript: dropExtract,

    stillWriting(taskId: string, since: number | null): boolean {
      if (since === null) return false; // Codex writes down when a turn ends, so what is new after one is no work
      const file = taskRecords().find(r => r.task.id === taskId)?.rolloutPath;
      const at = file ? taskDetails.get(file)?.at ?? 0 : 0;
      return at > since && ctx.now() - at <= STILL_WRITING_MS;
    },

    async receiveHandoff(toAccountId: string, req: HandoffRequest): Promise<HandoffResult> {
      const r = runnerOf(toAccountId);
      if (r) return addedHandoff(r, req);
      if (seatNumberOf(toAccountId) !== null) return { state: 'failed', detail: 'account.pending_codex' }; // removed meanwhile
      if (req.method !== 'codex_brief') return { state: 'failed', detail: 'handoff.method_unsupported' };
      if (!req.briefPath) return { state: 'failed', detail: 'handoff.no_brief' };
      try {
        const cwd = await folderOf(req.task);
        const install = await getInstall();
        if (!install || !install.appUserModelId) return { state: 'failed', detail: noCodex() };
        const prompt = buildHandoffPrompt(req, cwd);
        const link = await deepLinkSupported(install);
        if (link.prompt) {
          // Carry the mode so the send becomes a local Codex thread, not a ChatGPT chat.
          const choice = await readLinkMode(defaultHome);
          const homeModeBefore = await readHomeComposerMode(defaultHome);
          const mode = link.mode ? choice.mode : null;
          ctx.log('info', 'codex hand-off link', {
            mode, modeSupported: link.mode, detail: choice.detail, homeModeBefore, path: cwd !== null, promptChars: prompt.length,
          });
          if (req.stillOk?.() === false) return { state: 'failed', detail: null };
          if (await openLink(buildNewThreadUrl(prompt, cwd, mode))) return { state: 'awaiting_user', detail: 'handoff.codex_prefilled', prompt };
        }
        await openApp(install, req.stillOk);
        return { state: 'awaiting_user', detail: 'transfer.awaiting_codex', prompt };
      } catch (e) {
        if (errText(e) === NOT_WANTED) return { state: 'failed', detail: null };
        ctx.log('warn', 'codex hand-off failed', { error: e instanceof Error ? e.message : String(e) });
        return { state: 'failed', detail: 'handoff.failed' };
      }
    },

    async connectSeat(accountId: string): Promise<void> {
      const r = runnerOf(accountId);
      if (r) {
        await connectAdded(r);
        return;
      }
      if (seatNumberOf(accountId ?? '') !== null) throw new Error('transfer.unknown_account'); // removed meanwhile
      const install = await getInstall();
      if (!install) throw new Error(noCodex());
      await startSignIn(install, seatHome, signInTitle(language(), 'Codex'), monitor);
    },

    async openAccount(accountId: string): Promise<void> {
      const r = runnerOf(accountId);
      if (r) {
        // No desktop app instance exists for an added seat: "open" = that seat's own Codex CLI,
        // interactive, in a visible terminal in the user's profile folder. Nothing is typed into it.
        const cwd = await folderOf({ cwd: env.USERPROFILE ?? null }) ?? r.home;
        const install = await getInstall();
        if (!install) throw new Error(noCodex());
        if (!isConnected(r.monitor)) throw new Error('account.pending_codex');
        await startSeatSession(r, install, cwd, [], conversationTitle(language(), `Codex ${r.n}`));
        return;
      }
      const install = await getInstall();
      if (!install) throw new Error(noCodex());
      await openApp(install);
    },

    async openTask(taskId: string): Promise<void> {
      await refreshTasks();
      const record = taskRecords().find(r => r.task.id === taskId);
      if (!record) throw new Error('transfer.task_missing');
      const r = runnerOf(record.task.accountId);
      if (r) {
        const cwd = await folderOf(record.task);
        const install = await getInstall();
        if (!install) throw new Error(noCodex());
        if (!isConnected(r.monitor)) throw new Error('account.pending_codex');
        if (!cwd) throw new Error('transfer.no_cwd');
        await startSeatSession(r, install, cwd, ['resume', taskId], conversationTitle(language(), `Codex ${r.n}`));
      } else {
        if (!desktopCatalog?.find(taskId) && mainSeatCatalog.find(taskId)) {
          const cwd = await folderOf(record.task);
          const install = await getInstall();
          if (!install || !isConnected(monitor)) throw new Error('usage.needs_seat');
          if (!cwd) throw new Error('transfer.no_cwd');
          checkStays(seatHome);
          checkHome(seatHome);
          await ctx.launcher.launch({ kind: 'terminal', file: install.exe, args: ['resume', taskId, ...WINDOW_ARGS],
            cwd,
            env: cleanChildEnv(env, { CODEX_HOME: seatHome }), title: conversationTitle(language(), 'Codex') });
          return;
        }
        if (await openLink(taskUrl(record))) return;
        const install = await getInstall();
        if (!install) throw new Error(noCodex());
        await openApp(install);
      }
    },

    async addAccount(): Promise<string> {
      const install = await getInstall();
      if (!install) throw new Error(noCodex());
      // allocation is synchronous: two quick adds never get the same number
      const n = nextSeatNumber(ctx.dataDir, [...runners.keys(), ...reserved]);
      reserved.add(n);
      const rec: SeatRecord = { n, createdAt: ctx.now() };
      const r = makeRunner(rec);
      try {
        checkHome(r.home);
        await mkdir(r.home, { recursive: true });
        runners.set(n, r);
        reserved.delete(n);
        await saveSeatRecords(ctx.dataDir, records());
      } catch (e) {
        reserved.delete(n);
        runners.delete(n);
        ctx.log('warn', 'codex add account failed', { error: String(e) });
        throw new Error('account.add_failed');
      }
      if (started) r.monitor.start();
      recompute();
      try {
        await connectAdded(r);
      } catch (e) {
        // the record stays (pending); seat.connect retries the sign-in
        ctx.log('warn', 'codex sign-in terminal failed to start', { account: r.id, error: String(e) });
        throw new Error(errKey(e, 'account.add_failed'));
      }
      return r.id;
    },

    async removeAccount(accountId: string): Promise<void> {
      const r = runnerOf(accountId);
      if (!r || r.removing) throw new Error('account.not_removable');
      // a hand-over / CLI window of this seat is still open, maybe from before AI-Shift was last started
      if (r.sessions.size > 0 || ctx.launcher.terminalOpenOn?.(r.home, r.signIn?.pid)) throw new Error('account.remove_open');
      checkHome(r.home); // before anything is ended or deleted
      r.removing = true;
      recompute();
      r.monitor.stop();
      await waitIdle(r.monitor, REMOVE_IDLE_WAIT_MS);
      const signIn = r.signIn;
      r.signIn = null;
      if (signIn) {
        try {
          signIn.kill(); // our own sign-in window for this seat
        } catch {
          // gone
        }
      }
      r.monitor.forget();
      try {
        await deleteSeatDir(ctx.dataDir, r.n);
      } catch (e) {
        // The account stays in the list and can be removed again. Whatever could be deleted is gone, most often the
        // sign-in too: the next poll asks Codex whether there still is one.
        ctx.log('warn', 'codex seat folder not deleted; account kept', { account: r.id, error: String(e) });
        r.removing = false;
        if (started) r.monitor.start();
        recompute();
        throw new Error('account.remove_in_use');
      }
      runners.delete(r.n);
      try {
        await saveSeatRecords(ctx.dataDir, records());
      } catch (e) {
        ctx.log('warn', 'codex seat records not saved after remove', { error: String(e) });
      }
      recompute();
    },

    /** The sign-in of the main account (an added one goes as a whole: removeAccount). The user's own ~/.codex is another one. */
    async disconnectAccount(accountId: string): Promise<string | null> {
      if (accountId !== CODEX_ACCOUNT_ID || !existsSync(seatHome)) throw new Error('account.nothing_to_disconnect');
      if (disconnecting) throw new Error('account.disconnect_in_use');
      if (ctx.launcher.terminalOpenOn?.(seatHome)) throw new Error('account.remove_open'); // a sign-in or a conversation is open there
      checkHome(seatHome);
      disconnecting = true;
      try {
        monitor.stop();
        await waitIdle(monitor, REMOVE_IDLE_WAIT_MS);
        monitor.forget();
        await deleteSeatFolder(ctx.dataDir, 'codex');
        ctx.log('info', 'codex sign-in deleted', { account: CODEX_ACCOUNT_ID });
        return null;
      } catch (e) {
        ctx.log('warn', 'codex sign-in not deleted', { error: String(e) });
        throw new Error('account.disconnect_in_use');
      } finally {
        disconnecting = false;
        if (started) monitor.start();
        await refreshTasks(true);
        recompute();
      }
    },

    found,
  };
}
