// Keep the widget above normal windows. Pure decision, no Electron imports.
//
// Windows can leave a topmost window "stranded": WS_EX_TOPMOST is still set, but the window is
// no longer inside the leading run of topmost windows, so every newly activated normal window
// (a maximized browser) is inserted above it and the bar cannot be reached at the top of the
// screen. The guard does not depend on knowing what strands it: it looks at the windows above the
// widget and re-asserts topmost when a normal window sits there or the own topmost bit is gone.
import type { ZWindow } from './win32.ts';

/** What the widget's own window looks like now, read only after the gate passed. */
export interface ZState {
  ownTopmost: boolean;
  /** own z-order band; null = unknown (every band then counts as the same one) */
  ownBand: number | null;
  /** windows above the widget, nearest first */
  above: ZWindow[];
}

export interface OnTopGate {
  /** ready-to-show has fired */
  ready: boolean;
  /** visible and not hidden for a fullscreen app */
  shown: boolean;
  /**
   * A fullscreen app in front on ANY display (D3D / presentation / busy included). Called only when
   * ready and shown; true = nothing else happens (no window walk, no SetWindowPos).
   */
  fullscreen(): boolean | undefined;
}

export type OnTopVerdict =
  | { kind: 'skip'; why: 'not_ready' | 'hidden' | 'fullscreen' | 'unavailable' }
  /** nothing to do; rearmed = a futile episode just ended (the condition is gone) */
  | { kind: 'ok'; rearmed: boolean }
  /**
   * SetWindowPos was called. worked = the immediate re-read shows the bit set and no blocker.
   * futileStart = the first futile raise of an episode (one warn line); backoffMs = the wait before
   * the next try when futile; rearmed = a retry after a futile episode worked.
   */
  | { kind: 'raise'; blockers: number; nearest: ZWindow | null; flag: boolean; worked: boolean; futileStart: boolean; backoffMs: number | null; rearmed: boolean }
  /** a futile episode is backing off: no call until retryAt */
  | { kind: 'blocked'; blockers: number; nearest: ZWindow | null; flag: boolean; retryAt: number };

/** Back-off after a futile raise: 5 s, then doubled per futile try, capped at 60 s. */
export const BACKOFF_FIRST_MS = 5000;
export const BACKOFF_MAX_MS = 60_000;

/**
 * A window above the widget that it should be above: visible, not minimized, not cloaked, NOT
 * topmost, and in the same band when both bands are known. Topmost windows above us (taskbar,
 * menus, tooltips, another always-on-top app) are normal and never fought.
 */
export function isBlocker(w: ZWindow, ownBand: number | null): boolean {
  if (!w.visible || w.minimized || w.cloaked || w.topmost) return false;
  if (ownBand !== null && w.band !== null && w.band !== ownBand) return false;
  return true;
}

const blockersOf = (z: ZState) => z.above.filter((w) => isBlocker(w, z.ownBand));

/**
 * The guard. A raise is verified IMMEDIATELY (SetWindowPos on our own window from its own thread is
 * synchronous): re-read right after the call; bit set and no blocker = it worked, and a later strand
 * is a new event that is raised again at once. Only a raise whose re-read still shows a blocker or a
 * missing bit is futile; then the guard backs off (5, 10, 20, 40, 60, 60 ... s) and tries again, and
 * the back-off resets as soon as a check finds the condition gone. It is never off for good.
 */
export class OnTopGuard {
  private backoff: { until: number; waitMs: number } | null = null;

  check(now: number, gate: OnTopGate, read: () => ZState | null, raise: () => void): OnTopVerdict {
    if (!gate.ready) return { kind: 'skip', why: 'not_ready' };
    if (!gate.shown) return { kind: 'skip', why: 'hidden' };
    if (gate.fullscreen() === true) return { kind: 'skip', why: 'fullscreen' };
    const z = read();
    if (!z) return { kind: 'skip', why: 'unavailable' };
    const blockers = blockersOf(z);
    const nearest = blockers[0] ?? null;
    const base = { blockers: blockers.length, nearest, flag: z.ownTopmost };
    if (nearest === null && z.ownTopmost) {
      const rearmed = this.backoff !== null;
      this.backoff = null;
      return { kind: 'ok', rearmed };
    }
    if (this.backoff && now < this.backoff.until) return { kind: 'blocked', ...base, retryAt: this.backoff.until };
    raise();
    const after = read();
    const worked = !!after && after.ownTopmost && blockersOf(after).length === 0;
    if (worked) {
      const rearmed = this.backoff !== null;
      this.backoff = null;
      return { kind: 'raise', ...base, worked, futileStart: false, backoffMs: null, rearmed };
    }
    const futileStart = this.backoff === null;
    const waitMs = futileStart ? BACKOFF_FIRST_MS : Math.min(this.backoff!.waitMs * 2, BACKOFF_MAX_MS);
    this.backoff = { until: now + waitMs, waitMs };
    return { kind: 'raise', ...base, worked, futileStart, backoffMs: waitMs, rearmed: false };
  }
}

/** At most one line per `everyMs`; the allowed line carries how many were held back since the last one. */
export class LogLimiter {
  private last = Number.NEGATIVE_INFINITY;
  private held = 0;
  private everyMs: number;

  constructor(everyMs = 5000) {
    this.everyMs = everyMs;
  }

  /** null = hold this line back; a number = write it, with that many suppressed before it. */
  take(now: number): number | null {
    if (now - this.last < this.everyMs) {
      this.held++;
      return null;
    }
    const n = this.held;
    this.held = 0;
    this.last = now;
    return n;
  }
}
