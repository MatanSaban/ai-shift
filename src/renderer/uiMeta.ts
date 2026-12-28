// Where a UI action came from and how its click arrived, sent next to the action as `ui`
// (main logs it in one INFO line `ui action` and strips it before the engine). Pure, node-testable.
import type { UiAction, UiClick, UiMeta, UiOrigin } from '../shared/contract.ts';

/** The actions whose click is recorded (main's CLICK_LOGGED): the transfer-bound buttons. */
const CLICK_TYPES = new Set<string>(['transfer.skip', 'transfer.sent', 'notice.dismiss', 'transfer.request', 'transfer.confirm', 'transfer.cancel']);

/** The click record of a mouse / pointer / keyboard-activated click event (detail 0 = keyboard), else undefined. */
export function clickOf(ev: Event | null | undefined): UiClick | undefined {
  if (!ev || typeof (ev as MouseEvent).clientX !== 'number') return undefined;
  const m = ev as MouseEvent & { pointerType?: unknown };
  const pointer = typeof m.pointerType === 'string' && /^[a-z]{0,16}$/.test(m.pointerType) ? m.pointerType : '';
  const n = (v: number) => (Number.isFinite(v) ? Math.max(-100_000, Math.min(100_000, Math.round(v))) : 0);
  return { trusted: m.isTrusted === true, detail: Number.isInteger(m.detail) ? Math.max(0, Math.min(100, m.detail)) : 0, pointer, x: n(m.clientX), y: n(m.clientY) };
}

/** The action with its `ui` record (origin; the click only for CLICK_TYPES and only when an event was given). */
export function withUi(action: UiAction, origin: UiOrigin, ev?: Event | null): UiAction & { ui: UiMeta } {
  const click = CLICK_TYPES.has(action.type) ? clickOf(ev) : undefined;
  return { ...action, ui: click ? { origin, click } : { origin } };
}
