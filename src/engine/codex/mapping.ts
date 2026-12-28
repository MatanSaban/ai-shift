// Codex rate-limit snapshots -> AI-Shift UsageWindow[].
//
// Two input shapes describe the same thing:
//   - app-server wire (camelCase): {limitId, limitName, primary: {usedPercent, windowDurationMins, resetsAt}, ...}
//   - rollout token_count (snake_case): {limit_id, limit_name, primary: {used_percent, window_minutes, resets_at}, ...}
// Both are normalised into NormBucket first, then mapped. Windows are labelled from their length
// (never "primary = 5 h"): about 300 min = session, about 10080 min = weekly.

import type { Health, UsageWindow, WindowKind } from '../../shared/contract.ts';

export interface NormWindow {
  usedPercent: number | null;   // raw value, may exceed 100
  windowMinutes: number | null;
  resetsAt: number | null;      // epoch ms
}

export interface NormBucket {
  limitId: string | null;
  limitName: string | null;
  primary: NormWindow | null;
  secondary: NormWindow | null;
  planType: string | null;
  reachedType: string | null;   // rate_limit_reached_type
}

export const WARN_PERCENT = 75;
export const MAIN_LIMIT_ID = 'codex';

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

/** Unix seconds or epoch ms -> epoch ms. */
export function toEpochMs(v: unknown): number | null {
  const n = num(v);
  if (n === null || n <= 0) return null;
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

function normWindowWire(v: unknown): NormWindow | null {
  if (!isObj(v)) return null;
  return {
    usedPercent: num(v.usedPercent),
    windowMinutes: num(v.windowDurationMins ?? v.windowMinutes),
    resetsAt: toEpochMs(v.resetsAt),
  };
}

function normWindowRollout(v: unknown): NormWindow | null {
  if (!isObj(v)) return null;
  return {
    usedPercent: num(v.used_percent),
    windowMinutes: num(v.window_minutes),
    resetsAt: toEpochMs(v.resets_at),
  };
}

/** app-server RateLimitSnapshot (camelCase). */
export function normalizeWireSnapshot(v: unknown): NormBucket | null {
  if (!isObj(v)) return null;
  return {
    limitId: str(v.limitId),
    limitName: str(v.limitName),
    primary: normWindowWire(v.primary),
    secondary: normWindowWire(v.secondary),
    planType: str(v.planType),
    reachedType: str(v.rateLimitReachedType),
  };
}

/** rollout token_count.rate_limits (snake_case). */
export function normalizeRolloutSnapshot(v: unknown): NormBucket | null {
  if (!isObj(v)) return null;
  return {
    limitId: str(v.limit_id),
    limitName: str(v.limit_name),
    primary: normWindowRollout(v.primary),
    secondary: normWindowRollout(v.secondary),
    planType: str(v.plan_type),
    reachedType: str(v.rate_limit_reached_type),
  };
}

/**
 * All buckets of an `account/rateLimits/read` result: every entry of `rateLimitsByLimitId`,
 * plus the top-level `rateLimits` when its limit id is not already in the map.
 */
export function bucketsFromReadResult(result: unknown): NormBucket[] {
  if (!isObj(result)) return [];
  const out: NormBucket[] = [];
  const seen = new Set<string>();
  const byId = result.rateLimitsByLimitId;
  if (isObj(byId)) {
    for (const [key, snap] of Object.entries(byId)) {
      const b = normalizeWireSnapshot(snap);
      if (!b) continue;
      if (b.limitId === null) b.limitId = key;
      seen.add(b.limitId);
      out.push(b);
    }
  }
  const top = normalizeWireSnapshot(result.rateLimits);
  if (top) {
    const id = top.limitId ?? MAIN_LIMIT_ID;
    if (!seen.has(id)) {
      top.limitId = id;
      out.unshift(top);
    }
  }
  return out;
}

function near(minutes: number, target: number): boolean {
  return Math.abs(minutes - target) <= target * 0.05;
}

function isMainBucket(b: NormBucket): boolean {
  return b.limitId === null || b.limitId === MAIN_LIMIT_ID;
}

function kindFor(b: NormBucket, minutes: number | null): WindowKind {
  const main = isMainBucket(b);
  if (minutes !== null && near(minutes, 10080)) return main ? 'weekly' : 'weekly_model';
  if (main && minutes !== null && near(minutes, 300)) return 'session';
  return 'other';
}

function windowId(b: NormBucket, w: NormWindow, slot: string): string {
  const tail = w.windowMinutes !== null ? String(Math.round(w.windowMinutes)) : slot;
  return isMainBucket(b) ? `codex:${tail}` : `codex:${b.limitId}:${tail}`;
}

/**
 * Map buckets to windows. A window whose reset time has passed is reported with unknown
 * numbers (usage since that reset is not known, it may have been spent on another computer).
 */
export function mapBuckets(buckets: NormBucket[], now: number): UsageWindow[] {
  const out: UsageWindow[] = [];
  const ids = new Set<string>();
  const push = (w: UsageWindow): void => {
    let id = w.id;
    for (let i = 2; ids.has(id); i++) id = `${w.id}#${i}`;
    ids.add(id);
    out.push({ ...w, id });
  };
  for (const b of buckets) {
    const reached = b.reachedType !== null;
    const model = isMainBucket(b) ? null : (b.limitName ?? b.limitId);
    const slots: Array<[string, NormWindow | null]> = [['primary', b.primary], ['secondary', b.secondary]];
    let any = false;
    for (const [slot, w] of slots) {
      if (!w) continue;
      if (w.usedPercent === null && w.windowMinutes === null && w.resetsAt === null) continue;
      any = true;
      const kind = kindFor(b, w.windowMinutes);
      const expired = w.resetsAt !== null && w.resetsAt <= now;
      const used = expired || w.usedPercent === null ? null : Math.max(0, Math.min(100, w.usedPercent));
      const exhausted = !expired && ((w.usedPercent !== null && w.usedPercent >= 100) || reached);
      push({
        id: windowId(b, w, slot),
        kind,
        model: kind === 'weekly_model' || kind === 'other' ? model : null,
        windowMinutes: w.windowMinutes,
        usedPercent: used,
        resetsAt: expired ? null : w.resetsAt,
        exhausted,
      });
    }
    if (!any && reached) {
      // A bucket without windows (e.g. 'premium') that reports a reached limit.
      push({
        id: isMainBucket(b) ? 'codex:limit' : `codex:${b.limitId}`,
        kind: 'other',
        model,
        windowMinutes: null,
        usedPercent: null,
        resetsAt: null,
        exhausted: true,
      });
    }
  }
  return out;
}

export function planFromBuckets(buckets: NormBucket[]): string | null {
  const main = buckets.find(isMainBucket) ?? buckets[0];
  return main?.planType ?? null;
}

export function healthFromWindows(windows: UsageWindow[]): Health {
  if (windows.some((w) => w.exhausted)) return 'exhausted';
  const known = windows.filter((w) => w.usedPercent !== null);
  if (known.length === 0) return 'unknown';
  const max = Math.max(...known.map((w) => w.usedPercent as number));
  return max >= WARN_PERCENT ? 'warn' : 'ok';
}

/** Epoch ms when an exhausted account becomes usable again (latest reset among exhausted windows). */
export function blockedUntilFromWindows(windows: UsageWindow[]): number | null {
  const ex = windows.filter((w) => w.exhausted);
  if (ex.length === 0) return null;
  const resets = ex.map((w) => w.resetsAt).filter((r): r is number => r !== null);
  return resets.length > 0 ? Math.max(...resets) : null;
}

// ---- sparse update merge (account/rateLimits/updated) ----

function mergeAvailable(base: unknown, patch: unknown): unknown {
  if (!isObj(patch)) return patch === undefined || patch === null ? base : patch;
  const out: Obj = isObj(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || v === null) continue; // "merge available values"
    out[k] = isObj(v) ? mergeAvailable(out[k], v) : v;
  }
  return out;
}

/**
 * Merge a sparse `account/rateLimits/updated` snapshot into the last full read result.
 * The bucket is found by limitId (missing = the top-level bucket). Returns a new object.
 */
export function mergeRateLimitsUpdate(lastFull: unknown, update: unknown): unknown {
  const snap = isObj(update) && isObj(update.rateLimits) ? update.rateLimits : null;
  if (!snap) return lastFull;
  const base: Obj = isObj(lastFull) ? { ...lastFull } : {};
  const top = isObj(base.rateLimits) ? base.rateLimits : null;
  const topId = top ? (str(top.limitId) ?? MAIN_LIMIT_ID) : MAIN_LIMIT_ID;
  const id = str(snap.limitId) ?? topId;
  if (id === topId) base.rateLimits = mergeAvailable(top, snap);
  const byId = isObj(base.rateLimitsByLimitId) ? { ...base.rateLimitsByLimitId } : null;
  if (byId && id in byId) {
    byId[id] = mergeAvailable(byId[id], snap);
    base.rateLimitsByLimitId = byId;
  } else if (id !== topId) {
    base.rateLimitsByLimitId = { ...(byId ?? {}), [id]: mergeAvailable(null, snap) };
  }
  return base;
}
