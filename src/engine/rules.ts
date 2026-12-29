// Rules + transfer queue. Pure functions with an injected clock:
// no I/O here, the engine persists what these functions decide.
import type {
  AccountState,
  ProviderId,
  Settings,
  TaskState,
  TransferInfo,
  TransferMethod,
  TransferState,
} from '../shared/contract.ts';
import { accountEnabled, accountHidden, accountIsTarget } from './settings.ts';

/** A hidden account is never a source of the rules (no limit / threshold notices, no automatic moves). */
export function canBeSource(settings: Settings, acc: AccountState): boolean {
  return accountEnabled(settings, acc.id) && !accountHidden(settings, acc.id) && acc.pending !== true;
}

/**
 * Hidden and pending accounts are never a target (rules or manual), nor is one the user did not allow
 * moves to. Enabled is checked by the rules only.
 */
export function canBeTarget(settings: Settings, acc: AccountState): boolean {
  return couldBeTarget(settings, acc) && accountIsTarget(settings, acc.id);
}

/** `canBeTarget` but for the user's permission. */
export function couldBeTarget(settings: Settings, acc: AccountState): boolean {
  return !accountHidden(settings, acc.id) && acc.pending !== true;
}

export interface TransferRecord {
  /**
   * One draft at a time per target app; only an explicit acknowledgement releases it. Also
   * the send detection (Codex desktop) and the actions `transfer.sent` / `transfer.skip` release it.
   */
  draftTarget?: boolean;
  /** first time this transfer had to wait behind another draft to the same target (records of older versions have only the detail `transfer.codex_queued`) */
  queuedAt?: number;
  /** last reminder notice of this waiting draft (`remind:<id>`) */
  remindedAt?: number;
  /**
   * a Codex app draft that ended `cancelled` (skipped, or its stored prompt was copied from the row
   * later) is still watched for its send until this time; seen as sent = done / `transfer.draft_sent`
   */
  sentWatchUntil?: number;
  /** the user confirmed this move (transfer.confirm): a superseded limit stop no longer drops it */
  confirmedAt?: number;
  info: TransferInfo;
  createdAt: number;
  /** errorAt of the limit event this transfer belongs to (null for manual moves). */
  limitAt: number | null;
  taskTitle: string;
  briefPath: string | null;
  /** the question before the first move to this company is open: nothing is written or opened before a yes that names it */
  askCompany?: ProviderId;
  /** when the provider answered `running` (a window opened); done OPENED_DONE_MS later */
  openedAt?: number;
  /**
   * when the provider accepted the hand-over (`running` or `awaiting_user`). Records of older
   * versions lack it: a stuck `awaiting_user` without it settles on the first rules pass.
   */
  handedAt?: number;
  /** AI-Shift rang for the conversation and waits for what comes of it; the state is `running` (continueFlow.ts) */
  auto?: true;
  /** ... it was not started: AI-Shift tries again while the user is away. `inFlight` = a try that has no end yet */
  retry?: { until: number; nextAt: number; attempts: number; inFlight: { startedAt: number } | null };
}

/** The repeat guard of one (task, source account) after a successful hand-over. */
export interface RepeatEntry {
  at: number;     // hand-over time
  until: number;  // limit events of this task on this account with limit.at < until are repeats
}

export interface RulesMemory {
  /** `${taskId}@${limitAt}` -> time the limit event was turned into a transfer. Survives restarts. */
  handled: Record<string, number>;
  /** Notice ids raised once already (threshold per window per reset period, no-target per event, ...). */
  raised: Record<string, number>;
  /** `${accountId}|${taskId}` -> repeat guard after a hand-over from that account. Pruned by `until`. */
  repeats?: Record<string, RepeatEntry>;
}

export interface RuleNotice {
  id: string;
  kind: 'limit' | 'threshold' | 'transfer' | 'error' | 'info';
  text: string;
  taskId: string | null;
  at: number;
  params?: Record<string, string | number | null>;
}

export interface RulesInput {
  now: number;
  settings: Settings;
  accounts: AccountState[];     // health already derived by the engine
  transfers: TransferRecord[];
  memory: RulesMemory;
  newId: () => string;
}

export interface RulesResult {
  create: TransferRecord[];
  /** keys to record in memory.handled for the created transfers */
  handledKeys: string[];
  /** ids of countdown transfers whose countdown is over */
  due: string[];
  raise: RuleNotice[];
}

export const ACTIVE_STATES: readonly TransferState[] = ['pending', 'countdown', 'running', 'awaiting_user'];
export const SUCCESS_STATES: readonly TransferState[] = ['running', 'awaiting_user', 'done'];

export function limitKey(taskId: string, limitAt: number): string {
  return `${taskId}@${limitAt}`;
}

/**
 * A task is (account, task id). After a desktop hand-over the same conversation id is
 * listed under the source AND the target account, so every match uses both.
 */
export function taskKey(accountId: string, taskId: string): string {
  return `${accountId}|${taskId}`;
}

/** Repeat window when the source's block end is unknown at hand-over time. */
export const REPEAT_FALLBACK_MS = 5 * 3600_000;
/** An `awaiting_user` hand-over counts as done after this at the latest. */
export const AWAITING_DONE_MS = 30 * 60_000;
/** A turn stamp this close to the hand-over belongs to the hand-over. */
const TURN_SLACK_MS = 5000;

/**
 * The repeat guard: after a successful hand-over of a task from account A, limit events of that
 * task ON A are repeats until A's block ends (`blockedUntil` at hand-over time, else + 5 h).
 */
export function rememberHandover(memory: RulesMemory, accountId: string, taskId: string, at: number, blockedUntil: number | null): void {
  const until = blockedUntil !== null && blockedUntil > at ? blockedUntil : at + REPEAT_FALLBACK_MS;
  if (!memory.repeats) memory.repeats = {};
  const k = taskKey(accountId, taskId);
  const prev = memory.repeats[k];
  memory.repeats[k] = { at, until: prev && prev.until > until ? prev.until : until };
}

/** This limit event of `task` on `accountId` repeats one whose conversation was already handed over. */
export function isRepeatLimit(memory: RulesMemory, accountId: string, task: Pick<TaskState, 'id' | 'limit'>): boolean {
  const r = memory.repeats?.[taskKey(accountId, task.id)];
  return !!(r && task.limit && task.limit.at < r.until);
}

/** Did the conversation go on since the hand-over? `lastTurnAt` = its newest turn, by the stamps of its app. */
export const wentOn = (tr: TransferRecord, lastTurnAt: number | null): boolean => lastTurnAt !== null && lastTurnAt > (tr.handedAt ?? tr.createdAt) + TURN_SLACK_MS;

/**
 * Why an `awaiting_user` hand-over is finished now, or null while it still waits.
 * - the target account's copy of the conversation runs, with a turn after the hand-over (the user sent the prompt
 *   there): `transfer.taken_over`. Running alone says nothing: the list also says it for a while when the app only
 *   opened the conversation. `lastTurn` undefined = this provider has no turn stamps, and the list has to do
 * - 30 min passed since the hand-over: `transfer.opened_app`
 * - a record of an older version (no `handedAt`): `transfer.opened_app` at once
 * (dismissing its awaiting notice is handled by the engine, also `transfer.opened_app`.)
 */
export function awaitingSettle(tr: TransferRecord, accounts: AccountState[], now: number, lastTurn?: number | null): string | null {
  if (tr.info.state !== 'awaiting_user') return null;
  if (tr.handedAt === undefined) return 'transfer.opened_app';
  if (tr.retry?.inFlight) return null; // AI-Shift starts it right now: continueFlow.ts says how that ended
  if (tr.info.notStarted) return null; // AI-Shift was to start it and did not: the card says why until a turn follows (continueFlow.ts)
  const copy = accounts.find((a) => a.id === tr.info.toAccountId)?.tasks.find((x) => x.id === tr.info.taskId);
  if (copy?.status === 'running' && (lastTurn === undefined || wentOn(tr, lastTurn))) return 'transfer.taken_over';
  if (tr.draftTarget) return null;
  if (now - tr.handedAt >= AWAITING_DONE_MS) return 'transfer.opened_app';
  return null;
}

export function isActive(t: TransferRecord): boolean {
  return ACTIVE_STATES.includes(t.info.state);
}

// ---- the draft queue ----------------------------------------------------------------------------

/** First reminder of a draft that waits for the user; it repeats every DRAFT_REMIND_EVERY_MS while the draft waits. */
export const DRAFT_REMIND_FIRST_MS = 5 * 60_000;
export const DRAFT_REMIND_EVERY_MS = 30 * 60_000;
/** A prefilled Claude draft holds back further tries of the automatic continue in its profile only this long. */
export const CLAUDE_DRAFT_GATE_MS = 2 * 3600_000;
/** How long a skipped Codex draft is still watched for its send (prompt-history of the app). */
export const DRAFT_SKIP_WATCH_MS = 2 * 3600_000;

/**
 * A draft that nobody sent for this long ends its move and those that wait behind it: nothing waits for ever, and its
 * brief is deleted like any other (handoff/store.ts).
 */
export const DRAFT_KEEP_MS = 7 * 24 * 3600_000;

/** Details of a hand-over that is a prefilled draft in the target app (also on records of older versions, which lack `draftTarget`). */
const DRAFT_DETAILS: readonly string[] = ['handoff.codex_prefilled', 'transfer.awaiting_codex', 'handoff.claude_prefilled'];

/** This record is (or, while awaiting, behaves as) a draft in a target app's single composer. */
export function isDraftRecord(tr: TransferRecord): boolean {
  return tr.draftTarget === true || (tr.info.state === 'awaiting_user' && DRAFT_DETAILS.includes(tr.info.detail ?? ''));
}

/** The transfer waited (or waits) behind another draft to the same target. */
export function wasQueued(tr: TransferRecord): boolean {
  return tr.queuedAt !== undefined || tr.info.detail === 'transfer.codex_queued';
}

/** Queued now = still a countdown that had to wait. */
export function isQueued(tr: TransferRecord): boolean {
  return tr.info.state === 'countdown' && wasQueued(tr);
}

/** FIFO order of the draft queue: creation time, then id. */
export function queueBefore(a: TransferRecord, b: TransferRecord): boolean {
  return a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.info.id < b.info.id);
}

function surfaceReady(acc: AccountState, kinds: string[]): boolean {
  return acc.surfaces.some((s) => s.ready && kinds.includes(s.kind));
}

/** The method a target account can receive a task with, or null. */
export function readyMethod(acc: AccountState, settings: Settings, requested?: TransferMethod): TransferMethod | null {
  if (acc.provider === 'codex') {
    if (requested && requested !== 'codex_brief') return null;
    return surfaceReady(acc, ['codex_app', 'codex_cli']) ? 'codex_brief' : null;
  }
  if (requested === 'codex_brief') return null;
  const preferred = requested ?? settings.transfer.claudeMethod;
  const order: TransferMethod[] = requested
    ? [requested]
    : [preferred, preferred === 'claude_desktop' ? 'claude_cli' : 'claude_desktop'];
  for (const m of order) if (surfaceReady(acc, [m])) return m;
  return null;
}

/** Is this the way the user chose for Claude accounts, or a stand-in for it (readyMethod)? In a terminal the work goes on by itself. */
export function asChosen(method: TransferMethod, settings: Settings): boolean {
  return method === 'codex_brief' || method === settings.transfer.claudeMethod;
}

/** The transfer a notice asks about (`ask:<id>`; asked again: `ask-<time>:<id>`; before the first move to a company: `consent-<time>:<id>`), or null. */
export function askedTransfer(noticeId: string): string | null {
  return /^(?:ask|consent)(?:-\d+)?:(.+)$/.exec(noticeId)?.[1] ?? null;
}

/** The notices of a limit stop that nothing is offered for: only told, no account can take it, or none is allowed to. */
export function isStopNotice(id: string): boolean {
  return /^(limit|notarget|allow):/.test(id);
}

export type TargetChoice =
  | { ok: true; accountId: string; method: TransferMethod }
  | { ok: false; earliestReset: number | null };

/** The source's provider: from the account list, else the id prefix (`claude:` / `codex:`), else null. */
function sourceProvider(accounts: AccountState[], sourceAccountId: string): ProviderId | null {
  const src = accounts.find((a) => a.id === sourceAccountId);
  if (src) return src.provider;
  const prefix = sourceAccountId.split(':')[0];
  return prefix === 'claude' || prefix === 'codex' ? prefix : null;
}

/**
 * The provider rule: a stable partition of `ordered`, accounts of the source's provider first
 * (Claude to Claude, Codex to Codex), then the others. Each group keeps its own order.
 */
export function sameProviderFirst<A extends { provider: ProviderId }>(ordered: A[], provider: ProviderId | null): A[] {
  if (provider === null) return ordered;
  return [...ordered.filter((a) => a.provider === provider), ...ordered.filter((a) => a.provider !== provider)];
}

/**
 * First account that is enabled, not the source, not exhausted and ready. Candidates: `order`
 * (then the rest), with the source's provider first, so another provider is used only
 * when no account of the same provider can take the task. `allowed` = may this account be a target at all.
 */
export function selectTarget(
  settings: Settings,
  accounts: AccountState[],
  sourceAccountId: string,
  requested?: TransferMethod,
  allowed: (settings: Settings, acc: AccountState) => boolean = canBeTarget,
): TargetChoice {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const inOrder: AccountState[] = [];
  for (const id of settings.transfer.order) {
    const a = byId.get(id);
    if (a && !inOrder.includes(a)) inOrder.push(a);
  }
  for (const a of accounts) if (!inOrder.includes(a)) inOrder.push(a);
  const ordered = sameProviderFirst(inOrder, sourceProvider(accounts, sourceAccountId));

  let earliestReset: number | null = null;
  for (const a of ordered) {
    if (a.id === sourceAccountId) continue;
    if (!accountEnabled(settings, a.id) || !allowed(settings, a)) continue;
    if (a.health === 'exhausted') {
      if (a.blockedUntil !== null && (earliestReset === null || a.blockedUntil < earliestReset)) earliestReset = a.blockedUntil;
      continue;
    }
    const m = readyMethod(a, settings, requested);
    if (m) return { ok: true, accountId: a.id, method: m };
  }
  return { ok: false, earliestReset };
}

function thresholdPeriod(resetsAt: number | null, windowMinutes: number | null, now: number): string {
  if (resetsAt !== null) return String(resetsAt);
  const len = (windowMinutes ?? 7 * 24 * 60) * 60_000;
  return `p${Math.floor(now / len)}`;
}

/** One evaluation pass: limit triggers, countdowns that are due, threshold notices. */
export function evaluate(input: RulesInput): RulesResult {
  const { now, settings, accounts, transfers, memory } = input;
  const res: RulesResult = { create: [], handledKeys: [], due: [], raise: [] };
  const t = settings.transfer;
  // an active transfer blocks a new one of the same (source account, task) only
  const activeTasks = new Set(transfers.filter(isActive).map((x) => taskKey(x.info.fromAccountId, x.info.taskId)));
  const raised = (id: string) => memory.raised[id] !== undefined || res.raise.some((n) => n.id === id);

  // 1. limit trigger. With "only tell me", or while automatic moves are paused, the stop is told and nothing is offered.
  const tellOnly = !t.enabled || t.onLimit === 'off';
  {
    for (const acc of accounts) {
      if (!canBeSource(settings, acc)) continue;
      for (const task of acc.tasks) {
        if (task.transferable === false) continue;
        if (task.status !== 'limit_stopped' || !task.limit) continue;
        // a fresh /usage reading after the stop shows the limit lifted: nothing to move (not handled,
        // so the same event still counts if a later reading shows the window exhausted again)
        if (task.limit.supersededAt !== undefined) continue;
        const key = limitKey(task.id, task.limit.at);
        if (memory.handled[key] !== undefined || res.handledKeys.includes(key)) continue;
        // the conversation already went from this account to another one: silently handled
        if (isRepeatLimit(memory, acc.id, task)) { res.handledKeys.push(key); continue; }
        if (now - task.limit.at > t.freshnessMin * 60_000) continue;
        if (task.limit.at > now + 60_000) continue; // clock skew guard
        if (activeTasks.has(taskKey(acc.id, task.id))) continue;
        const stop = { task: task.title, account: acc.label, accountId: acc.id };
        const others = accounts.some((a) => a.id !== acc.id && couldBeTarget(settings, a));
        if (tellOnly || !others) {
          const id = `limit:${key}`;
          if (!raised(id)) {
            res.raise.push({ id, kind: 'limit', text: 'notice.limit_tell', taskId: task.id, at: now, params: { ...stop, reset: task.limit.resetsAt ?? acc.blockedUntil } });
          }
          continue; // not handled: an account added, or a choice changed, inside the freshness window still counts
        }
        const target = selectTarget(settings, accounts, acc.id);
        if (!target.ok) {
          // an account that could take the conversation, had the user allowed moves to it
          const waiting = selectTarget(settings, accounts, acc.id, undefined, couldBeTarget);
          const id = waiting.ok ? `allow:${key}` : `notarget:${key}`;
          if (!raised(id)) {
            const to = waiting.ok ? accounts.find((a) => a.id === waiting.accountId) : undefined;
            res.raise.push(to
              ? { id, kind: 'limit', text: 'notice.limit_not_allowed', taskId: task.id, at: now, params: { ...stop, to: to.label, toId: to.id } }
              : { id, kind: 'limit', text: 'notice.limit_no_target', taskId: task.id, at: now, params: { ...stop, reset: target.earliestReset } });
          }
          continue; // not handled: a target that is available again inside the freshness window still gets it
        }
        // automatic only in the way the user chose: a terminal window in place of the app is offered, not opened
        const auto = t.onLimit === 'auto' && asChosen(target.method, settings);
        const info: TransferInfo = {
          id: input.newId(),
          taskId: task.id,
          fromAccountId: acc.id,
          toAccountId: target.accountId,
          method: target.method,
          state: auto ? 'countdown' : 'pending',
          trigger: 'limit',
          startsAt: auto ? now + t.countdownSec * 1000 : null,
          updatedAt: now,
          detail: auto ? 'transfer.countdown' : 'transfer.awaiting_confirm',
        };
        res.create.push({ info, createdAt: now, limitAt: task.limit.at, taskTitle: task.title, briefPath: null });
        res.handledKeys.push(key);
        activeTasks.add(taskKey(acc.id, task.id));
        const to = accounts.find((a) => a.id === target.accountId)?.label ?? target.accountId;
        // notices carry the source account (accountId) so the UI resolves the right copy
        res.raise.push(
          auto
            ? { id: `transfer:${info.id}`, kind: 'transfer', text: 'notice.transfer_countdown', taskId: task.id, at: now, params: { task: task.title, account: acc.label, accountId: acc.id, to, startsAt: info.startsAt, transferId: info.id } }
            : { id: `ask:${info.id}`, kind: 'limit', text: 'notice.limit', taskId: task.id, at: now, params: { task: task.title, account: acc.label, accountId: acc.id, to, transferId: info.id } },
        );
      }
    }
  }

  // 2. countdowns that are over
  for (const tr of [...transfers, ...res.create]) {
    if (tr.info.state === 'countdown' && tr.info.startsAt !== null && tr.info.startsAt <= now) res.due.push(tr.info.id);
  }

  // 3. threshold notices: never a move, one notice per window per reset period
  if (t.thresholdPercent !== null) {
    for (const acc of accounts) {
      if (!canBeSource(settings, acc)) continue;
      for (const w of acc.usage.windows) {
        if (w.usedPercent === null || w.usedPercent < t.thresholdPercent) continue;
        if (w.resetsAt !== null && w.resetsAt <= now) continue;
        if (w.exhausted || w.usedPercent >= 100) continue; // that is a limit, not a threshold
        const id = `threshold:${acc.id}:${w.id}:${thresholdPeriod(w.resetsAt, w.windowMinutes, now)}`;
        if (raised(id)) continue;
        res.raise.push({
          id,
          kind: 'threshold',
          text: 'notice.threshold',
          taskId: null,
          at: now,
          params: { accountId: acc.id, account: acc.label, windowId: w.id, window: w.kind, model: w.model, percent: Math.round(w.usedPercent), resetsAt: w.resetsAt },
        });
      }
    }
  }
  return res;
}

// ---- state transitions --------------------------------------------------------------------

export function cancelTransfer(tr: TransferRecord, now: number): boolean {
  if (!(tr.info.state === 'pending' || tr.info.state === 'countdown' || tr.info.state === 'awaiting_user')) return false;
  tr.info.state = 'cancelled';
  tr.info.updatedAt = now;
  tr.info.detail = 'transfer.cancelled';
  return true;
}

/** Confirm = run now. A pending (ask) or counting-down transfer can be confirmed. */
export function confirmTransfer(tr: TransferRecord, now: number): boolean {
  if (tr.info.state !== 'pending' && tr.info.state !== 'countdown') return false;
  tr.info.state = 'countdown';
  tr.info.startsAt = now;
  tr.info.detail = 'transfer.starting';
  tr.info.updatedAt = now;
  return true;
}

export function applyHandoffResult(
  tr: TransferRecord,
  result: { state: 'running' | 'awaiting_user' | 'failed'; detail: string | null; prompt?: string | null; originFolder?: string | null },
  now: number,
): void {
  tr.info.state = result.state;
  tr.info.detail = result.detail;
  if (result.prompt !== undefined) tr.info.prompt = result.prompt;
  if (result.originFolder !== undefined) tr.info.originFolder = result.originFolder;
  tr.info.updatedAt = now;
  tr.info.startsAt = null;
}

export function finishTransfer(tr: TransferRecord, state: 'done' | 'failed', detail: string | null, now: number): void {
  tr.info.state = state;
  tr.info.detail = detail;
  tr.info.updatedAt = now;
}

/**
 * The transfer to show on a task: the active one, else the newest finished one that is
 * not older than the task's current limit event (unless that event is a repeat).
 * Only transfers FROM this copy's account (task id AND fromAccountId).
 */
export function transferForTask(task: TaskState, transfers: TransferRecord[], memory?: RulesMemory): TransferRecord | null {
  let best: TransferRecord | null = null;
  const repeat = memory ? isRepeatLimit(memory, task.accountId, task) : false;
  for (const tr of transfers) {
    if (tr.info.taskId !== task.id || tr.info.fromAccountId !== task.accountId) continue;
    if (isActive(tr)) return tr;
    if (task.limit && tr.createdAt < task.limit.at && !repeat) continue;
    if (!best || tr.createdAt > best.createdAt) best = tr;
  }
  return best;
}

/** Source task shows `moved` after a successful hand-over, until it runs again. */
export function movedStatus(task: TaskState, tr: TransferRecord | null): boolean {
  if (!tr || task.status === 'running') return false;
  if (!SUCCESS_STATES.includes(tr.info.state)) return false;
  if (tr.info.fromAccountId !== task.accountId) return false;
  return task.lastActivityAt <= tr.createdAt + 5 * 60_000 || task.status === 'limit_stopped';
}

/** Drop old finished transfers and old memory entries. */
export function pruneRecords(transfers: TransferRecord[], memory: RulesMemory, now: number): TransferRecord[] {
  const KEEP_MS = 3 * 24 * 3600_000;
  const MEM_MS = 45 * 24 * 3600_000;
  for (const m of [memory.handled, memory.raised]) {
    for (const [k, at] of Object.entries(m)) if (now - at > MEM_MS) delete m[k];
  }
  // a repeat guard is needed until the source's block ends, not longer
  if (memory.repeats) for (const [k, r] of Object.entries(memory.repeats)) if (!r || !(r.until > now)) delete memory.repeats[k];
  const kept = transfers.filter((t) => isActive(t) || now - t.info.updatedAt < KEEP_MS);
  return kept.slice(-100);
}

/**
 * The ONE rule for "the latest stored prompt" (engine and mock): the newest by creation time,
 * ties by the larger id. `created` = the record's createdAt (the mock, which has none, passes updatedAt).
 */
export function latestByCreation<T>(items: T[], created: (x: T) => number, id: (x: T) => string): T | undefined {
  let best: T | undefined;
  for (const x of items) {
    if (!best || created(x) > created(best) || (created(x) === created(best) && id(x) > id(best))) best = x;
  }
  return best;
}
