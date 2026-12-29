// Which toasts to show (pure, node-testable): notices + live transfers, one toast per transfer,
// notices merged in. Two or more desktop hand-overs to the same account that wait for the
// user become ONE card ('awaiting_group') instead of a stack. The card of a new version comes from the updater.
import type { AppState, TransferInfo } from '../shared/contract.ts';
import type { UpdateState } from '../shared/ui-bridge.ts';
import { aboutTransfer, groupAwaiting } from './format.ts';

export type Notice = AppState['notices'][number];

export type Toast =
  | { key: string; kind: 'countdown'; transfer: TransferInfo; notice: Notice | null }
  | { key: string; kind: 'awaiting'; transfer: TransferInfo; notice: Notice | null; reminder?: Notice | null }
  | { key: string; kind: 'awaiting_group'; to: string; transfers: TransferInfo[]; notices: Notice[] }
  | { key: string; kind: 'update'; update: UpdateState }
  | { key: string; kind: 'limit' | 'threshold' | 'error' | 'info' | 'transfer'; notice: Notice };

export const STICKY: Toast['kind'][] = ['countdown', 'awaiting', 'awaiting_group', 'limit', 'error', 'transfer'];

/**
 * Does this card stay until the user acts? The card of a waiting DRAFT does not: it sits over the target
 * app (in Codex over the Chat / Work switch that it asks to check), and the bar cannot hide while it is up.
 * It folds away like an info card (8 s, not while the pointer is inside); its reminder (every 30 min while
 * it waits) gives it a new key, so it comes back; the panel row keeps "Sent" / "Skip" / copy meanwhile, and
 * the target's chip / the peek carry a marker. While a move is queued behind it, the draft blocks that
 * queue: then its card stays. A new version, or one that was installed, is told and folds away too (About keeps it);
 * an update that is under way or did not work stays.
 */
export function isSticky(toast: Toast): boolean {
  if (toast.kind === 'awaiting' && toast.transfer.draft) return toast.transfer.draft.behind > 0;
  if (toast.kind === 'update') return toast.update.phase !== 'available' && toast.update.phase !== 'updated';
  return STICKY.includes(toast.kind);
}

/** Ask mode: 'pending' (contract) or, from older engine builds, a countdown without a start time. */
export function isPending(tr: TransferInfo): boolean {
  return tr.state === 'pending' || (tr.state === 'countdown' && tr.startsAt === null);
}

/** The transfer the engine parked for this task in 'ask' mode. */
export function pendingTransfer(state: AppState, taskId: string | null, fromAccountId: string | null = null): TransferInfo | null {
  if (!taskId) return null;
  return state.transfers.find((x) => x.taskId === taskId && (fromAccountId === null || x.fromAccountId === fromAccountId) && isPending(x)) ?? null;
}

/**
 * The group card's key names its members, so a new hand-over joining the group shows the card
 * again after the user closed it.
 */
export function groupKey(to: string, transfers: TransferInfo[]): string {
  return `group:${to}:${transfers.map((t) => t.id).sort().join(',')}`;
}

/** Is an update under way? */
export const updateRuns = (u: UpdateState): boolean => u.phase === 'downloading' || u.phase === 'waiting' || u.phase === 'installing';

/** When there is a card is decided in main. One card from the click to the restart: its key does not follow the percent. */
export function updateToast(u: UpdateState): Toast[] {
  return u.card ? [{ key: `update:${updateRuns(u) ? 'runs' : u.phase}:${u.failure ?? u.version}`, kind: 'update', update: u }] : [];
}

export function deriveToasts(state: AppState, hidden: Set<string>): Toast[] {
  const out: Toast[] = [];
  const shown: TransferInfo[] = [];
  const grouped = new Set<string>();
  // a waiting draft keeps its own card ("Sent" / "Skip"); only other hand-overs are grouped
  for (const g of groupAwaiting(state.transfers.filter((tr) => !tr.draft))) {
    if (g.transfers.length < 2) continue;
    for (const tr of g.transfers) {
      grouped.add(tr.id);
      shown.push(tr);
    }
    const key = groupKey(g.to, g.transfers);
    if (hidden.has(key)) continue;
    const notices = state.notices.filter((n) => n.kind === 'transfer' && g.transfers.some((tr) => aboutTransfer(n, tr, true)));
    out.push({ key, kind: 'awaiting_group', to: g.to, transfers: g.transfers, notices });
  }
  for (const tr of state.transfers) {
    if (tr.state !== 'countdown' && tr.state !== 'awaiting_user' && tr.state !== 'pending') continue;
    if (grouped.has(tr.id)) continue;
    // 'ask' mode waits for Move / Dismiss on the limit notice
    if (isPending(tr)) continue;
    const notice = state.notices.find((n) => n.kind === 'transfer' && n.text !== 'notice.draft_reminder' && aboutTransfer(n, tr, true)) ?? null;
    // a reminder of a waiting draft gives its card a new key, so the card comes back (and reveals the bar)
    const reminder = tr.state === 'awaiting_user' ? state.notices.find((n) => n.text === 'notice.draft_reminder' && aboutTransfer(n, tr, true)) ?? null : null;
    // a draft that starts blocking a queue gets a new key too (its folded card comes back and stays)
    const base = tr.draft && tr.draft.behind > 0 ? `${tr.id}:${tr.state}:q` : `${tr.id}:${tr.state}`;
    const key = reminder ? `${base}:r${reminder.at}` : base;
    shown.push(tr);
    if (hidden.has(key)) continue;
    // a queued move has no card of its own (the waiting draft's card counts it; the panel row shows it)
    if (tr.state === 'countdown' && tr.detail === 'transfer.codex_queued') continue;
    out.push(tr.state === 'countdown' ? { key, kind: 'countdown', transfer: tr, notice } : { key, kind: 'awaiting', transfer: tr, notice, reminder });
  }
  for (const n of state.notices) {
    // only the same (task, source account): the other account's copy of the conversation is another task
    if ((n.kind === 'transfer' || n.kind === 'limit') && n.taskId && shown.some((tr) => aboutTransfer(n, tr, false))) continue;
    if (hidden.has(n.id)) continue;
    out.push({ key: n.id, kind: n.kind, notice: n });
  }
  return out;
}
