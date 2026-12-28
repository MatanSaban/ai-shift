// Pure formatting and derivation helpers (no DOM), unit-tested under node --test.
import type { AccountState, AppState, Health, Settings, TaskState, TransferInfo, UsageWindow } from '../shared/contract.ts';
import { COMPANY } from '../shared/company.ts';
import type { Key, T } from './i18n.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function clock(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Whole calendar days between two instants in local time (DST safe). */
export function calendarDays(from: number, to: number): number {
  return Math.round((startOfDay(to) - startOfDay(from)) / DAY);
}

/**
 * Reset time in friendly words.
 * - under an hour: "בעוד 25 דק׳"
 * - under 10 hours: "בעוד 3 ש׳"
 * - later today / tomorrow: "מתאפס היום 18:00" / "מתאפס מחר 09:00"
 * - within the week: "מתאפס ביום ב׳ 18:00"
 */
export function resetText(t: T, resetsAt: number | null, now: number): string {
  if (resetsAt === null) return t('reset.unknown');
  const left = resetsAt - now;
  if (left <= 30_000) return t('reset.soon');
  if (left < HOUR) return t('reset.in_min', { n: Math.max(1, Math.ceil(left / MIN)) });
  if (left < 10 * HOUR) return t('reset.in_hours', { n: Math.round(left / HOUR) });
  const days = calendarDays(now, resetsAt);
  const time = clock(resetsAt);
  if (days === 0) return t('reset.at_today', { time });
  if (days === 1) return t('reset.at_tomorrow', { time });
  const dow = new Date(resetsAt).getDay() as 0 | 1 | 2 | 3 | 4 | 5 | 6;
  return t('reset.at_day', { day: t(`day.${dow}`), time });
}

/** Short reset for a chip: relative under 10 h, else day + time. */
export function resetShort(t: T, resetsAt: number | null, now: number): string {
  if (resetsAt === null) return '';
  const left = resetsAt - now;
  if (left < 10 * HOUR) return resetText(t, resetsAt, now);
  const days = calendarDays(now, resetsAt);
  const time = clock(resetsAt);
  if (days === 0) return t('reset.at_today', { time });
  if (days === 1) return t('reset.at_tomorrow', { time });
  const dow = new Date(resetsAt).getDay() as 0 | 1 | 2 | 3 | 4 | 5 | 6;
  return t('reset.at_day', { day: t(`day.${dow}`), time });
}

export function agoText(t: T, at: number | null, now: number): string {
  if (at === null) return '';
  const d = Math.max(0, now - at);
  if (d < MIN) return t('ago.now');
  if (d < HOUR) return t('ago.min', { n: Math.floor(d / MIN) });
  if (d < DAY) return t('ago.hours', { n: Math.floor(d / HOUR) });
  const days = calendarDays(at, now);
  if (days <= 1) return t('ago.day');
  return t('ago.days', { n: days });
}

export function freshText(t: T, at: number | null, now: number): string {
  if (at === null) return t('fresh.never');
  return t('fresh.updated', { ago: agoText(t, at, now) });
}

/** A future moment as a short stamp: "18:00", "מחר 18:00", "ב׳ 18:00". */
export function untilText(t: T, at: number, now: number): string {
  const days = calendarDays(now, at);
  if (days <= 0) return clock(at);
  if (days === 1) return `${t('day.tomorrow')} ${clock(at)}`;
  const dow = new Date(at).getDay() as 0 | 1 | 2 | 3 | 4 | 5 | 6;
  return `${t(`day.short.${dow}`)} ${clock(at)}`;
}

/** Time of day for activity rows: "14:02", or "אתמול 14:02" / "ב׳ 14:02". */
export function stampText(t: T, at: number, now: number): string {
  const days = calendarDays(at, now);
  if (days === 0) return clock(at);
  if (days === 1) return `${t('ago.day')} ${clock(at)}`;
  const dow = new Date(at).getDay() as 0 | 1 | 2 | 3 | 4 | 5 | 6;
  return `${t(`day.short.${dow}`)} ${clock(at)}`;
}

export function durationLabel(t: T, minutes: number): string {
  if (minutes % 1440 === 0) return t('window.days', { n: minutes / 1440 });
  if (minutes % 60 === 0) return t('window.hours', { n: minutes / 60 });
  return t('window.minutes', { n: minutes });
}

export function windowLabel(t: T, w: UsageWindow): string {
  const mins = w.windowMinutes;
  const isWeek = mins === 10080;
  if (w.kind === 'weekly' || (w.kind !== 'weekly_model' && isWeek)) return w.model ? t('window.weekly_model', { model: w.model }) : t('window.weekly');
  if (w.kind === 'weekly_model') return t('window.weekly_model', { model: w.model ?? '' });
  if (w.kind === 'session' && mins !== null && mins % 60 === 0) {
    return w.model ? t('window.session_model', { h: mins / 60, model: w.model }) : t('window.session', { h: mins / 60 });
  }
  if (mins !== null) return t('window.other', { m: durationLabel(t, mins) });
  return w.id;
}

/** Health of a single percent value (warn from 75 %). */
export function percentHealth(p: number | null, exhausted = false): Health {
  if (exhausted || (p !== null && p >= 100)) return 'exhausted';
  if (p === null) return 'unknown';
  return p >= 75 ? 'warn' : 'ok';
}

/** The window that limits the account most: exhausted first, then highest percent, then earliest reset. */
export function constrainedWindow(acc: AccountState): UsageWindow | null {
  const ws = acc.usage.windows;
  if (ws.length === 0) return null;
  const score = (w: UsageWindow) => (w.exhausted ? 1000 : (w.usedPercent ?? -1));
  return [...ws].sort((a, b) => {
    const d = score(b) - score(a);
    if (d !== 0) return d;
    return (a.resetsAt ?? Infinity) - (b.resetsAt ?? Infinity);
  })[0];
}

export function formatPercent(p: number | null): string {
  if (p === null) return '-';
  return `${Math.round(Math.max(0, Math.min(100, p)))}%`;
}

export function folderName(cwd: string | null): string {
  if (!cwd) return '';
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}

export function accountLabel(state: AppState, id: string): string {
  const override = state.settings.accounts[id]?.label;
  if (override) return override;
  return state.accounts.find((a) => a.id === id)?.label ?? id;
}

export function accountEnabled(settings: Settings, id: string): boolean {
  return settings.accounts[id]?.enabled ?? true;
}

/** Accounts in the user's order (settings.transfer.order first, then the rest as found). */
export function orderedAccounts(state: AppState): AccountState[] {
  const order = state.settings.transfer.order;
  const idx = (id: string) => {
    const i = order.indexOf(id);
    return i === -1 ? order.length : i;
  };
  return state.accounts
    .map((a, i) => ({ a, i }))
    .sort((x, y) => idx(x.a.id) - idx(y.a.id) || x.i - y.i)
    .map((x) => x.a);
}

/**
 * A task is (account, task id). After a desktop hand-over the same id is listed under the
 * source and the target account, so pass the account when it is known (a transfer's fromAccountId,
 * a notice's params.accountId); without it (older notices) the first account that lists it.
 */
export function findTask(state: AppState, taskId: string | null, accountId?: string | number | null): TaskState | null {
  if (!taskId) return null;
  if (typeof accountId === 'string' && accountId) {
    const own = state.accounts.find((a) => a.id === accountId)?.tasks.find((t) => t.id === taskId);
    if (own) return own;
  }
  for (const a of state.accounts) for (const t of a.tasks) if (t.id === taskId) return t;
  return null;
}

/** The source account a notice names (params.accountId), null for notices of older engines. */
export function noticeSource(n: AppState['notices'][number]): string | null {
  return typeof n.params?.accountId === 'string' ? n.params.accountId : null;
}

/**
 * A notice is about this transfer when it names it (params.transferId), else (not `strict`)
 * when it is about the same task from the same source account (any source for older notices
 * without accountId). The other account's copy of the conversation is another task.
 */
export function aboutTransfer(n: AppState['notices'][number], tr: TransferInfo, strict: boolean): boolean {
  if (n.taskId !== tr.taskId) return false;
  if (typeof n.params?.transferId === 'string') {
    if (n.params.transferId === tr.id) return true;
    if (strict) return false;
  }
  const src = noticeSource(n);
  return src === null || src === tr.fromAccountId;
}

/** An account's settings entry with defaults filled in (entries of older versions have no `hidden` or no `target`). */
export function accountConf(settings: Settings, id: string): Required<Settings['accounts'][string]> {
  const c = settings.accounts[id] as Partial<Settings['accounts'][string]> | undefined;
  return { label: c?.label ?? null, enabled: c?.enabled !== false, hidden: c?.hidden === true, target: c?.target === true };
}

/** settings.accounts[id].hidden: left out of the peek, the bar, the move menu and the rules. */
export function accountHidden(settings: Settings, id: string): boolean {
  return settings.accounts[id]?.hidden === true;
}

/** Accounts shown in the peek and the bar: the user's order, hidden ones left out. Settings lists all of them. */
export function visibleAccounts(state: AppState): AccountState[] {
  return orderedAccounts(state).filter((a) => !accountHidden(state.settings, a.id));
}

/** Automatic name for a new account: "Claude 3", "Codex 2". The number follows how many accounts of that provider exist, skipping names already taken. */
export function suggestAccountName(state: AppState, provider: AccountState['provider']): string {
  const base = provider === 'codex' ? 'Codex' : 'Claude';
  const taken = new Set<string>();
  for (const a of state.accounts) {
    taken.add(a.label.trim().toLowerCase());
    if (a.defaultLabel) taken.add(a.defaultLabel.trim().toLowerCase());
  }
  for (const c of Object.values(state.settings.accounts)) if (c?.label) taken.add(c.label.trim().toLowerCase());
  let n = state.accounts.filter((a) => a.provider === provider).length + 1;
  while (taken.has(`${base} ${n}`.toLowerCase())) n++;
  return `${base} ${n}`;
}

/**
 * The label a rename stores: trimmed, at most `max` characters; empty or equal to
 * the automatic name means "back to the automatic name" (null).
 */
export function renameValue(raw: string, defaultLabel: string, max = 40): string | null {
  const v = raw.trim().slice(0, max).trim();
  if (v === '' || v === defaultLabel.trim()) return null;
  return v;
}

export type BarFit = 'full' | 'compact' | 'scroll';

/** Space kept free on each side of the bar inside the monitor's work area (DIP). */
export const BAR_EDGE = 24;

/**
 * How the chip row fits the work area: full chips when the whole bar fits with
 * BAR_EDGE on each side, else compact chips, and only when even those do not fit,
 * compact chips in a row that scrolls sideways.
 */
export function barFit(workWidth: number, fullBarWidth: number, compactBarWidth: number): BarFit {
  const room = workWidth - 2 * BAR_EDGE;
  if (fullBarWidth <= room) return 'full';
  if (compactBarWidth <= room) return 'compact';
  return 'scroll';
}

/** Peek width: 180 DIP up to five meters, then a little wider per account, at most 300. */
export function peekWidth(count: number): number {
  return Math.max(180, Math.min(300, 20 + count * 30));
}

/**
 * The name of a move's target as the button shows it: with the company, when the conversation would go to another
 * company than the one it is with now ("Codex (OpenAI)").
 */
export function targetName(state: AppState, target: AccountState, from: AccountState['provider'] | null): string {
  const name = accountLabel(state, target.id);
  return from !== null && from !== target.provider ? `${name} (${COMPANY[target.provider]})` : name;
}

/** The provider an account id belongs to, also when the account is not listed any more. */
export function providerOf(state: AppState, accountId: string): AccountState['provider'] | null {
  const found = state.accounts.find((a) => a.id === accountId)?.provider;
  if (found) return found;
  return accountId.startsWith('claude:') ? 'claude' : accountId.startsWith('codex:') ? 'codex' : null;
}

/** Accounts somebody is signed in to. Moves mean something from the second one on. */
export function realAccounts(state: AppState): AccountState[] {
  return state.accounts.filter((a) => !a.pending && !a.id.endsWith(':unavailable'));
}
export function hasSecondAccount(state: AppState): boolean {
  return realAccounts(state).length >= 2;
}

/** Why the bar shows no account, and what to do about it. */
export function emptyBar(state: AppState): { title: Key; body: Key } {
  const of = (k: 'looking' | 'no_code' | 'refused' | 'unreadable' | 'failed' | 'hidden') => ({ title: `bar.empty.${k}` as const, body: `bar.empty.${k}.body` as const });
  if (state.accounts.length > 0) return of('hidden');
  if (!state.found) return of('failed'); // the engine did not start (src/main/engineHost.ts)
  const found = Object.values(state.found);
  if (found.includes('no_code')) return of('no_code');
  if (found.includes('looking')) return of('looking');
  if (found.includes('refused')) return of('refused');
  if (found.includes('unreadable')) return of('unreadable');
  return { title: 'bar.empty.title', body: 'bar.empty.body' };
}

/** Why no account of this provider can be added: its program is not there, or is not started. An i18n key, or null. */
export function cannotAdd(state: AppState, provider: AccountState['provider']): Key | null {
  const codex = provider === 'codex';
  switch (state.found?.[provider]) {
    case 'missing': return codex ? 'codex.not_installed' : 'account.claude_app_missing';
    case 'refused': return 'bar.empty.refused.body';
    case 'unreadable': return codex ? 'codex.refused_unreadable' : 'surface.desktop_unreadable';
    default: return null;
  }
}

/** The user chose moves without a question, and there is an account to move to: only then is there something to pause. */
export function movesByItself(state: AppState): boolean {
  return state.settings.transfer.onLimit === 'auto' && hasSecondAccount(state);
}

/** What to do when an account reaches its limit, as the settings show it: one choice instead of two switches. */
export type LimitChoice = Settings['transfer']['onLimit'];
/** Making the choice also ends a pause: who picks "move by itself" wants it to work. */
export function limitChoicePatch(settings: Settings, choice: LimitChoice): { transfer: Settings['transfer'] } {
  return { transfer: { ...settings.transfer, onLimit: choice, enabled: true } };
}

/** not_allowed = it could take the conversation, but the user has not allowed moves to it yet */
export interface MoveTarget { account: AccountState; available: boolean; reason: 'blocked' | 'disabled' | 'unavailable' | 'not_allowed' | null }

/** Where a task moved to this account opens, from receiveMethod and the surfaces. null = it cannot receive. */
export type OpenWhere = 'claude_desktop' | 'claude_cli' | 'codex_app' | 'codex_cli';
export function openWhere(account: AccountState): OpenWhere | null {
  const m = account.receiveMethod;
  if (m === null || m === undefined) return null;
  if (m === 'claude_desktop' || m === 'claude_cli') return m;
  // codex_brief: accounts added in AI-Shift have their own Codex home and open in a Codex terminal;
  // otherwise the Codex app when it is ready, else the Codex CLI in a terminal
  if (account.origin === 'added') return 'codex_cli';
  const app = account.surfaces.find((x) => x.kind === 'codex_app');
  if (app?.ready) return 'codex_app';
  return account.surfaces.some((x) => x.kind === 'codex_cli' && x.ready) ? 'codex_cli' : 'codex_app';
}

/** This task still works, so it cannot be moved now: the panel says why (the engine refuses it too). */
export function moveNeedsConfirm(task: TaskState): boolean {
  return task.status === 'running';
}

/**
 * Other accounts a task can move to, in preference order, with availability (the engine's target rule, minus surfaces).
 * Hidden accounts and accounts still waiting for a sign-in (pending) are never offered.
 * Accounts of the task's provider come first (Claude to Claude, Codex to Codex), each group in the
 * user's order, so the first available one matches the engine's choice. Every account stays pickable.
 */
export function moveTargets(state: AppState, task: TaskState): MoveTarget[] {
  if (task.transferable === false) return [];
  const others = visibleAccounts(state).filter((a) => a.id !== task.accountId && !a.pending);
  const provider = state.accounts.find((a) => a.id === task.accountId)?.provider ?? null;
  const grouped = provider === null ? others : [...others.filter((a) => a.provider === provider), ...others.filter((a) => a.provider !== provider)];
  return grouped
    .map((account) => {
      if (!accountEnabled(state.settings, account.id)) return { account, available: false, reason: 'disabled' as const };
      if (account.health === 'exhausted') return { account, available: false, reason: 'blocked' as const };
      if (account.receiveMethod === null) return { account, available: false, reason: 'unavailable' as const };
      if (!accountConf(state.settings, account.id).target) return { account, available: false, reason: 'not_allowed' as const };
      return { account, available: true, reason: null };
    });
}

/** The suggested target (limit toast): the first available move target, same provider first. */
export function firstTarget(state: AppState, task: TaskState): AccountState | null {
  return moveTargets(state, task).find((m) => m.available)?.account ?? null;
}

/** Earliest moment any other account is available again (for the message that none can take the conversation now). */
export function earliestReset(state: AppState, exceptId: string): number | null {
  let best: number | null = null;
  for (const a of state.accounts) {
    if (a.id === exceptId) continue;
    const r = a.blockedUntil;
    if (r !== null && (best === null || r < best)) best = r;
  }
  return best;
}

export function secondsLeft(startsAt: number | null, now: number): number {
  if (startsAt === null) return 0;
  return Math.max(0, Math.ceil((startsAt - now) / 1000));
}

export function taskCountText(t: T, n: number): string {
  if (n === 0) return t('bar.tasks.none');
  if (n === 1) return t('bar.tasks.one');
  return t('bar.tasks.many', { n });
}

/**
 * Direction for a run of user text inside the UI: pure Hebrew reads RTL, pure
 * Latin reads LTR. Mixed text that is mostly Hebrew ("AI-Shift - מסך ההגדרות",
 * "כתיבת README לספרייה") reads RTL; mixed text that is mostly Latin
 * ("Claude · ראשי") follows the UI language, so it reads in the order it was written.
 */
export function textDir(s: string, ui: 'rtl' | 'ltr'): 'rtl' | 'ltr' {
  const heb = (s.match(/[\u0590-\u05FF]/g) ?? []).length;
  const lat = (s.match(/[A-Za-z]/g) ?? []).length;
  if (heb === 0) return 'ltr';
  if (lat === 0) return 'rtl';
  return heb >= lat ? 'rtl' : ui;
}

/** Compact reset for a chip: "בעוד 25 דק׳", "בעוד 3 ש׳" under 24 h, else short weekday + time ("ב׳ 18:00"). */
export function chipReset(t: T, resetsAt: number | null, now: number): string {
  if (resetsAt === null) return '';
  const left = resetsAt - now;
  if (left <= 30_000) return t('reset.soon');
  if (left < HOUR) return t('reset.in_min', { n: Math.max(1, Math.ceil(left / MIN)) });
  if (left < DAY) return t('reset.in_hours', { n: Math.round(left / HOUR) });
  const dow = new Date(resetsAt).getDay() as 0 | 1 | 2 | 3 | 4 | 5 | 6;
  return `${t(`day.short.${dow}`)} ${clock(resetsAt)}`;
}

/** Why no sign-in can be started for this account: the program that does it is missing or was refused. An i18n key, or null. */
export function noSignIn(acc: AccountState): string | null {
  const cli = acc.surfaces.find((s) => s.kind === (acc.provider === 'codex' ? 'codex_cli' : 'claude_cli'));
  const why = cli && !cli.ready ? cli.detail : null;
  return why && /^(codex\.(not_installed|refused_)|surface\.(no_cli|cli_))/.test(why) ? why : null;
}

/** The account has no verified seat: offer the connect action (also next to app-history numbers). */
export function needsConnect(acc: AccountState): boolean {
  if (acc.seat.connected || acc.pending || noSignIn(acc) !== null) return false;
  return acc.usage.note === 'usage.needs_seat' || acc.seat.detail === 'usage.needs_seat' || acc.usage.source === 'desktop_history' || acc.seat.detail === 'seat.wrong_account';
}

/**
 * A connected seat can be signed in again (Claude Code keeps the plan type it stored at sign-in, so
 * after an upgrade the label is old until then). Not for Codex: nothing there tells a sign-in to another
 * ChatGPT account apart, its numbers would show as this account's.
 */
export function canSignInAgain(acc: AccountState): boolean {
  return acc.provider === 'claude' && acc.seat.connected && !acc.pending;
}

/** How an account's usage is shown: live numbers, added but nobody signed in yet, waiting for a seat sign-in, or still loading. */
export function usageMode(acc: AccountState): 'normal' | 'pending' | 'needs_seat' | 'loading' {
  if (acc.pending) return 'pending';
  if (acc.usage.note === 'usage.needs_seat' && noSignIn(acc) === null) return 'needs_seat';
  if (acc.usage.note === 'usage.loading' && acc.usage.windows.length === 0) return 'loading';
  return 'normal';
}

// ---- marking conversations and continuing them together ---------------------------------------

/** The task as THIS account lists it (no fallback to another account's copy). */
export function taskIn(state: AppState, accountId: string, taskId: string): TaskState | null {
  return state.accounts.find((a) => a.id === accountId)?.tasks.find((t) => t.id === taskId) ?? null;
}

/** The account is blocked by a usage limit right now: nothing can continue in it before the reset. */
export function accountBlocked(account: AccountState, now: number): boolean {
  return account.health === 'exhausted' || (account.blockedUntil !== null && account.blockedUntil > now);
}

export function toggleMarked(marked: string[], id: string, on: boolean): string[] {
  if (on) return marked.includes(id) ? marked : [...marked, id];
  return marked.filter((x) => x !== id);
}

/** The conversations that wait in this account after a move and that AI-Shift can start there (`canStart`). */
export function waitingHere(state: AppState, account: AccountState): string[] {
  const moved = new Set(state.transfers.filter((tr) => tr.toAccountId === account.id && tr.canStart).map((tr) => tr.taskId));
  return account.tasks.filter((t) => moved.has(t.id)).map((t) => t.id);
}

/** Desktop hand-overs that wait for the user (awaiting_user), grouped by target account, first seen first. */
export function groupAwaiting(transfers: TransferInfo[]): Array<{ to: string; transfers: TransferInfo[] }> {
  const groups: Array<{ to: string; transfers: TransferInfo[] }> = [];
  for (const tr of transfers) {
    if (tr.state !== 'awaiting_user') continue;
    const g = groups.find((x) => x.to === tr.toAccountId);
    if (g) g.transfers.push(tr);
    else groups.push({ to: tr.toAccountId, transfers: [tr] });
  }
  return groups;
}

/** Largest height the toast stack may take (DIP): the work area minus the bar, the open panel and gaps. */
export function toastsMaxHeight(workAreaHeight: number, panelOpen: boolean): number {
  const bar = 56 + 8; // bar + row gap
  const panel = panelOpen ? 460 + 8 : 0;
  return Math.max(140, Math.floor(workAreaHeight - bar - panel - 12));
}

/**
 * What the row's copy button can copy. The engine fills `promptCopy`; without it (older engine,
 * mock state) it is derived: a stored prompt on the shown transfer, else a brief unless the task cannot be moved.
 */
export function promptCopyOf(task: TaskState): 'stored' | 'build' | 'none' {
  if (task.promptCopy === 'stored' || task.promptCopy === 'build' || task.promptCopy === 'none') return task.promptCopy;
  if (task.transfer?.prompt) return 'stored';
  return task.transferable === false ? 'none' : 'build';
}

/** A prefilled draft waits in this account's app for the user to send it (the chip / peek marker). */
export function draftWaitingIn(state: AppState, accountId: string): boolean {
  return state.transfers.some((x) => x.toAccountId === accountId && x.state === 'awaiting_user' && !!x.draft);
}
