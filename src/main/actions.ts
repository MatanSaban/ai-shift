// Which UI actions the renderer may send to the engine (IPC whitelist). Pure, unit-tested.
import type { ActionReply, UiAction, UiClick, UiMeta, UiOrigin } from '../shared/contract.ts';

export const UI_ACTIONS = new Set<UiAction['type']>([
  'refresh',
  'settings.patch',
  'transfer.request',
  'transfer.cancel',
  'transfer.confirm',
  'transfer.sent', // the waiting draft was sent
  'transfer.skip', // the waiting draft is not wanted
  'briefs.delete',
  'seat.settings',
  'seat.connect',
  'account.open',
  'task.open',
  'notice.dismiss',
  'account.add',
  'account.remove',
  'tasks.continue',
  'continue.check',
  'continue.enable',
  'continue.disable',
  'continue.repair',
  'continue.pause',
  'continue.bypass',
  'continue.test',
  'task.copy_prompt', // the row's copy button (answers the prompt)
  'account.disconnect',
]);

/** The parts of the UI an action may come from (`ui.origin`). */
export const UI_ORIGINS = new Set<UiOrigin>(['toast', 'panel', 'bar', 'settings', 'activity', 'add', 'tray']);

const id = (v: unknown): boolean => typeof v === 'string' && v.length > 0 && v.length < 200;
const coord = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 100_000;

/**
 * The optional `ui` field (where the action came from, how the click arrived). Exactly these keys,
 * small values; anything else rejects the whole action.
 */
export function validUiMeta(v: unknown): v is UiMeta {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const m = v as Record<string, unknown>;
  if (Object.keys(m).some((k) => k !== 'origin' && k !== 'click')) return false;
  if (typeof m.origin !== 'string' || !UI_ORIGINS.has(m.origin as UiOrigin)) return false;
  if (m.click === undefined) return true;
  const c = m.click as Record<string, unknown>;
  if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
  if (Object.keys(c).some((k) => !['trusted', 'detail', 'pointer', 'x', 'y'].includes(k))) return false;
  return typeof c.trusted === 'boolean'
    && typeof c.detail === 'number' && Number.isInteger(c.detail) && c.detail >= 0 && c.detail <= 100
    && typeof c.pointer === 'string' && c.pointer.length <= 16 && /^[a-z]*$/.test(c.pointer)
    && coord(c.x) && coord(c.y);
}

/** Known action type, plus shape checks for the actions that create or delete records (the engine validates again). */
export function validAction(action: unknown): action is UiAction {
  if (!action || typeof action !== 'object') return false;
  const a = action as Record<string, unknown>;
  if (typeof a.type !== 'string' || !UI_ACTIONS.has(a.type as UiAction['type'])) return false;
  // the optional origin / click record
  if (a.ui !== undefined && !validUiMeta(a.ui)) return false;
  if (a.type === 'account.add') return (a.provider === 'claude' || a.provider === 'codex') && (a.label === null || (typeof a.label === 'string' && a.label.length <= 60));
  if (a.type === 'account.remove' || a.type === 'account.disconnect') return id(a.accountId);
  // one account, 1..50 task ids
  if (a.type === 'tasks.continue') {
    return id(a.accountId) && Array.isArray(a.taskIds) && a.taskIds.length > 0 && a.taskIds.length <= 50 && a.taskIds.every(id);
  }
  if (a.type === 'transfer.confirm') return id(a.transferId) && (a.consent === undefined || a.consent === 'claude' || a.consent === 'codex');
  if (a.type === 'seat.settings') return id(a.accountId) && (a.use === 'main' || a.use === 'own');
  // one conversation of one account
  if (a.type === 'task.copy_prompt' || a.type === 'continue.test') return id(a.taskId) && id(a.accountId);
  if (a.type === 'continue.pause') return typeof a.paused === 'boolean';
  if (a.type === 'continue.bypass') return typeof a.allow === 'boolean';
  return true;
}

/** The action without its `ui` record (what the engine gets). */
export function stripUi(action: UiAction): UiAction {
  const { ui: _ui, ...rest } = action as UiAction & { ui?: unknown };
  return rest as UiAction;
}

/** The actions whose log line also says how the click arrived. */
export const CLICK_LOGGED = new Set<string>(['transfer.skip', 'transfer.sent', 'notice.dismiss', 'transfer.request', 'transfer.confirm', 'transfer.cancel']);

/**
 * The data of the INFO line `ui action` for one action: its type, the ids it carries, the origin
 * and (for CLICK_LOGGED) the click. Never prompt text, labels, e-mail addresses or settings values:
 * settings.patch logs only its top-level keys, account.add only the provider, tasks.continue the count.
 */
export function uiActionLog(action: UiAction, fallbackOrigin: UiOrigin | null = null): Record<string, unknown> {
  const a = action as unknown as Record<string, unknown>;
  const ui = validUiMeta(a.ui) ? a.ui : null;
  const out: Record<string, unknown> = { type: action.type, origin: ui?.origin ?? fallbackOrigin ?? 'unknown' };
  for (const k of ['transferId', 'taskId', 'accountId', 'fromAccountId', 'toAccountId']) if (typeof a[k] === 'string') out[k] = (a[k] as string).slice(0, 120);
  if (action.type === 'notice.dismiss' && typeof a.id === 'string') out.notice = a.id.slice(0, 160);
  if (action.type === 'settings.patch' && a.patch && typeof a.patch === 'object') out.keys = Object.keys(a.patch).slice(0, 10);
  if (action.type === 'account.add') out.provider = a.provider;
  if (action.type === 'tasks.continue' && Array.isArray(a.taskIds)) out.n = a.taskIds.length;
  if (action.type === 'continue.pause') out.paused = action.paused;
  if (action.type === 'continue.bypass') out.allow = action.allow;
  if (CLICK_LOGGED.has(action.type)) {
    const c: UiClick | undefined = ui?.click;
    out.click = c ? { trusted: c.trusted, detail: c.detail, pointer: c.pointer, x: Math.round(c.x), y: Math.round(c.y) } : null;
  }
  return out;
}

/** The longest text main writes to the clipboard (a hand-over prompt is far shorter). */
export const COPY_MAX_CHARS = 20_000;

/** Why main refuses to copy this text (an i18n key), or null. */
export function copyRefusal(text: unknown): string | null {
  if (typeof text !== 'string') return 'copy.failed';
  return text.length >= COPY_MAX_CHARS ? 'copy.too_long' : null;
}

/**
 * One action from the renderer. Not whitelisted = dropped silently, nothing logged. Else one INFO line
 * `ui action` (uiActionLog), then the action WITHOUT its `ui` record goes to the engine; its answer
 * (task.copy_prompt) is returned. A throw is logged.
 */
export async function handleUiDispatch(
  action: unknown,
  deps: { dispatch(a: UiAction): Promise<ActionReply | void>; log(level: 'info' | 'error', msg: string, data?: unknown): void },
): Promise<ActionReply | void> {
  if (!validAction(action)) return undefined;
  deps.log('info', 'ui action', uiActionLog(action));
  try {
    return await deps.dispatch(stripUi(action));
  } catch (err) {
    deps.log('error', 'dispatch failed', { type: action.type, error: String(err) });
    return undefined;
  }
}
