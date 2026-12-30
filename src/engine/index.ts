// AI-Shift engine: composes the providers, keeps settings / transfers / activity under
// dataDir (atomic writes), derives health, runs the rules and the transfer queue, and serves AppState.
import fs from 'node:fs';
import path from 'node:path';
import type {
  AccountState,
  ActionReply,
  ActivityEntry,
  AppState,
  Engine,
  TransferInfo,
  HandoffRequest,
  HandoffResult,
  Launcher,
  ProgramFound,
  Provider,
  ProviderContext,
  ProviderId,
  Settings,
  TaskState,
  TransferMethod,
  UiAction,
} from '../shared/contract.ts';
import { readJson, writeJsonAtomic, writeTextAtomic, ensureDir, newId, errText, isTextKey } from './util.ts';
import { COMPANY } from '../shared/company.ts';
import { mergeSettings, accountEnabled, accountHidden, accountIsTarget, cleanLabel } from './settings.ts';
import { loadSettingsFile, setAside, BAD_SUFFIX } from './settingsFile.ts';
import { deriveHealth } from './health.ts';
import {
  evaluate,
  selectTarget,
  readyMethod,
  cancelTransfer,
  confirmTransfer,
  applyHandoffResult,
  finishTransfer,
  transferForTask,
  movedStatus,
  pruneRecords,
  isActive,
  limitKey,
  taskKey,
  rememberHandover,
  isRepeatLimit,
  awaitingSettle,
  isDraftRecord,
  isQueued,
  wasQueued,
  queueBefore,
  DRAFT_REMIND_FIRST_MS,
  DRAFT_REMIND_EVERY_MS,
  DRAFT_KEEP_MS,
  CLAUDE_DRAFT_GATE_MS,
  DRAFT_SKIP_WATCH_MS,
  latestByCreation,
  SUCCESS_STATES,
  REPEAT_FALLBACK_MS,
  canBeSource,
  canBeTarget,
  couldBeTarget,
  asChosen,
  askedTransfer,
  isStopNotice,
  type TransferRecord,
  type RulesMemory,
  type RuleNotice,
} from './rules.ts';
import { buildBrief } from './handoff/brief.ts';
import { BRIEF_FOLDER, BRIEF_SWEEP_EVERY_MS, deleteBriefs, sweepBriefs } from './handoff/store.ts';
import type { ContinueSide } from './claude/autoContinue/index.ts';
import { canBeStarted, continueAction, createContinueFlow } from './continueFlow.ts';
import { workOf } from './work.ts';
import { CHANNEL } from '../shared/brand.ts';
import { briefContinuePrompt, briefCopyPrompt, briefNeutralPrompt, briefFileName, isLimitMove } from './handoff/prompt.ts';
import { createClaudeProvider, type ClaudeProviderOptions } from './claude/index.ts';
import { checkedLauncher, createTrust, type OpenSigned } from './trust.ts';

export type LogFn = (level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: unknown) => void;

export interface ProviderSpec {
  id: ProviderId;
  create: (ctx: ProviderContext) => Provider | Promise<Provider>;
}

export interface EngineOptions {
  dataDir: string;
  env: Record<string, string | undefined>;
  now?: () => number;
  log?: LogFn;
  launcher: Launcher;
  /** Default: the real Claude provider + the Codex provider (guarded dynamic import). */
  providers?: ProviderSpec[];
  /** Options for the default Claude provider. */
  claude?: ClaudeProviderOptions;
  /** Opens a program file and reads its publisher (Electron main: src/main/signature.ts). Without it only the installed app packages are started. */
  openSigned?: OpenSigned;
  tickMs?: number;          // rules / countdown tick, default 1000
  /**
   * Is the user at the PC? Electron main supplies it from powerMonitor. No seam, null or a
   * throw = present (never away), so nothing without the seam ever retries an automatic continue.
   */
  presence?: () => Presence | null;
  /** The display language of Windows (Electron main: src/main/displayLanguage.ts); it counts until a language was saved. */
  language?: Settings['language'];
  /** Test seam for the tries of the automatic continue (default: real timers). */
  retryTiming?: { sleep?: (ms: number) => Promise<void> };
  startTimeoutMs?: number;  // per provider start, default 15000
}

/** Optional provider extensions (Claude provider), not part of the shared contract. */
interface HandoffStatusExt {
  /** exit code of a finished CLI hand-off, for the activity params */
  handoffExitCode?: (transferId: string) => number | null;
  /** the names the user gave its accounts (id -> final label), for the titles of windows it opens */
  setAccountLabels?: (labels: Record<string, string>) => void;
  /** open the copy of a task that a given account lists (the same id can be under two accounts) */
  openTaskOf?: (accountId: string, taskId: string) => Promise<void>;
  /** the automatic continue (Claude only); null = this build does not offer it */
  autoContinue?: ContinueSide | null;
  /** turn activity of a conversation over all its copies */
  turnActivity?: (cliSessionId: string) => { open: boolean; lastTurnAt: number | null };
  /** the hand-over prompt naming this brief file was sent in the app (scope kind), else null */
  draftSentScope?: (briefName: string) => string | null;
  /** the working copy that prepareTranscript made is not needed any more */
  releaseTranscript?: (file: string) => void;
  /** a moment ago something newer than `since` was written into the conversation: a turn that goes on although its limit was reached; null = no limit stopped it */
  stillWriting?: (taskId: string, since: number | null) => boolean;
}

/**
 * The user's presence (Electron powerMonitor + the win32 fullscreen check). fullscreen =
 * the foreground window is fullscreen on any display; undefined = unknown (counts as false).
 */
export interface Presence { idleSec: number; locked: boolean; fullscreen?: boolean }

/** Idle time that counts as away. */
export const RETRY_IDLE_SEC = 300;
/** A turn stamp this long after the hand-over means the conversation went on without AI-Shift. */
const CONTINUED_SLACK_MS = 5_000;

/**
 * away = locked, OR (idle for at least RETRY_IDLE_SEC AND no fullscreen app in front: idle time
 * does not move for a gamepad or a film). Anything else (no data, a throw) = present.
 */
export function userAway(presence: (() => Presence | null) | undefined): boolean {
  if (!presence) return false;
  try {
    const p = presence();
    if (!p || typeof p !== 'object') return false;
    if (p.locked === true) return true;
    return typeof p.idleSec === 'number' && Number.isFinite(p.idleSec) && p.idleSec >= RETRY_IDLE_SEC && p.fullscreen !== true;
  } catch {
    return false;
  }
}

/** i18n keys a failed account.add / account.remove may carry as its error; any other error becomes a general text. */
const ACCOUNT_ERROR_KEYS = new Set([
  'account.pending_claude',
  'account.pending_codex',
  'account.claude_app_missing',
  'surface.desktop_place',
  'surface.desktop_signature',
  'surface.desktop_unreadable',
  'codex.not_installed',
  'codex.refused_place',
  'codex.refused_signature',
  'codex.refused_unreadable',
  'program.refused',
  'account.duplicate',
  'account.not_removable',
  'account.remove_busy',
  'account.remove_open',
  'account.remove_in_use',
  'account.folder_refused',
  'account.add_failed',
  'account.disconnect_in_use',
  'account.nothing_to_disconnect',
]);
/** The general text of an account action whose own error says nothing to the user. */
const ACCOUNT_ERROR_GENERAL: Partial<Record<UiAction['type'], string>> = {
  'account.add': 'account.add_failed',
  'account.remove': 'account.not_removable',
  'account.disconnect': 'account.disconnect_failed',
};

interface Slot {
  id: ProviderId;
  provider: (Provider & HandoffStatusExt) | null;
  failed: string | null;
  last: AccountState[];
}

interface StoredNotice extends RuleNotice {}

interface EngineFile {
  version: 1;
  transfers: TransferRecord[];
  memory: RulesMemory;
  notices: StoredNotice[];
  /** the companies the user agreed to hand conversations to, and when */
  agreed?: Partial<Record<ProviderId, number>>;
}

const ACTIVITY_CAP = 200;
/** Changes that come together go to the page in one state; in a countdown the next one is asked for this long after it. */
const EMIT_MS = 50;
const COUNT_MS = 150;

/** A hand-over the provider answered `running` (a terminal window) counts as done after this. */
export const OPENED_DONE_MS = 10_000;

type Params = Record<string, string | number | null | undefined>;

/** Contract params: string | number values only (nulls dropped). */
function cleanParams(p: Params | undefined): Record<string, string | number> | undefined {
  if (!p) return undefined;
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(p)) if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) out[k] = v;
  return Object.keys(out).length ? out : undefined;
}

function shortTitle(title: string, n = 60): string {
  const t = title.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 3)}...` : t;
}

export function defaultProviders(claudeOpts?: ClaudeProviderOptions): ProviderSpec[] {
  return [
    { id: 'claude', create: (ctx) => createClaudeProvider(ctx, claudeOpts) },
    {
      id: 'codex',
      create: async (ctx) => {
        // guarded: the engine must start even when the Codex provider is missing or broken
        const mod = (await import('./codex/index.ts')) as { createCodexProvider?: (c: ProviderContext) => Provider | Promise<Provider> };
        if (typeof mod.createCodexProvider !== 'function') throw new Error('createCodexProvider missing');
        return mod.createCodexProvider(ctx);
      },
    },
  ];
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    t.unref?.();
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/** Stands for a provider that failed; the log has the reason. */
function placeholder(id: ProviderId): AccountState {
  return {
    id: `${id}:unavailable`,
    provider: id,
    label: id === 'claude' ? 'Claude' : 'Codex',
    defaultLabel: id === 'claude' ? 'Claude' : 'Codex',
    origin: 'detected',
    pending: false,
    removable: false,
    receiveMethod: null,
    plan: null,
    health: 'unknown',
    blockedUntil: null,
    usage: { windows: [], source: 'none', dataAt: null, stale: true, note: 'provider.failed' },
    surfaces: [],
    seat: { connected: false, detail: 'provider.failed' },
    tasks: [],
  };
}

export function createEngine(opts: EngineOptions): Engine {
  const dataDir = opts.dataDir;
  const now = opts.now ?? (() => Date.now());
  const log: LogFn = opts.log ?? (() => {});
  const tickMs = opts.tickMs ?? 1000;
  const settingsFile = path.join(dataDir, 'settings.json');
  const stateFile = path.join(dataDir, 'engine-state.json');
  const activityFile = path.join(dataDir, 'activity.json');

  const loaded = loadSettingsFile(settingsFile, opts.language ?? 'en');
  let settings: Settings = loaded.settings;
  /** a settings file that could not be read is still in its place: it is moved aside before anything is written there */
  let unreadable = loaded.broken;
  const stored = readJson<Partial<EngineFile>>(stateFile, {});
  let transfers: TransferRecord[] = Array.isArray(stored.transfers) ? stored.transfers.filter((t) => t && t.info && typeof t.info.id === 'string') : [];
  const memory: RulesMemory = {
    handled: stored.memory && typeof stored.memory.handled === 'object' ? { ...stored.memory.handled } : {},
    raised: stored.memory && typeof stored.memory.raised === 'object' ? { ...stored.memory.raised } : {},
    repeats: stored.memory && stored.memory.repeats && typeof stored.memory.repeats === 'object' ? { ...stored.memory.repeats } : {},
  };
  let notices: StoredNotice[] = Array.isArray(stored.notices) ? stored.notices.filter((n) => n && typeof n.id === 'string') : [];
  const agreed: Partial<Record<ProviderId, number>> = {};
  for (const id of ['claude', 'codex'] as const) if (typeof stored.agreed?.[id] === 'number') agreed[id] = stored.agreed[id];
  /** moves that came due while the app was closed: nobody could see or cancel them, so nothing is opened for them at the start */
  const lapsed: TransferRecord[] = [];
  const storedActivity = readJson<{ entries?: ActivityEntry[] }>(activityFile, {});
  let activity: ActivityEntry[] = Array.isArray(storedActivity.entries) ? storedActivity.entries.slice(0, ACTIVITY_CAP) : [];

  // transfers that were mid-flight when AI-Shift stopped: a countdown keeps counting (its startsAt is
  // absolute); a `running` CLI hand-off lost its process handle, so it is closed as done.
  for (const tr of transfers) {
    // a CLI hand-off's process handle does not survive a restart: its end is unknown
    // (one that the automatic continue has to end is ended by it: continueFlow.ts)
    if (tr.info.state === 'running' && !tr.auto) finishTransfer(tr, 'done', 'transfer.restarted', now());
    // files written before the 'pending' state existed: an ask transfer was countdown + startsAt null
    if (tr.info.state === 'countdown' && tr.info.startsAt === null) tr.info.state = 'pending';
    if (tr.info.state === 'countdown' && !isQueued(tr) && (tr.info.startsAt ?? 0) <= now()) lapsed.push(tr);
  }

  const trust = createTrust({ env: opts.env, openSigned: opts.openSigned, log });
  const slots: Slot[] = [];
  const listeners = new Set<(s: AppState) => void>();
  const executing = new Set<string>();
  let cached: AppState | null = null;
  let tickTimer: NodeJS.Timeout | null = null;
  let emitTimer: NodeJS.Timeout | null = null;
  let countTimer: NodeJS.Timeout | null = null;
  let saveTimer: NodeJS.Timeout | null = null;
  let started = false;
  /** the rules wait until EVERY provider finished start(): before that a provider that is still
   * resolving its surfaces (Claude: the desktop exe) looks unable to receive, and a limit move would go to
   * the other provider. */
  let providersReady = false;
  let evaluating = false;
  const retrySleep = opts.retryTiming?.sleep ?? ((ms: number) => new Promise<void>((r) => { const x = setTimeout(r, ms); x.unref?.(); }));

  // ---- persistence -------------------------------------------------------------------------

  function saveNow(): void {
    try {
      writeJsonAtomic(stateFile, { version: 1, transfers, memory, notices, agreed } satisfies EngineFile);
      writeJsonAtomic(activityFile, { entries: activity });
    } catch (err) {
      log('error', 'engine state save failed', errText(err));
    }
  }

  function scheduleSave(): void {
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 200);
    saveTimer.unref?.();
  }

  function saveSettings(): void {
    if (loaded.unread) { log('error', 'settings not saved: the file could not be read at the start, nobody knows what it holds'); return; }
    if (unreadable) unreadable = !setAside(settingsFile);
    if (unreadable) { log('error', 'settings not saved: the unreadable file is still there'); return; }
    try { writeJsonAtomic(settingsFile, settings); } catch (err) { log('error', 'settings save failed', errText(err)); }
  }

  // ---- state -------------------------------------------------------------------------------

  function markDirty(): void {
    cached = null;
    if (emitTimer) return;
    emitTimer = setTimeout(() => {
      emitTimer = null;
      const s = getState();
      for (const l of listeners) {
        try { l(s); } catch (err) { log('warn', 'listener threw', errText(err)); }
      }
      // The page has no clock of its own, it counts with the `now` of the last state it got. So while a countdown runs
      // the next state follows by itself, soon enough that every second is on the card, and in time. No file is written.
      if (countTimer || !transfers.some((tr) => tr.info.state === 'countdown' && tr.info.startsAt !== null && tr.info.startsAt > now())) return;
      countTimer = setTimeout(() => { countTimer = null; markDirty(); }, COUNT_MS);
      countTimer.unref?.();
    }, EMIT_MS);
    emitTimer.unref?.();
  }

  /** Activity text is always the i18n key `activity.<key>`; values go to params. */
  function addActivity(kind: string, accountId: string | null, taskId: string | null, key: string, params: Params = {}): void {
    const entry: ActivityEntry = { id: newId('act'), at: now(), kind, accountId, taskId, text: `activity.${key}` };
    const p = cleanParams(params);
    if (p) entry.params = p;
    activity.unshift(entry);
    if (activity.length > ACTIVITY_CAP) activity.length = ACTIVITY_CAP;
    scheduleSave();
    markDirty();
  }

  function addNotice(n: StoredNotice): void {
    if (notices.some((x) => x.id === n.id)) return;
    notices.push(n);
    memory.raised[n.id] = n.at;
    if (notices.length > 50) notices = notices.slice(-50);
    scheduleSave();
    markDirty();
  }

  function removeNotices(pred: (n: StoredNotice) => boolean): void {
    const before = notices.length;
    notices = notices.filter((n) => !pred(n));
    if (notices.length !== before) { scheduleSave(); markDirty(); }
  }

  function providerAccounts(slot: Slot): AccountState[] {
    if (!slot.provider) return slot.failed === null ? [] : [placeholder(slot.id)]; // null = it is still starting
    try {
      const list = slot.provider.accounts();
      if (Array.isArray(list)) slot.last = list;
    } catch (err) {
      log('warn', `provider ${slot.id} accounts() threw`, errText(err));
      return slot.last.length
        ? slot.last.map((a) => ({ ...a, health: 'unknown' as const, usage: { ...a.usage, stale: true } }))
        : [placeholder(slot.id)];
    }
    return slot.last;
  }

  /**
   * `replaces`: a pending placeholder became a real account. Move the placeholder's
   * settings entry (only when the new id has none) and its place in transfer.order to the new id.
   * Idempotent: once the placeholder id is gone from settings and order nothing changes.
   */
  function migrateReplaced(raws: AccountState[]): void {
    const present = new Set(raws.map((a) => a.id));
    let changed = false;
    for (const acc of raws) {
      const old = acc.replaces;
      if (!old || old === acc.id || present.has(old)) continue;
      if (settings.accounts[old]) {
        if (!settings.accounts[acc.id]) settings.accounts[acc.id] = settings.accounts[old];
        delete settings.accounts[old];
        changed = true;
      }
      const order = settings.transfer.order;
      const i = order.indexOf(old);
      if (i >= 0) {
        if (order.includes(acc.id)) order.splice(i, 1);
        else order[i] = acc.id;
        changed = true;
      }
    }
    if (changed) {
      log('info', 'settings moved from replaced placeholders', raws.filter((a) => a.replaces).map((a) => [a.replaces, a.id]));
      saveSettings();
    }
  }

  function assembleAccounts(t: number): AccountState[] {
    const out: AccountState[] = [];
    // conversations with a stored hand-over prompt (the row's copy button copies it)
    const prompted = new Set(transfers.filter((x) => storedPrompt(x)).map((x) => x.info.taskId));
    const lists = slots.map((slot) => ({ slot, list: providerAccounts(slot) }));
    migrateReplaced(lists.flatMap((x) => x.list));
    for (const { slot, list } of lists) {
      const names: Record<string, string> = {};
      for (const raw of list) {
        const acc: AccountState = { ...raw, tasks: raw.tasks.map((x) => ({ ...x })) };
        // tolerate a provider that does not fill these
        acc.defaultLabel = typeof raw.defaultLabel === 'string' && raw.defaultLabel ? raw.defaultLabel : raw.label;
        acc.origin = raw.origin === 'added' ? 'added' : 'detected';
        acc.pending = raw.pending === true;
        acc.removable = raw.removable === true;
        acc.label = settings.accounts[acc.id]?.label || acc.defaultLabel;
        names[acc.id] = acc.label;
        if (acc.pending) acc.tasks = []; // a pending account has no tasks
        if (acc.id.endsWith(':unavailable') || acc.pending) {
          acc.health = 'unknown';
          acc.blockedUntil = null;
        } else {
          const h = deriveHealth(acc.usage, t);
          acc.health = h.health;
          acc.blockedUntil = h.blockedUntil;
        }
        // what a move to this account would use right now; null = it cannot receive one
        // (also of an account the user did not allow moves to: that is a choice of theirs, not a fault of the account)
        acc.receiveMethod = acc.id.endsWith(':unavailable') || !couldBeTarget(settings, acc) ? null : readyMethod(acc, settings);
        for (const task of acc.tasks) {
          const tr = transferForTask(task, transfers, memory);
          task.transfer = tr ? infoOf(tr) : null;
          if (movedStatus(task, tr)) task.status = 'moved';
          // (a pending account lists no tasks, see above)
          task.promptCopy = prompted.has(task.id) ? 'stored' : task.transferable === false ? 'none' : 'build';
        }
        out.push(acc);
      }
      try { slot.provider?.setAccountLabels?.(names); } catch (err) { log('warn', `provider ${slot.id} setAccountLabels threw`, errText(err)); }
    }
    return out;
  }

  function getState(): AppState {
    if (cached) return cached;
    const t = now();
    cached = {
      now: t,
      accounts: assembleAccounts(t),
      transfers: transfers.slice().sort((a, b) => b.info.updatedAt - a.info.updatedAt).slice(0, 30).map((x) => infoOf(x)),
      activity: activity.slice(0, 100),
      settings: JSON.parse(JSON.stringify(settings)),
      ...(continueSide() ? { autoContinue: continueSide()!.view() } : {}),
      found: { claude: foundOf('claude'), codex: foundOf('codex') },
      notices: notices.map((n) => {
        const p = cleanParams(n.params);
        return p ? { id: n.id, kind: n.kind, text: n.text, taskId: n.taskId, at: n.at, params: p } : { id: n.id, kind: n.kind, text: n.text, taskId: n.taskId, at: n.at };
      }),
    };
    return cached;
  }

  /** What the first search of this provider found; a provider that does not tell counts as found. */
  function foundOf(id: ProviderId): ProgramFound {
    const slot = slots.find((x) => x.id === id);
    if (!slot || (!slot.provider && slot.failed === null)) return 'looking';
    try { return slot.provider?.found?.() ?? 'ok'; } catch { return 'ok'; }
  }

  /** A task is (account, task id); the same conversation id can be listed under two accounts. */
  function findTask(state: AppState, taskId: string, accountId: string): { task: TaskState; account: AccountState } | null {
    const a = state.accounts.find((x) => x.id === accountId);
    const tk = a?.tasks.find((x) => x.id === taskId);
    return a && tk ? { task: tk, account: a } : null;
  }

  function holdersOf(state: AppState, taskId: string): Array<{ task: TaskState; account: AccountState }> {
    const out: Array<{ task: TaskState; account: AccountState }> = [];
    for (const a of state.accounts) for (const tk of a.tasks) if (tk.id === taskId) out.push({ task: tk, account: a });
    return out;
  }

  /**
   * The source of a manual move. Given = that account's copy. Absent = the only account other
   * than the target that holds the task; if several do, the one where it is limit_stopped; else reject.
   */
  function resolveSource(state: AppState, taskId: string, toAccountId: string, fromAccountId?: string): { task: TaskState; account: AccountState } {
    if (fromAccountId) {
      const f = findTask(state, taskId, fromAccountId);
      if (!f) throw new Error('transfer.task_missing');
      return f;
    }
    const all = holdersOf(state, taskId);
    const others = all.filter((h) => h.account.id !== toAccountId);
    if (others.length === 1) return others[0];
    if (others.length === 0) throw new Error(all.length ? 'transfer.same_account' : 'transfer.task_missing');
    const stoppedHere = others.filter((h) => h.task.status === 'limit_stopped');
    if (stoppedHere.length === 1) return stoppedHere[0];
    throw new Error('transfer.source_ambiguous');
  }

  function slotFor(accountId: string, state: AppState): Slot | null {
    const acc = state.accounts.find((a) => a.id === accountId);
    if (!acc) return null;
    return slots.find((s) => s.id === acc.provider && s.provider) ?? null;
  }

  function labelOf(state: AppState, accountId: string): string {
    return state.accounts.find((a) => a.id === accountId)?.label ?? accountId;
  }

  // ---- rules -------------------------------------------------------------------------------

  function runRules(): void {
    if (!started || !providersReady || evaluating) return;
    evaluating = true;
    try {
      const t = now();
      const state = getState();

      // before the limit trigger, so this very pass already sees the result: a desktop hand-over (awaiting_user)
      // is done once a turn runs in the target's copy, after 30 min, or at once for a record without a hand-over
      // time (written by an older version; it would stay active for ever).
      // The automatic continue comes first: a conversation that it started must not count as taken over by the user
      flow.pass(state);

      for (const tr of transfers) {
        if (tr.info.state !== 'awaiting_user') continue;
        const why = awaitingSettle(tr, state.accounts, t, lastTurnOf(tr, state));
        if (why) settleAwaiting(tr, why, state, t);
      }
      // the draft queue (send detection, reminders, queued limit moves that went stale);
      // before the limit trigger and the due countdowns, so a released queue moves on in this pass
      runDrafts(state, t);
      // successful hand-overs without a hand-over time (an older version) get their repeat guard: that time =
      // createdAt, until = the source's blockedUntil now, else + 5 h; older than 5 h: nothing to remember
      for (const tr of transfers) {
        if (tr.handedAt !== undefined || !SUCCESS_STATES.includes(tr.info.state)) continue;
        tr.handedAt = tr.createdAt;
        if (t - tr.createdAt <= REPEAT_FALLBACK_MS) {
          const src = state.accounts.find((a) => a.id === tr.info.fromAccountId);
          rememberHandover(memory, tr.info.fromAccountId, tr.info.taskId, tr.createdAt, src?.blockedUntil ?? null);
        }
        scheduleSave();
      }

      // activity for newly seen limit stops (once per event, survives restarts)
      for (const acc of state.accounts) {
        if (!canBeSource(settings, acc)) continue; // hidden: silent
        for (const task of acc.tasks) {
          if (task.status !== 'limit_stopped' || !task.limit) continue;
          const id = `limitseen:${limitKey(task.id, task.limit.at)}`;
          if (memory.raised[id] !== undefined) continue;
          memory.raised[id] = t;
          scheduleSave();
          // a repeat (the conversation already left this account) is silent
          if (t - task.limit.at < 24 * 3600_000 && !isRepeatLimit(memory, acc.id, task)) {
            addActivity('limit', acc.id, task.id, 'limit', { task: shortTitle(task.title), account: acc.label });
          }
        }
      }
      // a notice of a stop disappears once its task is no longer stopped
      // (on the copy of the account the notice names, when it names one),
      // or once its stop was superseded by a fresh usage reading: the account is not blocked any more
      removeNotices((n) => isStopNotice(n.id) && !!n.taskId && !state.accounts.some((a) => (typeof n.params?.accountId !== 'string' || a.id === n.params.accountId) && a.tasks.some((tk) => tk.id === n.taskId && tk.status === 'limit_stopped' && tk.limit?.supersededAt === undefined)));

      tellSettings(state, t);
      followSettings(state, t);
      const res = evaluate({ now: t, settings, accounts: settled(state, t), transfers, memory, newId: () => newId('tr') });
      const held = new Set<string>();
      for (const rec of res.create) {
        transfers.push(rec);
        if (asksFirst(rec, state)) held.add(rec.info.id); // one question, not two in a row; and no countdown to a move that will ask
        removeNotices((n) => isStopNotice(n.id) && n.taskId === rec.info.taskId && (typeof n.params?.accountId !== 'string' || n.params.accountId === rec.info.fromAccountId));
        const to = labelOf(state, rec.info.toAccountId);
        addActivity('transfer', rec.info.fromAccountId, rec.info.taskId, rec.info.startsAt !== null ? 'transfer_countdown' : 'transfer_ask', {
          task: shortTitle(rec.taskTitle),
          to,
          n: settings.transfer.countdownSec,
        });
      }
      for (const k of res.handledKeys) memory.handled[k] = t;
      for (const n of res.raise) {
        if (held.has(String(n.params?.transferId))) continue;
        if (n.kind === 'threshold') {
          const p = n.params ?? {};
          addNotice(n);
          addActivity('threshold', typeof p.accountId === 'string' ? p.accountId : null, null, 'threshold', p);
        } else {
          // one notice per stop: what is true now replaces what was told before
          if (isStopNotice(n.id)) removeNotices((x) => isStopNotice(x.id) && x.taskId === n.taskId && x.params?.accountId === n.params?.accountId);
          addNotice(n);
          if (n.id.startsWith('notarget:')) {
            const found = n.taskId && typeof n.params?.accountId === 'string' ? findTask(state, n.taskId, n.params.accountId) : null;
            addActivity('limit', found?.account.id ?? null, n.taskId, 'no_target', { task: shortTitle(found?.task.title ?? '') });
          }
        }
      }
      if (res.create.length || res.handledKeys.length) { scheduleSave(); markDirty(); }
      for (const id of res.due) void executeTransfer(id);

      // a terminal hand-over is finished once its window is open (10 s without a failure)
      for (const tr of transfers) {
        if (tr.info.state !== 'running' || tr.openedAt === undefined || t - tr.openedAt < OPENED_DONE_MS) continue;
        finishTransfer(tr, 'done', 'transfer.opened_terminal', t);
        removeNotices((n) => n.id === `transfer:${tr.info.id}` || n.id === `ask:${tr.info.id}`);
        addActivity('transfer', tr.info.toAccountId, tr.info.taskId, 'transfer_done', { task: shortTitle(tr.taskTitle), to: labelOf(state, tr.info.toAccountId), detail: 'transfer.opened_terminal' });
        scheduleSave();
        markDirty();
      }

      if (Math.abs(t - sweptAt) >= BRIEF_SWEEP_EVERY_MS) sweepStored(t); // before finished records are dropped
      const pruned = pruneRecords(transfers, memory, t);
      if (pruned.length !== transfers.length) { transfers = pruned; scheduleSave(); markDirty(); }
    } catch (err) {
      log('error', 'rules pass failed', errText(err));
    } finally {
      evaluating = false;
    }
  }

  /** The page gets a state once a minute ("5 min ago"), also when nothing changes; in a countdown see markDirty. */
  function tick(): void {
    runRules();
    if (cached && Math.abs(now() - cached.now) >= 60_000) markDirty();
  }

  // ---- transfers ---------------------------------------------------------------------------

  /**
   * The source conversation's transcript: its own file, and (Codex) the converted working copy the brief
   * reader takes. Throws when a provider's conversion fails. The hand-over and the copy button share it.
   */
  async function sourceTranscript(found: { task: TaskState; account: AccountState }, state: AppState): Promise<{ transcriptPath: string | null; sourceTranscriptPath: string | null }> {
    const srcSlot = slotFor(found.account.id, state);
    let transcriptPath: string | null = null;
    try { transcriptPath = srcSlot?.provider?.transcriptPath(found.task.id) ?? null; } catch { transcriptPath = null; }
    const sourceTranscriptPath = transcriptPath;
    if (srcSlot?.provider?.prepareTranscript) transcriptPath = await srcSlot.provider.prepareTranscript(found.task.id);
    return { transcriptPath, sourceTranscriptPath };
  }

  /** Writes the hand-over brief under <dataDir>\handoffs and returns its path. Shared as well. */
  function writeBrief(found: { task: TaskState; account: AccountState }, paths: { transcriptPath: string | null; sourceTranscriptPath: string | null }, limitMove: boolean, prefix = ''): string {
    const dir = path.join(dataDir, BRIEF_FOLDER);
    // the copy button's briefs are `copy-<time>-<id8>.md` (never the name of a hand-over's brief)
    const briefPath = path.join(dir, `${prefix}${briefFileName(now(), found.task.id)}`);
    try {
      ensureDir(dir);
      const brief = buildBrief({
        transcriptPath: paths.transcriptPath,
        sourceTranscriptPath: paths.sourceTranscriptPath ?? undefined,
        now: now(),
        task: { sourceProvider: found.account.provider, title: found.task.title, cwd: found.task.cwd, model: found.task.model, limitMessage: found.task.limit?.message ?? null, limitMove, wasRunning: found.task.status === 'running' },
      });
      writeTextAtomic(briefPath, brief.markdown);
    } finally {
      releaseCopy(found, paths);
    }
    return briefPath;
  }

  /** A working copy holds the whole conversation in plain text: it goes at once when its brief is written, after an error, and when there will be no brief. */
  function releaseCopy(found: { account: AccountState }, paths: { transcriptPath: string | null; sourceTranscriptPath: string | null }): void {
    const release = slots.find((s) => s.id === found.account.provider)?.provider?.releaseTranscript;
    if (release && paths.transcriptPath && paths.transcriptPath !== paths.sourceTranscriptPath) release(paths.transcriptPath);
  }

  /** The hand-over prompt a transfer stored (set when it reached awaiting_user), or null. */
  function storedPrompt(tr: TransferRecord): string | null {
    return typeof tr.info.prompt === 'string' && tr.info.prompt.trim() ? tr.info.prompt : null;
  }

  /**
   * `task.copy_prompt` (the row's copy button): the prompt of the LATEST transfer of this
   * conversation that stored one, in any state (also after the card is gone); else a brief is written on
   * demand and the app-agnostic prompt naming it is returned. Nothing is moved: no transfer record, no
   * app, no countdown, no notice. A recorded Codex draft that ended cancelled (skipped) is watched for its
   * send again for DRAFT_SKIP_WATCH_MS, so a send of the copied prompt still settles it. The renderer
   * writes the clipboard. Log: ids and the source kind only, never the prompt.
   */
  /** The last on-demand brief per conversation and what it was built from (reused while unchanged). */
  const onDemand = new Map<string, { key: string; briefPath: string }>();

  /** What an on-demand brief depends on: the source transcript's stat, the stop / status, the folder. */
  function onDemandKey(task: TaskState, accountId: string, source: string | null): string | null {
    if (!source) return null;
    try {
      const st = fs.statSync(source);
      return [accountId, source, st.size, st.mtimeMs, task.status, task.limit?.at ?? '', task.cwd ?? ''].join('|');
    } catch { return null; }
  }

  async function copyPrompt(taskId: string, accountId: string): Promise<ActionReply> {
    // (a stored prompt names its brief: when that was deleted, a new one is written below)
    const rec = latestByCreation(transfers.filter((x) => x.info.taskId === taskId && storedPrompt(x) && (!x.briefPath || fs.existsSync(x.briefPath))), (x) => x.createdAt, (x) => x.info.id);
    if (rec) {
      if (rec.info.state === 'cancelled' && sentWatchable(rec)) { rec.sentWatchUntil = now() + DRAFT_SKIP_WATCH_MS; scheduleSave(); }
      log('info', 'prompt copy', { task: taskId.slice(0, 8), source: 'stored', transfer: rec.info.id });
      return { prompt: storedPrompt(rec)!, source: 'stored' };
    }
    const state = getState();
    const found = findTask(state, taskId, accountId);
    if (!found) return { error: 'copy.unknown_task' };
    if (found.task.transferable === false) return { error: found.task.note ?? 'codex.transcript_unavailable' };
    const limitMove = isLimitMove(found.task);
    // the previous on-demand brief of this conversation is reused while its transcript is unchanged
    let source: string | null = null;
    try { source = slotFor(found.account.id, state)?.provider?.transcriptPath(found.task.id) ?? null; } catch { source = null; }
    const key = onDemandKey(found.task, accountId, source);
    const prev = onDemand.get(taskId);
    let briefPath: string;
    if (key && prev && prev.key === key && fs.existsSync(prev.briefPath)) {
      briefPath = prev.briefPath;
    } else {
      let paths: { transcriptPath: string | null; sourceTranscriptPath: string | null };
      try { paths = await sourceTranscript(found, state); } catch { return { error: 'codex.transcript_unavailable' }; }
      // without a transcript the brief would be an empty shell: nothing worth copying
      if (!paths.transcriptPath) return { error: 'copy.no_transcript' };
      briefPath = writeBrief(found, paths, limitMove, 'copy-');
      if (key) onDemand.set(taskId, { key, briefPath });
    }
    const prompt = briefCopyPrompt({ briefPath, cwd: found.task.cwd, limit: limitMove, source: found.account.provider, continuePrompt: settings.transfer.continuePrompt, language: settings.language });
    log('info', 'prompt copy', { task: taskId.slice(0, 8), source: 'built', account: accountId });
    return { prompt, source: 'built' };
  }

  // ---- before anything is opened ---------------------------------------------------------------

  /** This move fires without a click: an automatic one that nobody confirmed. */
  function byItself(tr: TransferRecord): boolean {
    return tr.info.state === 'countdown' && tr.info.trigger !== 'manual' && tr.confirmedAt === undefined;
  }

  /** Does any copy of this conversation work, in whatever account (work.ts)? Nothing is moved meanwhile. */
  function workOn(state: AppState, taskId: string): 'running' | 'finishing' | null {
    const copies = holdersOf(state, taskId);
    const stops = copies.flatMap((c) => c.task.limit?.at ?? []);
    return workOf(taskId, {
      running: copies.some((c) => c.task.status === 'running'),
      stoppedAt: stops.length ? Math.max(...stops) : null,
      readers: new Set(copies.map((c) => slotFor(c.account.id, state)?.provider ?? {})),
      failed: (err) => log('warn', 'work on a conversation not read', errText(err)),
    });
  }

  /** The accounts for the rules: a stopped conversation that still works somewhere is not stopped yet, so nothing is offered for it. */
  function settled(state: AppState, t: number): AccountState[] {
    const works = (x: TaskState): boolean => x.status === 'limit_stopped' && !!x.limit && t - x.limit.at <= settings.transfer.freshnessMin * 60_000 && workOn(state, x.id) !== null;
    return state.accounts.map((a) => (a.tasks.some(works) ? { ...a, tasks: a.tasks.map((x) => (works(x) ? { ...x, status: 'running' as const } : x)) } : a));
  }

  /** A move whose conversation is still finishing waits; the next rules pass looks again. */
  function waitsForEnd(tr: TransferRecord): boolean {
    if (workOn(getState(), tr.info.taskId) !== 'finishing') return false;
    if (!isQueued(tr) && tr.info.detail !== 'transfer.task_finishing') {
      tr.info.detail = 'transfer.task_finishing';
      tr.info.updatedAt = now();
      scheduleSave();
      markDirty();
    }
    return true;
  }

  /** The company that this move would be the first to hand a conversation to; null = the same company, or the user agreed to it before. */
  function newCompany(tr: TransferRecord, state: AppState): ProviderId | null {
    const providerOf = (id: string): ProviderId => state.accounts.find((a) => a.id === id)?.provider ?? (id.startsWith('codex:') ? 'codex' : 'claude');
    const to = providerOf(tr.info.toAccountId);
    return to === providerOf(tr.info.fromAccountId) || agreed[to] !== undefined ? null : to;
  }

  /**
   * Back to a question: nothing happens to this move before a click. The first move to another company has a question of
   * its own, once per company: what goes over, and to whom. The id of the notice is new each time: the page hides an
   * answered card by its id.
   */
  function ask(tr: TransferRecord, state: AppState): void {
    const t = now();
    const id = tr.info.id;
    const company = newCompany(tr, state);
    if (company) tr.askCompany = company;
    else delete tr.askCompany;
    delete tr.confirmedAt;
    delete tr.queuedAt;
    Object.assign(tr.info, { state: 'pending', detail: company ? 'transfer.consent' : 'transfer.awaiting_confirm', startsAt: null, updatedAt: t });
    removeNotices((n) => n.id === `transfer:${id}` || askedTransfer(n.id) === id);
    const params = { task: tr.taskTitle, account: labelOf(state, tr.info.fromAccountId), accountId: tr.info.fromAccountId, to: labelOf(state, tr.info.toAccountId), transferId: id };
    addNotice(company
      ? { id: `consent-${t}:${id}`, kind: 'transfer', text: tr.info.trigger === 'manual' ? 'notice.consent' : 'notice.consent_limit', taskId: tr.info.taskId, at: t, params: { ...params, company: COMPANY[company], consent: company } }
      : { id: `ask-${t}:${id}`, kind: 'limit', text: 'notice.limit', taskId: tr.info.taskId, at: t, params });
    scheduleSave();
    markDirty();
  }

  /** Before anything is written for a move or opened: the first one to another company needs a yes. true = the question is open now. */
  function asksFirst(tr: TransferRecord, state: AppState): boolean {
    if (!newCompany(tr, state)) return false;
    ask(tr, state);
    return true;
  }

  /** The settings count until the last moment: a move that nobody confirmed does not outlive the choice "automatic", nor its account's switch. */
  function followSettings(state: AppState, t: number): void {
    const { enabled, onLimit } = settings.transfer;
    for (const tr of transfers) {
      if (!byItself(tr) || executing.has(tr.info.id)) continue;
      const from = state.accounts.find((a) => a.id === tr.info.fromAccountId);
      const on = enabled && (!from || canBeSource(settings, from));
      if (on && onLimit === 'auto') continue;
      if (on && onLimit === 'ask') { ask(tr, state); continue; }
      cancelTransfer(tr, t);
      tr.info.detail = 'transfer.auto_off';
      removeNotices((n) => n.id === `transfer:${tr.info.id}`);
      addActivity('transfer', tr.info.fromAccountId, tr.info.taskId, 'transfer_cancelled', { task: shortTitle(tr.taskTitle), detail: 'transfer.auto_off' });
    }
  }

  /** What was told about the settings of an account in this run, by account. */
  const settingsTold = new Map<string, string>();

  /**
   * An account whose settings are not the main ones any more (contract: seatSettings): nothing is put back without the
   * user, who is asked which ones count there (seat.settings). A card that was closed comes back when something
   * changes, or at the next start; its id is new each time, because the page hides an answered card by its id.
   */
  function tellSettings(state: AppState, t: number): void {
    for (const a of state.accounts) {
      const s = a.seatSettings;
      const asks = s && (s.state === 'changed' || s.state === 'behind') && !accountHidden(settings, a.id) ? s : null;
      const mine = (n: StoredNotice): boolean => n.id.startsWith(`seat-settings:${a.id}:`);
      const text = asks ? `notice.seat_settings_${asks.state}` : null;
      removeNotices((n) => mine(n) && n.text !== text);
      if (!asks || !text) { settingsTold.delete(a.id); continue; }
      if (settingsTold.get(a.id) === text) continue;
      settingsTold.set(a.id, text);
      log('info', 'the settings of an account differ from the main ones', { account: a.id, state: asks.state, files: asks.files });
      if (!notices.some(mine)) addNotice({ id: `seat-settings:${a.id}:${t}`, kind: 'error', text, taskId: null, at: t, params: { accountId: a.id, account: a.label, files: asks.files.join(', ') } });
    }
  }

  async function executeTransfer(id: string): Promise<void> {
    const tr = transfers.find((x) => x.info.id === id);
    if (!tr || tr.info.state !== 'countdown' || executing.has(id)) return;
    if (waitsForEnd(tr)) return;
    // a queued LIMIT move is not pinned to its old target: stale first (cancel wins), then the
    // target is chosen again (same provider first); a target that is no draft ends the queueing
    if (isQueued(tr) && tr.info.trigger !== 'manual' && !rerouteQueued(tr)) return;
    // a queued draft only waits for its turn here; everything else (the running check of a
    // queued manual move included) is checked when its turn comes
    if (isQueued(tr) && draftBusy(tr, tr.info.toAccountId, now())) return;
    executing.add(id);
    const t0 = now();
    try {
      const state = getState();
      const found = findTask(state, tr.info.taskId, tr.info.fromAccountId);
      const fail = (detail: string) => {
        applyHandoffResult(tr, { state: 'failed', detail }, now());
        removeNotices((n) => n.id === `transfer:${id}` || n.id === `ask:${id}`);
        addNotice({ id: `failed:${id}`, kind: 'error', text: 'notice.transfer_failed', taskId: tr.info.taskId, at: now(), params: { task: shortTitle(tr.taskTitle), accountId: tr.info.fromAccountId, to: labelOf(state, tr.info.toAccountId), detail } });
        addActivity('transfer', tr.info.fromAccountId, tr.info.taskId, 'transfer_failed', { task: shortTitle(tr.taskTitle), to: labelOf(state, tr.info.toAccountId), detail });
      };
      if (!found) return fail('transfer.task_missing');
      if (found.task.transferable === false) return fail(found.task.note ?? 'codex.transcript_unavailable');
      // an automatic move whose limit stop was superseded meanwhile (a fresh /usage reading after the
      // stop shows the account free, e.g. the plan was renewed) has no reason left: dropped quietly, like a stale
      // queued move. A manual or confirmed move is the user's decision and goes on.
      if (tr.info.trigger !== 'manual' && tr.confirmedAt === undefined && found.task.limit?.supersededAt !== undefined) return cancelStale(tr, 'limit_cleared', state, now());
      // a conversation that is (again) working is never moved, whatever account it works in
      if (workOn(state, found.task.id) === 'running') {
        tr.info.state = 'cancelled';
        tr.info.detail = 'transfer.task_running';
        tr.info.startsAt = null;
        tr.info.updatedAt = now();
        removeNotices((n) => n.id === `transfer:${id}` || n.id === `ask:${id}`);
        addNotice({ id: `running:${id}`, kind: 'error', text: 'notice.transfer_failed', taskId: tr.info.taskId, at: now(), params: { task: shortTitle(tr.taskTitle), accountId: tr.info.fromAccountId, to: labelOf(state, tr.info.toAccountId), detail: 'transfer.task_running' } });
        addActivity('transfer', tr.info.fromAccountId, tr.info.taskId, 'transfer_cancelled', { task: shortTitle(tr.taskTitle), detail: 'transfer.task_running' });
        return;
      }
      // it waited for the end of the work, and the conversation went on instead
      if (byItself(tr) && tr.info.detail === 'transfer.task_finishing' && found.task.status !== 'limit_stopped') return cancelStale(tr, 'not_stopped', state, now());
      let target = state.accounts.find((a) => a.id === tr.info.toAccountId) ?? null;
      // hidden / pending accounts are never a target; a limit move re-selects below
      if (target && !canBeTarget(settings, target)) {
        if (tr.info.trigger === 'manual') return fail('transfer.target_unavailable');
        target = null;
      }
      let method: TransferMethod | null = target ? readyMethod(target, settings, tr.info.trigger === 'manual' ? tr.info.method : undefined) : null;
      if (tr.info.trigger !== 'manual' && (!target || target.health === 'exhausted' || !method || !accountEnabled(settings, target.id))) {
        const choice = selectTarget(settings, state.accounts, tr.info.fromAccountId);
        if (!choice.ok) return fail('transfer.no_target');
        target = state.accounts.find((a) => a.id === choice.accountId) ?? null;
        method = choice.method;
        tr.info.toAccountId = choice.accountId;
        tr.info.method = method;
        if (tr.confirmedAt !== undefined) return ask(tr, state); // the yes was for another account
      }
      if (!target || !method) return fail('transfer.target_not_ready');
      tr.info.method = method;
      if (byItself(tr) && !asChosen(method, settings)) return ask(tr, state);
      if (asksFirst(tr, state)) return;
      if (isDraftTarget(found.account.provider, target, method)) {
        // FIFO per target, independent of the array order; only other drafts block a draft.
        // Everything from this check to `tr.draftTarget = true` is synchronous, so two transfers to the
        // same target can never both pass it (the one that passed is in `executing` with draftTarget).
        if (draftBusy(tr, target.id, now())) {
          if (tr.queuedAt === undefined) tr.queuedAt = now();
          tr.info.detail = 'transfer.codex_queued';
          return;
        }
        // a queued limit move is checked again when its turn comes (a manual one is kept)
        if (wasQueued(tr) && tr.info.trigger !== 'manual') {
          const why = queueStale(tr, state, now());
          if (why) return cancelStale(tr, why, state, now());
        }
        tr.draftTarget = true;
      } else delete tr.draftTarget; // from a start that was held back below, when the account is another one now
      const slot = slotFor(target.id, state);
      if (!slot || !slot.provider) return fail('transfer.target_unavailable');
      let paths: { transcriptPath: string | null; sourceTranscriptPath: string | null };
      const decidedOn = settings;
      // asked after everything that takes a moment: not cancelled meanwhile, the settings are the same, and no copy
      // works again. When not, nothing is opened, and the next rules pass decides anew
      const stillOk = (): boolean => tr.info.state === 'countdown' && settings === decidedOn && workOn(getState(), found.task.id) === null;
      try { paths = await sourceTranscript(found, state); } catch { return fail('codex.transcript_unavailable'); }
      if (!stillOk()) return releaseCopy(found, paths);
      const transcriptPath = paths.sourceTranscriptPath;

      // the continue prompt only after a limit stop; any other move carries no instruction
      const limitMove = isLimitMove(found.task);
      let continuePrompt = limitMove ? settings.transfer.continuePrompt : '';
      let briefPath: string | null = null;
      if (method === 'codex_brief' || found.account.provider === 'codex') {
        briefPath = writeBrief(found, paths, limitMove);
        tr.briefPath = briefPath;
        continuePrompt = limitMove
          ? briefContinuePrompt(settings.transfer.continuePrompt, briefPath, settings.language)
          : briefNeutralPrompt(briefPath, settings.language, found.account.provider);
      }
      let held = false;
      const req: HandoffRequest = {
        transferId: id,
        task: { ...found.task, transfer: null },
        transcriptPath,
        briefPath,
        continuePrompt,
        method,
        permissionMode: settings.transfer.cliPermissionMode,
        language: settings.language,
        stillOk: () => !(held = !stillOk()),
      };
      // the automatic continue starts only what a limit stopped, and only in the Claude app
      if (method === 'claude_desktop' && found.account.provider === 'claude' && limitMove && slot.provider.autoContinue?.on()) req.wake = true;
      tr.info.detail = 'transfer.starting';
      tr.info.updatedAt = now();
      markDirty();
      let result: HandoffResult;
      try {
        result = await slot.provider.receiveHandoff(target.id, req);
      } catch (err) {
        log('warn', 'receiveHandoff threw', errText(err));
        result = { state: 'failed', detail: 'transfer.error' };
      }
      if (tr.info.state !== 'countdown') {
        // cancelled meanwhile (keep the user's decision) or already finished through onHandoffUpdate
        removeNotices((n) => n.id === `transfer:${id}` || n.id === `ask:${id}`);
        return;
      }
      if (held) return;
      if (result.state === 'failed') return fail(result.detail ?? 'transfer.failed');
      applyHandoffResult(tr, { ...result, prompt: result.prompt ?? (result.state === 'awaiting_user' && continuePrompt ? continuePrompt : null) }, now());
      // the automatic continue rang for it: that is not a terminal window
      const auto = result.state === 'running' && result.detail === 'transfer.auto_continue';
      if (result.state === 'running' && !auto) tr.openedAt = now();
      // the hand-over time; limit events of this task on the source are repeats until its block ends
      tr.handedAt = now();
      rememberHandover(memory, found.account.id, found.task.id, tr.handedAt, found.account.blockedUntil);
      removeNotices((n) => n.id === `transfer:${id}` || n.id === `ask:${id}`);
      const to = target.label;
      if (result.state === 'awaiting_user') {
        addNotice({ id: `awaiting:${id}`, kind: 'transfer', text: 'notice.transfer_awaiting', taskId: tr.info.taskId, at: now(), params: { task: shortTitle(tr.taskTitle), accountId: tr.info.fromAccountId, to, transferId: id } });
        const folder = tr.info.originFolder;
        if (result.detail === 'transfer.folder_gone') addActivity('transfer', target.id, tr.info.taskId, folder ? 'transfer_folder_gone' : 'transfer_folder_gone_unknown', { task: shortTitle(tr.taskTitle), to, ...(folder ? { folder } : {}) });
        else addActivity('transfer', target.id, tr.info.taskId, 'transfer_awaiting', { task: shortTitle(tr.taskTitle), to });
      } else if (auto) {
        addActivity('transfer', target.id, tr.info.taskId, 'transfer_auto_continue', { task: shortTitle(tr.taskTitle), to });
      } else {
        addActivity('transfer', target.id, tr.info.taskId, 'transfer_running', { task: shortTitle(tr.taskTitle), to });
      }
      flow.handedOver(tr, result);
      log('info', 'transfer executed', { id, method, state: result.state, ms: now() - t0 });
    } catch (err) {
      log('error', 'transfer failed', errText(err));
      applyHandoffResult(tr, { state: 'failed', detail: 'transfer.error' }, now());
    } finally {
      executing.delete(id);
      scheduleSave();
      markDirty();
    }
  }

  /** ProviderContext.onHandoffUpdate: later progress of an accepted hand-off (e.g. the CLI process exited). */
  function handoffUpdate(transferId: string, state: 'running' | 'awaiting_user' | 'done' | 'failed', detail: string | null): void {
    const tr = transfers.find((x) => x.info.id === transferId);
    if (!tr || !isActive(tr)) return;
    const t = now();
    const st = getState();
    const to = labelOf(st, tr.info.toAccountId);
    if (state === 'done' || state === 'failed') {
      finishTransfer(tr, state, detail, t);
      removeNotices((n) => n.id === `awaiting:${transferId}` || n.id === `transfer:${transferId}` || n.id === `ask:${transferId}`);
      const slot = slotFor(tr.info.toAccountId, st);
      const code = slot?.provider?.handoffExitCode?.(transferId) ?? null;
      if (state === 'failed') {
        addNotice({ id: `failed:${transferId}`, kind: 'error', text: 'notice.transfer_failed', taskId: tr.info.taskId, at: t, params: { task: shortTitle(tr.taskTitle), accountId: tr.info.fromAccountId, to, detail, code } });
      }
      addActivity('transfer', tr.info.toAccountId, tr.info.taskId, state === 'done' ? 'transfer_done' : 'transfer_failed', { task: shortTitle(tr.taskTitle), to, detail, code });
    } else {
      tr.info.state = state;
      tr.info.detail = detail;
      tr.info.updatedAt = t;
    }
    scheduleSave();
    markDirty();
  }

  /** TransferInfo for the snapshot, with the retry summary when the transfer has one. */
  function infoOf(tr: TransferRecord): TransferInfo {
    const info: TransferInfo = { ...tr.info };
    if (tr.retry) info.retry = { until: tr.retry.until, nextAt: tr.retry.nextAt, attempts: tr.retry.attempts };
    // a waiting draft says how many wait behind it and whether AI-Shift watches for its send
    if (tr.info.state === 'awaiting_user' && isDraftRecord(tr)) info.draft = { behind: queuedBehind(tr).length, auto: draftDetects(tr) };
    if (canBeStarted(tr, continueSide())) info.canStart = true;
    return info;
  }

  function continueSide(): ContinueSide | null {
    return slots.find((x) => x.id === 'claude' && x.provider)?.provider?.autoContinue ?? null;
  }

  /** The presence value as read now, for the log (null = no seam, null answer or a throw). */
  function presenceReading(): Presence | null {
    if (!opts.presence) return null;
    try {
      const p = opts.presence();
      return p && typeof p === 'object' ? { idleSec: p.idleSec, locked: p.locked, ...(p.fullscreen !== undefined ? { fullscreen: p.fullscreen } : {}) } : null;
    } catch {
      return null;
    }
  }

  const flow = createContinueFlow({
    now,
    sleep: retrySleep,
    log,
    state: getState,
    settings: () => settings,
    transfers: () => transfers,
    side: continueSide,
    works: (taskId) => workOn(getState(), taskId) !== null,
    lastTurn: (tr) => lastTurnOf(tr, getState()) ?? null,
    away: () => userAway(opts.presence),
    draftWaits: claudeDraftPending,
    activity(key, about, params = {}) {
      if (about === null) addActivity('continue', null, null, key, params);
      else if (typeof about === 'string') addActivity('continue', about, null, key, { account: labelOf(getState(), about), ...params });
      else addActivity('transfer', about.info.toAccountId, about.info.taskId, key, { task: shortTitle(about.taskTitle), to: labelOf(getState(), about.info.toAccountId), ...params });
    },
    notice(id, key, tr, params = {}) {
      const about: Record<string, string> = tr ? { task: shortTitle(tr.taskTitle), accountId: tr.info.fromAccountId, to: labelOf(getState(), tr.info.toAccountId), transferId: tr.info.id } : {};
      addNotice({ id, kind: key === 'transfer_awaiting' ? 'transfer' : 'info', text: `notice.${key}`, taskId: tr?.info.taskId ?? null, at: now(), params: { ...about, ...params } });
    },
    removeNotice: (id) => removeNotices((n) => n.id === id),
    takenOver: (tr) => settleAwaiting(tr, 'transfer.taken_over', getState(), now()),
    changed() { scheduleSave(); markDirty(); },
  });

  /**
   * The newest turn of a moved conversation, by the stamps of its app; null = none that is known, undefined = this
   * provider has no stamps.
   */
  function lastTurnOf(tr: TransferRecord, st: AppState): number | null | undefined {
    const p = slotFor(tr.info.toAccountId, st)?.provider;
    if (!p?.turnActivity) return undefined;
    try { return p.turnActivity(tr.info.taskId).lastTurnAt; } catch { return null; }
  }

  /** An awaiting_user hand-over is finished (a turn in the target copy, notice dismissed, 30 min, legacy record). */
  function settleAwaiting(tr: TransferRecord, detail: string, st: AppState, t: number): void {
    finishTransfer(tr, 'done', detail, t);
    // the draft reminder goes with it
    removeNotices((n) => n.id === `awaiting:${tr.info.id}` || n.id === `remind:${tr.info.id}`);
    addActivity('transfer', tr.info.toAccountId, tr.info.taskId, 'transfer_done', { task: shortTitle(tr.taskTitle), to: labelOf(st, tr.info.toAccountId), detail });
    scheduleSave();
    markDirty();
  }

  // ---- the draft queue -----------------------------------------------------------------------

  /**
   * A hand-over into this target is a prefilled DRAFT in the app's single composer (a second link
   * replaces it): the Codex app (not a seat added in AI-Shift), or a Claude profile receiving a Codex
   * conversation as a `claude://code/new?q=` draft.
   */
  function isDraftTarget(sourceProvider: ProviderId, target: AccountState, method: TransferMethod): boolean {
    return (target.provider === 'codex' && target.origin !== 'added' && target.surfaces.some((s) => s.kind === 'codex_app' && s.ready))
      || (sourceProvider === 'codex' && method === 'claude_desktop');
  }

  /** Would this (not yet fired) transfer be a draft to its current target? */
  function predictDraft(o: TransferRecord, st: AppState): boolean {
    if (o.draftTarget === true || wasQueued(o)) return true;
    const target = st.accounts.find((a) => a.id === o.info.toAccountId);
    if (!target) return false;
    const src = st.accounts.find((a) => a.id === o.info.fromAccountId)?.provider ?? (o.info.fromAccountId.startsWith('codex:') ? 'codex' : 'claude');
    const method = readyMethod(target, settings, o.info.trigger === 'manual' ? o.info.method : undefined) ?? o.info.method;
    return isDraftTarget(src, target, method);
  }

  /**
   * May `tr` NOT fire into `targetId` now? Busy while another draft to that target waits for the user
   * (awaiting_user / running) or is inside executeTransfer past the queue check, and while an OLDER
   * draft to it is due (FIFO by creation time, then id). Only drafts count; the array order does not.
   */
  function draftBusy(tr: TransferRecord, targetId: string, t: number): boolean {
    let st: AppState | null = null;
    return transfers.some((o) => {
      if (o === tr || o.info.toAccountId !== targetId) return false;
      if (o.info.state === 'awaiting_user' || o.info.state === 'running') return isDraftRecord(o);
      if (o.info.state !== 'countdown') return false;
      if (executing.has(o.info.id) && o.draftTarget === true) return true;
      if (o.info.startsAt === null || o.info.startsAt > t || !queueBefore(o, tr)) return false;
      st ??= getState();
      return predictDraft(o, st);
    });
  }

  /** Transfers queued behind the draft `tr` (same target). */
  function queuedBehind(tr: TransferRecord): TransferRecord[] {
    return transfers.filter((o) => o !== tr && o.info.toAccountId === tr.info.toAccountId && isQueued(o));
  }

  /** A draft into the Codex app: AI-Shift can see its send in the app's prompt history. */
  function draftDetects(tr: TransferRecord): boolean {
    return isDraftRecord(tr) && tr.info.method === 'codex_brief' && !!tr.briefPath;
  }

  /**
   * Why a queued limit move must not happen any more, or null: the source copy is no longer stopped
   * by the limit, the conversation went on after the move was created, or the source's block ended.
   * "Went on" = a turn stamp of any copy (Claude: turnActivity, not lastActivityAt, which also moves
   * when the user only looks at the conversation), else the task's lastActivityAt.
   */
  function queueStale(tr: TransferRecord, st: AppState, t: number): string | null {
    const f = findTask(st, tr.info.taskId, tr.info.fromAccountId);
    if (!f) return null; // not listed now: the fire-time check (task_missing) decides
    if (f.task.status !== 'limit_stopped') return 'not_stopped';
    const p = slotFor(f.account.id, st)?.provider;
    let went: number | null = null;
    try { went = p?.turnActivity ? p.turnActivity(tr.info.taskId).lastTurnAt : f.task.lastActivityAt; } catch { went = null; }
    if (went !== null && went > tr.createdAt + CONTINUED_SLACK_MS) return 'continued';
    if (f.account.health !== 'exhausted' && !(f.account.blockedUntil !== null && f.account.blockedUntil > t)) return 'unblocked';
    return null;
  }

  /**
   * A queued limit move that went stale: cancelled quietly (activity, no error toast). Also an
   * automatic move whose limit stop was superseded before it fired (why = 'limit_cleared', own wording).
   */
  function cancelStale(tr: TransferRecord, why: string, st: AppState, t: number): void {
    const cleared = why === 'limit_cleared';
    tr.info.state = 'cancelled';
    tr.info.detail = cleared ? 'transfer.limit_cleared' : 'transfer.queue_stale';
    tr.info.startsAt = null;
    tr.info.updatedAt = t;
    removeNotices((n) => n.id === `transfer:${tr.info.id}` || n.id === `ask:${tr.info.id}`);
    addActivity('transfer', tr.info.fromAccountId, tr.info.taskId, cleared ? 'limit_cleared' : 'queue_stale', { task: shortTitle(tr.taskTitle), to: labelOf(st, tr.info.toAccountId) });
    log('info', cleared ? 'limit move dropped: the limit stop was superseded' : 'draft queue: stale move cancelled', { transfer: tr.info.id, reason: why });
    scheduleSave();
    markDirty();
  }

  /**
   * One pass over a queued limit move before its queue check. Stale = cancelled (false). Else
   * the target is chosen again by the usual rule (another account of the source's provider first), so a
   * Claude account that is available again, or another one when the Codex target became unusable, takes the
   * move. A chosen target that is not a draft target ends the queueing: the move fires through the normal
   * path now (its countdown already ran). Returns false only when the move was cancelled.
   */
  function rerouteQueued(tr: TransferRecord): boolean {
    const st = getState();
    const t = now();
    const why = queueStale(tr, st, t);
    if (why) { cancelStale(tr, why, st, t); return false; }
    if (tr.confirmedAt !== undefined) return true; // the user said yes to this account
    const choice = selectTarget(settings, st.accounts, tr.info.fromAccountId);
    if (!choice.ok) return true; // nothing free: stays queued on its target (the fire-time checks decide)
    if (choice.accountId !== tr.info.toAccountId) {
      log('info', 'draft queue: queued move re-routed', { transfer: tr.info.id, from: tr.info.toAccountId, to: choice.accountId });
      tr.info.toAccountId = choice.accountId;
      tr.info.method = choice.method;
      tr.info.updatedAt = t;
      scheduleSave();
      markDirty();
    }
    const target = st.accounts.find((a) => a.id === choice.accountId)!;
    const src = st.accounts.find((a) => a.id === tr.info.fromAccountId)?.provider ?? (tr.info.fromAccountId.startsWith('codex:') ? 'codex' : 'claude');
    if (!isDraftTarget(src, target, choice.method)) {
      delete tr.queuedAt;
      tr.info.detail = 'transfer.starting';
    }
    return true;
  }

  /**
   * The waiting draft is not sent: the user skips it, or it waited too long (`ended`). Cancelled, not a success. After
   * a skip the queue behind it goes on. One that ends by its age takes its queue with it: whoever asked for those moves
   * may have done so days ago, and nothing opens by itself that long after.
   */
  function dropDraft(draft: TransferRecord, st: AppState, t: number, ended = false): void {
    for (const tr of ended ? [draft, ...queuedBehind(draft)] : [draft]) {
      tr.info.state = 'cancelled';
      tr.info.detail = ended ? 'transfer.draft_ended' : 'transfer.draft_skipped';
      tr.info.startsAt = null;
      tr.info.updatedAt = t;
      // a skip does not prove the prompt was not sent (it can still be sent later):
      // a Codex app draft is still watched for its send for a while
      if (sentWatchable(tr)) tr.sentWatchUntil = t + DRAFT_SKIP_WATCH_MS;
      removeNotices((n) => n.id.endsWith(`:${tr.info.id}`));
      addActivity('transfer', tr.info.toAccountId, tr.info.taskId, ended ? 'draft_ended' : 'draft_skipped', { task: shortTitle(tr.taskTitle), to: labelOf(st, tr.info.toAccountId) });
    }
    scheduleSave();
    markDirty();
  }

  /** A draft into the Codex app whose send AI-Shift can see, in any state (draftDetects minus "awaiting"). */
  function sentWatchable(tr: TransferRecord): boolean {
    return tr.draftTarget === true && tr.info.method === 'codex_brief' && !!tr.briefPath;
  }

  /** The send signal of a Codex app draft (scope kind of its prompt-history entry), else null. */
  function sentScope(tr: TransferRecord, st: AppState): string | null {
    try { return slotFor(tr.info.toAccountId, st)?.provider?.draftSentScope?.(tr.briefPath!.split(/[\\/]/).pop() ?? '') ?? null; } catch { return null; }
  }

  /** The prompt of a Codex draft was seen as sent: done / transfer.draft_sent, also after a skip. */
  function settleDraftSent(tr: TransferRecord, scope: string, st: AppState, t: number, afterSkip: boolean): void {
    log('info', 'codex draft sent detected', afterSkip ? { transfer: tr.info.id, scope, afterSkip: true } : { transfer: tr.info.id, scope });
    delete tr.sentWatchUntil;
    finishTransfer(tr, 'done', 'transfer.draft_sent', t);
    removeNotices((n) => n.id === `awaiting:${tr.info.id}` || n.id === `remind:${tr.info.id}`);
    addActivity('transfer', tr.info.toAccountId, tr.info.taskId, 'draft_sent', { task: shortTitle(tr.taskTitle), to: labelOf(st, tr.info.toAccountId) });
    scheduleSave();
    markDirty();
  }

  /** Each rules pass: stale queued limit moves, send detection of Codex drafts, reminders. */
  function runDrafts(st: AppState, t: number): void {
    for (const tr of transfers) {
      if (!isQueued(tr) || tr.info.trigger === 'manual' || executing.has(tr.info.id)) continue;
      const why = queueStale(tr, st, t);
      if (why) cancelStale(tr, why, st, t);
    }
    // skipped (cancelled) Codex drafts are still watched for their send until sentWatchUntil. They
    // never block the queue (not active); the watcher's background refresh runs only while one is asked about.
    for (const tr of transfers) {
      if (tr.sentWatchUntil === undefined) continue;
      if (tr.info.state !== 'cancelled' || t >= tr.sentWatchUntil || !sentWatchable(tr)) {
        delete tr.sentWatchUntil;
        scheduleSave();
        continue;
      }
      const scope = sentScope(tr, st);
      if (scope) settleDraftSent(tr, scope, st, t, true);
    }
    for (const tr of transfers) {
      if (tr.info.state !== 'awaiting_user' || !isDraftRecord(tr)) continue;
      const to = labelOf(st, tr.info.toAccountId);
      if (draftDetects(tr)) {
        const scope = sentScope(tr, st);
        if (scope) {
          settleDraftSent(tr, scope, st, t, false);
          continue;
        }
      }
      if (t - (tr.handedAt ?? tr.createdAt) >= DRAFT_KEEP_MS) {
        dropDraft(tr, st, t, true);
        continue;
      }
      // one reminder after 5 min; then every 30 min for as long as the draft waits, queue or no queue
      // (its card folds away, so the reminder is what brings it back). `remindedAt` is stored, so the
      // cadence goes on after a restart
      const behind = queuedBehind(tr).length;
      const due = tr.remindedAt === undefined
        ? t - (tr.handedAt ?? tr.createdAt) >= DRAFT_REMIND_FIRST_MS
        : t - tr.remindedAt >= DRAFT_REMIND_EVERY_MS;
      if (!due) continue;
      tr.remindedAt = t;
      const id = `remind:${tr.info.id}`;
      removeNotices((n) => n.id === id);
      addNotice({ id, kind: 'transfer', text: 'notice.draft_reminder', taskId: tr.info.taskId, at: t, params: { task: shortTitle(tr.taskTitle), accountId: tr.info.fromAccountId, to, transferId: tr.info.id, n: behind } });
      log('info', 'draft reminder', { transfer: tr.info.id, behind });
    }
  }

  /**
   * A prefilled Claude draft waits in this account (a further try of the automatic continue would replace it).
   * Not one that waited longer than CLAUDE_DRAFT_GATE_MS (it would gate the retries for ever).
   */
  function claudeDraftPending(accountId: string): boolean {
    const t = now();
    return transfers.some((x) => x.info.toAccountId === accountId && (
      (x.info.state === 'awaiting_user' && x.info.detail === 'handoff.claude_prefilled' && t - (x.handedAt ?? x.createdAt) <= CLAUDE_DRAFT_GATE_MS)
      || (executing.has(x.info.id) && x.draftTarget === true)
    ));
  }

  function requestTransfer(taskId: string, toAccountId: string, method?: TransferMethod, fromAccountId?: string): void {
    const state = getState();
    const found = resolveSource(state, taskId, toAccountId, fromAccountId);
    if (found.task.transferable === false) throw new Error(found.task.note ?? 'codex.transcript_unavailable');
    if (found.account.id === toAccountId) throw new Error('transfer.same_account');
    const target = state.accounts.find((a) => a.id === toAccountId);
    if (!target) throw new Error('transfer.unknown_account');
    if (!couldBeTarget(settings, target)) throw new Error('transfer.target_unavailable');
    if (!accountIsTarget(settings, target.id)) throw new Error('transfer.target_not_allowed');
    if (workOn(state, taskId) === 'running') throw new Error('transfer.task_running');
    // only an active move of the same (task, source account) blocks this one
    if (transfers.some((x) => isActive(x) && taskKey(x.info.fromAccountId, x.info.taskId) === taskKey(found.account.id, taskId))) return;
    const m = readyMethod(target, settings, method) ?? method ?? (target.provider === 'codex' ? 'codex_brief' : settings.transfer.claudeMethod);
    const t = now();
    const rec: TransferRecord = {
      info: { id: newId('tr'), taskId, fromAccountId: found.account.id, toAccountId, method: m, state: 'countdown', trigger: 'manual', startsAt: t, updatedAt: t, detail: 'transfer.starting' },
      createdAt: t,
      limitAt: found.task.limit?.at ?? null,
      taskTitle: found.task.title,
      briefPath: null,
    };
    // a manual move of a stopped task also settles its limit event (no second, automatic move)
    if (found.task.limit) memory.handled[limitKey(taskId, found.task.limit.at)] = t;
    transfers.push(rec);
    addActivity('transfer', found.account.id, taskId, 'transfer_manual', { task: shortTitle(found.task.title), to: target.label });
    void executeTransfer(rec.info.id);
  }

  // ---- accounts ----------------------------------------------------------------------------

  async function addAccount(providerId: ProviderId, rawLabel: string | null): Promise<void> {
    const slot = slots.find((s) => s.id === providerId && s.provider);
    if (!slot || !slot.provider || typeof slot.provider.addAccount !== 'function') throw new Error('account.add_failed');
    const id = await slot.provider.addAccount();
    if (typeof id !== 'string' || !id) throw new Error('account.add_failed');
    const label = cleanLabel(rawLabel);
    const prev = settings.accounts[id];
    settings.accounts[id] = { label: label ?? prev?.label ?? null, enabled: true, hidden: false, target: false };
    if (!settings.transfer.order.includes(id)) settings.transfer.order.push(id);
    saveSettings();
    markDirty(); // the provider lists the new id at once (pending)
    addActivity('account', id, null, 'account_added', { account: labelOf(getState(), id) });
  }

  async function removeAccount(accountId: string): Promise<void> {
    const state = getState();
    const acc = state.accounts.find((a) => a.id === accountId);
    if (!acc || !acc.removable) throw new Error('account.not_removable');
    if (transfers.some((x) => isActive(x) && (x.info.fromAccountId === accountId || x.info.toAccountId === accountId))) {
      throw new Error('account.remove_busy');
    }
    const slot = slotFor(accountId, state);
    if (!slot?.provider || typeof slot.provider.removeAccount !== 'function') throw new Error('account.not_removable');
    await slot.provider.removeAccount(accountId);
    const label = acc.label;
    delete settings.accounts[accountId];
    settings.transfer.order = settings.transfer.order.filter((x) => x !== accountId);
    saveSettings();
    removeNotices((n) => n.params?.accountId === accountId);
    addActivity('account', null, null, 'account_removed', { account: label });
  }

  /** Deletes the app's own sign-in of an account. The account, its name and its conversations stay. */
  async function disconnectAccount(accountId: string): Promise<void> {
    const state = getState();
    const acc = state.accounts.find((a) => a.id === accountId);
    const slot = slotFor(accountId, state);
    if (!acc?.disconnectable || !slot?.provider?.disconnectAccount) throw new Error('account.nothing_to_disconnect');
    if (transfers.some((x) => isActive(x) && (x.info.fromAccountId === accountId || x.info.toAccountId === accountId))) {
      throw new Error('account.remove_busy');
    }
    const kept = await slot.provider.disconnectAccount(accountId);
    addActivity('account', accountId, null, 'account_disconnected', { account: acc.label });
    if (kept) addNotice({ id: newId('kept'), kind: 'info', text: 'notice.disconnect_kept', taskId: null, at: now(), params: { accountId, account: acc.label, folder: kept } });
  }

  // ---- lifecycle ---------------------------------------------------------------------------

  async function startSlot(spec: ProviderSpec): Promise<void> {
    const slot: Slot = { id: spec.id, provider: null, failed: null, last: [] };
    slots.push(slot);
    const ctx: ProviderContext = {
      dataDir,
      env: opts.env,
      now,
      log: (level, msg, data) => log(level, `[${spec.id}] ${msg}`, data),
      launcher: checkedLauncher(opts.launcher, trust, spec.id, opts.env),
      trust,
      onChange: () => { markDirty(); queueMicrotask(runRules); },
      onHandoffUpdate: (transferId, state, detail) => handoffUpdate(transferId, state, detail),
      language: () => settings.language,
    };
    try {
      const p = await withTimeout(Promise.resolve().then(() => spec.create(ctx)), opts.startTimeoutMs ?? 15_000, `${spec.id} create`);
      slot.provider = p as Provider & HandoffStatusExt;
      await withTimeout(Promise.resolve().then(() => p.start()), opts.startTimeoutMs ?? 15_000, `${spec.id} start`);
    } catch (err) {
      const reason = errText(err);
      log('warn', `provider ${spec.id} failed to start`, reason);
      if (slot.provider) {
        // keep a provider that exists but failed to start only if it can still answer accounts()
        try { slot.provider.accounts(); slot.failed = null; } catch { slot.provider = null; }
      }
      if (!slot.provider) {
        slot.failed = reason;
        addActivity('error', null, null, 'provider_failed', { provider: spec.id === 'claude' ? 'Claude' : 'Codex' });
      }
    }
    markDirty();
  }

  async function start(): Promise<void> {
    if (started) return;
    ensureDir(dataDir);
    started = true;
    sweepStored(now());
    addActivity('start', null, null, 'start');
    removeNotices((n) => n.text === 'notice.settings_unread'); // (an earlier start said so: what this one finds counts)
    if (loaded.broken || loaded.unread) {
      if (loaded.broken) saveSettings();
      const inPlace = loaded.unread || unreadable; // nothing was set aside
      log('error', 'settings could not be read: started with the defaults', { kept: inPlace ? null : path.basename(settingsFile) + BAD_SUFFIX });
      addNotice({ id: newId('settings'), kind: 'error', text: inPlace ? 'notice.settings_unread' : 'notice.settings_reset', taskId: null, at: now(), params: { file: path.basename(settingsFile) + (inPlace ? '' : BAD_SUFFIX) } });
      addActivity('error', null, null, 'settings_reset');
    }
    const specs = opts.providers ?? defaultProviders(opts.claude);
    await Promise.all(specs.map((s) => startSlot(s)));
    providersReady = true;
    for (const tr of lapsed.splice(0)) {
      if (tr.limitAt !== null) ask(tr, getState());
      else if (cancelTransfer(tr, now())) tr.info.detail = 'transfer.restarted';
    }
    // one reading of the presence seam at start (checks the Electron wiring in the live process)
    const pr = presenceReading();
    if (pr) log('info', 'presence', pr);
    else log('info', 'presence unavailable');
    runRules();
    tickTimer = setInterval(tick, tickMs);
    tickTimer.unref?.();
  }

  /** When stored briefs were last looked through. */
  let sweptAt = 0;

  /** At start and once an hour: briefs that are too old go (handoff/store.ts). */
  function sweepStored(t: number): void {
    sweptAt = t;
    try {
      const n = sweepBriefs(dataDir, t, transfers.filter((x) => x.briefPath).map((x) => ({ name: path.basename(x.briefPath!), active: isActive(x), endedAt: x.info.updatedAt })));
      if (n) log('info', 'old briefs deleted', { n });
    } catch (err) {
      log('warn', 'briefs not looked through', errText(err));
    }
  }

  /** The button in the settings: every stored brief goes, also that of a move that still waits for the user. */
  function deleteAllBriefs(): void {
    // the program that is being started right now is about to read its brief
    if ([...executing].some((id) => transfers.find((x) => x.info.id === id)?.briefPath)) throw new Error('briefs.busy');
    const { deleted, left } = deleteBriefs(dataDir);
    onDemand.clear();
    // a stored prompt that names a deleted brief is of no use: the copy button writes a new one
    for (const tr of transfers) if (tr.briefPath && tr.info.prompt) tr.info.prompt = null;
    log('info', 'all briefs deleted', { deleted, left });
    addActivity('briefs', null, null, 'briefs_deleted', { n: deleted });
    if (left) throw new Error('briefs.left');
    addNotice({ id: newId('briefs'), kind: 'info', text: deleted ? 'notice.briefs_deleted' : 'notice.briefs_none', taskId: null, at: now(), params: { n: deleted } });
  }

  async function stop(atOnce = false): Promise<void> {
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = null;
    started = false;
    providersReady = false;
    await Promise.all(
      slots.map(async (s) => {
        if (!s.provider) return;
        try { await withTimeout(Promise.resolve().then(() => s.provider!.stop(atOnce)), 5000, `${s.id} stop`); } catch (err) { log('warn', `provider ${s.id} stop failed`, errText(err)); }
      }),
    );
    if (saveTimer) clearTimeout(saveTimer);
    if (emitTimer) clearTimeout(emitTimer);
    if (countTimer) clearTimeout(countTimer);
    saveTimer = emitTimer = countTimer = null;
    saveNow();
  }

  async function dispatch(action: UiAction): Promise<ActionReply | void> {
    let reply: ActionReply | undefined;
    try {
      switch (action.type) {
        case 'refresh': {
          const targets = action.accountId ? [slotFor(action.accountId, getState())].filter(Boolean) as Slot[] : slots;
          await Promise.all(targets.map(async (s) => { if (s.provider) await s.provider.refresh(action.accountId); }));
          break;
        }
        case 'settings.patch':
          settings = mergeSettings(settings, action.patch);
          saveSettings();
          break;
        case 'transfer.request':
          requestTransfer(action.taskId, action.toAccountId, action.method, typeof action.fromAccountId === 'string' && action.fromAccountId ? action.fromAccountId : undefined);
          break;
        case 'transfer.cancel': {
          const tr = transfers.find((x) => x.info.id === action.transferId);
          if (tr && cancelTransfer(tr, now())) {
            removeNotices((n) => n.id.endsWith(`:${tr.info.id}`));
            addActivity('transfer', tr.info.fromAccountId, tr.info.taskId, 'transfer_cancelled', { task: shortTitle(tr.taskTitle) });
          }
          break;
        }
        case 'transfer.confirm': {
          const tr = transfers.find((x) => x.info.id === action.transferId);
          if (tr && (tr.info.state === 'pending' || tr.info.state === 'countdown')) {
            if (workOn(getState(), tr.info.taskId) === 'running') {
              cancelTransfer(tr, now());
              tr.info.detail = 'transfer.task_running';
              removeNotices((n) => askedTransfer(n.id) === tr.info.id || n.id === `transfer:${tr.info.id}`);
              addActivity('transfer', tr.info.fromAccountId, tr.info.taskId, 'transfer_cancelled', { task: shortTitle(tr.taskTitle), detail: 'transfer.task_running' });
              throw new Error('transfer.task_running');
            }
          }
          if (tr && confirmTransfer(tr, now())) {
            tr.confirmedAt = now();
            // the yes counts for the company that the question named
            if (tr.askCompany && action.consent === tr.askCompany) {
              agreed[tr.askCompany] = now();
              addActivity('transfer', tr.info.toAccountId, null, 'company_agreed', { company: COMPANY[tr.askCompany] });
              delete tr.askCompany;
            }
            removeNotices((n) => askedTransfer(n.id) === tr.info.id);
            await executeTransfer(tr.info.id);
          }
          break;
        }
        case 'seat.connect': {
          const slot = slotFor(action.accountId, getState());
          if (!slot?.provider) throw new Error('transfer.unknown_account');
          await slot.provider.connectSeat(action.accountId);
          addActivity('seat', action.accountId, null, 'seat_connect', { account: labelOf(getState(), action.accountId) });
          break;
        }
        case 'account.open': {
          const slot = slotFor(action.accountId, getState());
          if (!slot?.provider) throw new Error('transfer.unknown_account');
          await slot.provider.openAccount(action.accountId);
          break;
        }
        case 'task.open': {
          const state = getState();
          // the copy of the account the click came from (else the first account that lists it)
          const found = action.accountId ? findTask(state, action.taskId, action.accountId) : holdersOf(state, action.taskId)[0] ?? null;
          if (!found) throw new Error('transfer.task_missing');
          const slot = slotFor(found.account.id, state);
          if (!slot?.provider) throw new Error('transfer.unknown_account');
          if (slot.provider.openTaskOf) await slot.provider.openTaskOf(found.account.id, action.taskId);
          else await slot.provider.openTask(action.taskId);
          break;
        }
        case 'notice.dismiss': {
          const n = notices.find((x) => x.id === action.id);
          const asked = n ? askedTransfer(n.id) : null;
          if (asked) {
            const tr = transfers.find((x) => x.info.id === asked);
            if (tr && cancelTransfer(tr, now())) addActivity('transfer', tr.info.fromAccountId, tr.info.taskId, 'transfer_cancelled', { task: shortTitle(tr.taskTitle) });
          }
          // dismissing the awaiting notice of a desktop hand-over finishes it (done)
          // (also when that notice is already gone, e.g. evicted by the 50-notice cap)
          if (typeof action.id === 'string' && action.id.startsWith('awaiting:')) {
            const tr = transfers.find((x) => x.info.id === action.id.slice('awaiting:'.length));
            if (tr && tr.info.state === 'awaiting_user') settleAwaiting(tr, 'transfer.opened_app', getState(), now());
          }
          removeNotices((x) => x.id === action.id);
          break;
        }
        // bound to the transfer, not to its notice (they work after the notice was evicted)
        case 'transfer.sent': {
          const tr = transfers.find((x) => x.info.id === action.transferId);
          if (tr && tr.info.state === 'awaiting_user') settleAwaiting(tr, isDraftRecord(tr) ? 'transfer.draft_marked_sent' : 'transfer.opened_app', getState(), now());
          break;
        }
        case 'transfer.skip': {
          const tr = transfers.find((x) => x.info.id === action.transferId);
          if (tr && tr.info.state === 'awaiting_user' && isDraftRecord(tr)) dropDraft(tr, getState(), now());
          break;
        }
        case 'account.add':
          await addAccount(action.provider, action.label);
          break;
        case 'account.remove':
          await removeAccount(action.accountId);
          break;
        case 'account.disconnect':
          await disconnectAccount(action.accountId);
          break;
        case 'tasks.continue':
          flow.continueMarked(action.accountId, Array.isArray(action.taskIds) ? action.taskIds.filter((x) => typeof x === 'string') : []);
          break;
        case 'continue.check':
        case 'continue.enable':
        case 'continue.disable':
        case 'continue.repair':
        case 'continue.pause':
        case 'continue.bypass':
          await continueAction(continueSide(), action);
          break;
        case 'continue.test':
          if (CHANNEL !== 'test') throw new Error('continue.not_supported');
          await flow.tryOut(action.accountId, action.taskId);
          break;
        case 'briefs.delete':
          deleteAllBriefs();
          break;
        case 'seat.settings': {
          const slot = slotFor(action.accountId, getState());
          if (!slot?.provider?.chooseSettings) throw new Error('transfer.unknown_account');
          await slot.provider.chooseSettings(action.accountId, action.use);
          removeNotices((n) => n.id.startsWith(`seat-settings:${action.accountId}:`));
          addActivity('seat', action.accountId, null, action.use === 'main' ? 'seat_settings_main' : 'seat_settings_own', { account: labelOf(getState(), action.accountId) });
          break;
        }
        case 'task.copy_prompt':
          // answers the prompt (or an error key); the row shows the result, so no error notice
          reply = await copyPrompt(String(action.taskId), String(action.accountId));
          break;
        default:
          log('warn', 'unknown action', { type: (action as { type?: unknown }).type });
      }
    } catch (err) {
      const detail = errText(err);
      log('warn', `action ${action.type} failed`, detail);
      // the error param is always an i18n key; what is no key stays in the log
      const general = ACCOUNT_ERROR_GENERAL[action.type];
      const error = general ? (ACCOUNT_ERROR_KEYS.has(detail) ? detail : general) : isTextKey(detail) ? detail : 'action.failed';
      if (action.type === 'task.copy_prompt') reply = { error: 'copy.failed' };
      else addNotice({ id: newId('err'), kind: 'error', text: 'notice.action_failed', taskId: null, at: now(), params: { action: action.type, error } });
    }
    scheduleSave();
    markDirty();
    runRules();
    return reply;
  }

  return {
    start,
    stop,
    getState,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispatch,
  };
}
