// Usage-limit messages of Claude Code and their reset times.
// Known forms (transcripts plus the /usage output):
//   "You've hit your session limit · resets 3:45pm (Area/City)"
//   "You've hit your weekly limit · resets Nov 24, 10am (Area/City)"
//   "You've hit your monthly spend limit · raise it at claude.ai/... · your weekly limit resets 7am (Area/City)"
//   "You've reached your Fable limit. Switch to another model, ..."   /  "You've reached your Fable 5 limit. Run /usage-credits ..."
//   "Current week (all models): 30% used · resets Dec 9, 7:30am (Area/City)"
//   "Current week (all models): 10% used · day 1 of 7 · resets Jan 4, 2027, 9pm (Area/City)"   (the year: when it is not this one)

export type LimitKind = 'session' | 'weekly' | 'model' | 'spend' | 'other';

export interface LimitInfo {
  kind: LimitKind;
  model: string | null;
}

const NON_LIMIT = /(overloaded|safeguards|ENOTFOUND|ECONNRE|cloudflare|403|try again later|would exceed your account's rate limit)/i;

/** Classify an error / message text. Returns null when it is not a usage-limit stop. */
export function classifyLimit(text: string | null | undefined): LimitInfo | null {
  if (!text || typeof text !== 'string') return null;
  const t = text.trim();
  if (/spend limit/i.test(t) || /out of (extra )?usage credits/i.test(t)) return { kind: 'spend', model: null };
  if (/hit your session limit|session limit reached|5-hour limit/i.test(t)) return { kind: 'session', model: null };
  if (/hit your weekly limit|weekly limit reached/i.test(t)) return { kind: 'weekly', model: null };
  const m = /reached your ([A-Za-z][\w .-]{0,30}?) (?:usage )?limit/i.exec(t);
  if (m && !/^(usage|weekly|session|monthly|spend)$/i.test(m[1].trim())) return { kind: 'model', model: m[1].trim() };
  if (NON_LIMIT.test(t)) return null;
  if (/(usage limit|hit your .{0,20}limit|limit reached)/i.test(t)) return { kind: 'other', model: null };
  return null;
}

// ---- time zones --------------------------------------------------------------------------

const dtfCache = new Map<string, Intl.DateTimeFormat>();
function dtf(tz: string): Intl.DateTimeFormat {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    dtfCache.set(tz, f);
  }
  return f;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    dtf(tz);
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock parts of an instant in a zone. */
export function zonedParts(epochMs: number, tz: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const parts: Record<string, number> = {};
  for (const p of dtf(tz).formatToParts(new Date(epochMs))) if (p.type !== 'literal') parts[p.type] = Number(p.value);
  return { y: parts.year, mo: parts.month, d: parts.day, h: parts.hour === 24 ? 0 : parts.hour, mi: parts.minute, s: parts.second };
}

function offsetMs(epochMs: number, tz: string): number {
  const p = zonedParts(epochMs, tz);
  const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  return asUtc - Math.floor(epochMs / 1000) * 1000;
}

/** Epoch ms of a wall-clock time in a zone (DST-safe: two correction passes). */
export function zonedTimeToEpoch(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi, 0);
  let t = guess - offsetMs(guess, tz);
  t = guess - offsetMs(t, tz);
  return t;
}

export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const RESET_RE = new RegExp(
  String.raw`resets?\s+(?:on\s+|at\s+)?` +
    String.raw`(?:(?<mon>jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(?<day>\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(?<year>20\d{2})(?!\d))?,?\s*(?:at\s+)?)?` +
    String.raw`(?<h>\d{1,2})(?!\d)(?::(?<mi>\d{2}))?\s*(?<ap>am|pm)?` + // (?!\d): the first digits of a year are no hour
    String.raw`(?:\s*\((?<tz>[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*)\))?`,
  'i',
);
const RESET_IN_RE = /resets?\s+in\s+(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?/i;

/**
 * Reset time named in a limit / usage text, relative to `ref` (the time the message was written).
 * Without a zone in the text, `defaultTz` (the machine zone) is used. Returns epoch ms or null.
 */
export function parseResetTime(text: string | null | undefined, ref: number, defaultTz: string = localTimeZone()): number | null {
  if (!text) return null;
  const rin = RESET_IN_RE.exec(text);
  if (rin && (rin[1] || rin[2] || rin[3])) {
    const ms = (Number(rin[1] ?? 0) * 24 * 60 + Number(rin[2] ?? 0) * 60 + Number(rin[3] ?? 0)) * 60_000;
    return ms > 0 ? ref + ms : null;
  }
  const m = RESET_RE.exec(text);
  if (!m || !m.groups) return null;
  const g = m.groups;
  let h = Number(g.h);
  const mi = g.mi ? Number(g.mi) : 0;
  if (g.ap) {
    if (h < 1 || h > 12) return null;
    const pm = g.ap.toLowerCase() === 'pm';
    if (h === 12) h = pm ? 12 : 0;
    else if (pm) h += 12;
  } else if (!g.mi) {
    return null; // a bare number ("resets 5") is too ambiguous
  }
  if (h > 23 || mi > 59) return null;
  const tz = g.tz && isValidTimeZone(g.tz) ? g.tz : defaultTz;
  const now = zonedParts(ref, tz);

  if (g.mon && g.day) {
    const mo = MONTHS.indexOf(g.mon.slice(0, 3).toLowerCase()) + 1;
    const d = Number(g.day);
    if (mo < 1 || d < 1 || d > 31) return null;
    if (g.year) return zonedTimeToEpoch(Number(g.year), mo, d, h, mi, tz);
    // no year in the text: the one that puts the date nearest to (and normally after) ref
    let best: number | null = null;
    for (const y of [now.y - 1, now.y, now.y + 1]) {
      const t = zonedTimeToEpoch(y, mo, d, h, mi, tz);
      if (t < ref - 2 * 24 * 3600_000) continue;
      if (best === null || t < best) best = t;
    }
    return best;
  }
  // time only: the next occurrence after ref
  let t = zonedTimeToEpoch(now.y, now.mo, now.d, h, mi, tz);
  if (t <= ref - 60_000) {
    const tomorrow = zonedParts(ref + 24 * 3600_000, tz);
    t = zonedTimeToEpoch(tomorrow.y, tomorrow.mo, tomorrow.d, h, mi, tz);
  }
  return t;
}
