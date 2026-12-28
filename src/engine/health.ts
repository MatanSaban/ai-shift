// Health derivation from a usage snapshot: ok, warn (>= 75 %), exhausted, unknown.
import type { Health, UsageSnapshot, UsageWindow } from '../shared/contract.ts';

export const WARN_PERCENT = 75;

export function windowExhausted(w: UsageWindow, now: number): boolean {
  if (w.resetsAt !== null && w.resetsAt <= now) return false; // the window already reset
  return w.exhausted || (w.usedPercent !== null && w.usedPercent >= 100);
}

export function deriveHealth(usage: UsageSnapshot, now: number): { health: Health; blockedUntil: number | null } {
  const live = usage.windows.filter((w) => w.resetsAt === null || w.resetsAt > now);
  const exhausted = live.filter((w) => windowExhausted(w, now));
  if (exhausted.length) {
    const resets = exhausted.map((w) => w.resetsAt).filter((x): x is number => x !== null);
    // blocked until every exhausted window has reset
    return { health: 'exhausted', blockedUntil: resets.length ? Math.max(...resets) : null };
  }
  if (usage.source === 'none' || !live.some((w) => w.usedPercent !== null)) {
    return { health: 'unknown', blockedUntil: null };
  }
  if (live.some((w) => (w.usedPercent ?? 0) >= WARN_PERCENT)) return { health: 'warn', blockedUntil: null };
  return { health: 'ok', blockedUntil: null };
}

/** The most constrained window: exhausted first, then the highest percent. */
export function tightestWindow(usage: UsageSnapshot, now: number): UsageWindow | null {
  let best: UsageWindow | null = null;
  let bestScore = -1;
  for (const w of usage.windows) {
    if (w.resetsAt !== null && w.resetsAt <= now) continue;
    const score = windowExhausted(w, now) ? 1000 : w.usedPercent ?? -0.5;
    if (score > bestScore) { best = w; bestScore = score; }
  }
  return best;
}
