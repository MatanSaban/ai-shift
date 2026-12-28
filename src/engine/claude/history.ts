// <profile>\plan-usage-history.json, written by the Claude desktop app:
// {"version":2,"samples":[{"t":<epoch ms>,"org":"<orgUuid>","u":{"sd":<0-100>}}]}
// `sd` = the weekly all-models utilization percent of that org (the figure on the
// app's own usage card). The app samples only within 24 h of someone opening its plan-usage tray,
// so the data can be days old: callers mark it stale after 45 minutes.
import type { UsageWindow } from '../../shared/contract.ts';

export interface HistorySample {
  t: number;
  org: string;
  sd: number | null;
}

export function parsePlanUsageHistory(text: string): HistorySample[] {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return [];
  }
  const samples = (j as { samples?: unknown })?.samples;
  if (!Array.isArray(samples)) return [];
  const out: HistorySample[] = [];
  for (const s of samples) {
    if (!s || typeof s !== 'object') continue;
    const r = s as { t?: unknown; org?: unknown; u?: { sd?: unknown } };
    if (typeof r.t !== 'number' || !Number.isFinite(r.t)) continue;
    const sd = typeof r.u?.sd === 'number' && Number.isFinite(r.u.sd) ? Math.max(0, Math.min(100, r.u.sd)) : null;
    out.push({ t: r.t, org: typeof r.org === 'string' ? r.org : '', sd });
  }
  return out;
}

/** Newest sample for an org (full uuid or 8-char prefix); with no org, the newest sample overall. */
export function newestSample(samples: HistorySample[], org: string | null): HistorySample | null {
  let best: HistorySample | null = null;
  const o = org ? org.toLowerCase() : null;
  for (const s of samples) {
    if (s.sd === null) continue;
    if (o && !s.org.toLowerCase().startsWith(o.slice(0, 8))) continue;
    if (!best || s.t > best.t) best = s;
  }
  return best;
}

export function historyWindow(sample: HistorySample): UsageWindow {
  return {
    id: 'seven_day',
    kind: 'weekly',
    model: null,
    windowMinutes: 7 * 24 * 60,
    usedPercent: sample.sd,
    resetsAt: null,
    exhausted: (sample.sd ?? 0) >= 100,
  };
}
