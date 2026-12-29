// `cli_usage` source: the plan usage, read from the official CLI: with a short request (planUsage.ts), and where that
// gives nothing, from what its local `/usage` command prints.
//
// Format of `/usage`:
//   claude -p "/usage" --output-format json --no-session-persistence --safe-mode --strict-mcp-config
//          --settings <KEEP_CONVERSATIONS in probe.ts: the run is long enough to delete old conversations>
// runs as a LOCAL command (result JSON has local_command:"usage", num_turns:0, total_cost_usd:0,
// no model request) and its `result` text holds lines such as
//   Current week (all models): 30% used · resets Dec 9, 8am (Area/City)
//   Current week (Fable): 20% used · resets Dec 9, 8am (Area/City)
// It also analyses the local transcripts of the last seven days: 10-60 s, and minutes on a busy PC with many of
// them. So it is polled rarely and one at a time, and a seat where it took too long is left alone for a while.
// Safety: if a run ever comes back as a model turn (num_turns > 0, cost > 0, no local_command),
// the source switches itself off for that CLI version (persisted) so it can never spend usage.
import fs from 'node:fs';
import path from 'node:path';
import type { UsageWindow } from '../../shared/contract.ts';
import { parseResetTime, localTimeZone } from './limits.ts';
import { cliKey, parsePlanAnswer, PLAN_ARGS, PLAN_INPUT, PLAN_TIMEOUT_MS, PlanSupport, slug } from './planUsage.ts';
import { cleanClaudeEnv, KEEP_CONVERSATIONS, TRY_AGAIN_MS, type ProbeResult, type ProbeRunner } from './probe.ts';
import { readJson, writeJsonAtomic, ensureDir, errText } from '../util.ts';

export const USAGE_ARGS = ['-p', '/usage', '--output-format', 'json', '--no-session-persistence', '--safe-mode', '--strict-mcp-config', ...KEEP_CONVERSATIONS];
/** Default bound of one `/usage` run. One that was cut off gives nothing, and the next one begins from zero: so it gets the time it can need. */
export const USAGE_TIMEOUT_MS = 300_000;
/**
 * `/usage` is not run again on a seat this long after the START of a check in which it took too long: the 1st, the 2nd in a
 * row, every further one. With a check every 10 min it is left out once, three times, five times: a PC on which it
 * does not end in 5 min needs the rest, and three seats that all take too long (15 min) do not follow on each other
 * without a pause. The refresh button runs it all the same.
 */
export const USAGE_BACKOFF_MS = [20 * 60_000, 40 * 60_000, 60 * 60_000];
/** So many checks in a row are left without numbers because Claude Code has only old ones, or gets no answer; then `/usage` is asked again (half an hour: the numbers shown are marked as old by then). */
export const NOT_CURRENT_HOLDS = 3;
/** Claude Code does not ask the server again while its last numbers are younger than this, it gives those (seen with 2.1.357). */
export const CLI_NUMBERS_MAX_AGE_MS = 60_000;
/**
 * A reading lifts a limit stop only when it finished at least this long after the stop. This is about the numbers,
 * not about the length of a run: they can be up to a minute older than the run (CLI_NUMBERS_MAX_AGE_MS), and the
 * server has to have counted what led to the stop. A run can take longer than this, so it alone does not say that
 * the run began after the stop: `limitSuperseded` asks the reading's own start (`dataStartedAt`), which every live
 * reading has.
 */
export const LIMIT_SUPERSEDE_MARGIN_MS = 120_000;

const LINE_RE =
  /^\s*(?:current\s+)?(session|5[- ]?hour|week|weekly|day|daily|month|monthly)\b\s*(?:\(([^)]*)\))?\s*[:·-]\s*(\d+(?:\.\d+)?)\s*%\s*(used|left|remaining)?(.*)$/i;

/** The start of a window line (also one without a percent, e.g. "Current session: limit reached"). */
const WINDOW_HEAD = /^\s*(?:current\s+)?(session|5[- ]?hour|week|weekly|day|daily|month|monthly)\b/i;
/** Words of a limit that is not a percent line. */
const LIMIT_WORDS = /\blimit\b|rate.?limit|exceeded|exhausted|reached/i;
/** The usage block ends where the "What's contributing" analysis starts. */
const BLOCK_END = /contribut/i;

/**
 * Did the parser understand the whole usage block? false when a line of it starts like a window
 * line but is not one (no percent), or speaks of a limit without being a window line. Only a clean reading
 * may lift a limit stop by the ABSENCE of its window (`limitSuperseded`). Lines after the analysis heading
 * are not looked at.
 */
export function usageTextClean(text: string): boolean {
  return usageTextCheck(text) === null;
}

/** Why a reading is not clean: a reason code and the matched keyword only (never the line). */
export interface UncleanReason { reason: 'window_without_percent' | 'limit_word' | 'unknown_limit'; keyword: string }

/** usageTextClean with its reason; null = clean. */
export function usageTextCheck(text: string): UncleanReason | null {
  for (const line of String(text).split(/\r?\n/)) {
    if (BLOCK_END.test(line)) break;
    if (LINE_RE.test(line)) continue;
    const head = WINDOW_HEAD.exec(line);
    if (head) return { reason: 'window_without_percent', keyword: head[1].slice(0, 20) };
    const word = LIMIT_WORDS.exec(line);
    if (word) return { reason: 'limit_word', keyword: word[0].slice(0, 20) };
  }
  return null;
}

/** Parse the `/usage` text into windows. Tolerates extra lines, missing reset parts, "% left". */
export function parseUsageText(text: string, ref: number, defaultTz: string = localTimeZone()): UsageWindow[] {
  const out: UsageWindow[] = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    const m = LINE_RE.exec(rawLine);
    if (!m) continue;
    const period = m[1].toLowerCase();
    const label = (m[2] ?? '').trim();
    let pct = Number(m[3]);
    if (m[4] && /left|remaining/i.test(m[4])) pct = 100 - pct;
    pct = Math.max(0, Math.min(100, pct));
    const rest = m[5] ?? '';
    const resetsAt = /resets?/i.test(rest) ? parseResetTime(rest, ref, defaultTz) : null;
    const allModels = !label || /^all( models)?$/i.test(label);
    let w: UsageWindow;
    if (period.startsWith('session') || period.startsWith('5')) {
      w = { id: allModels ? 'five_hour' : `five_hour_${slug(label)}`, kind: 'session', model: allModels ? null : label, windowMinutes: 300, usedPercent: pct, resetsAt, exhausted: pct >= 100 };
    } else if (period.startsWith('week')) {
      w = allModels
        ? { id: 'seven_day', kind: 'weekly', model: null, windowMinutes: 10080, usedPercent: pct, resetsAt, exhausted: pct >= 100 }
        : { id: `seven_day_${slug(label)}`, kind: 'weekly_model', model: label, windowMinutes: 10080, usedPercent: pct, resetsAt, exhausted: pct >= 100 };
    } else {
      const minutes = period.startsWith('day') || period.startsWith('daily') ? 1440 : null;
      w = { id: `${slug(period)}${allModels ? '' : '_' + slug(label)}`, kind: 'other', model: allModels ? null : label, windowMinutes: minutes, usedPercent: pct, resetsAt, exhausted: pct >= 100 };
    }
    if (!out.some((x) => x.id === w.id)) out.push(w);
  }
  return out;
}

export interface UsageRunParse {
  ok: boolean;
  /** true when the CLI treated the text as a model prompt: the source must switch itself off */
  forwarded: boolean;
  windows: UsageWindow[];
  reason: string | null;
  /** usageTextClean of the result text (false when not ok) */
  complete?: boolean;
  /** why it is not complete (reason code + keyword only) */
  unclean?: UncleanReason | null;
}

export function parseUsageJson(stdout: string, ref: number, defaultTz?: string): UsageRunParse {
  let j: Record<string, unknown> | null = null;
  const s = stdout.trim();
  for (const candidate of [s, s.slice(s.indexOf('{')), s.split(/\r?\n/).filter(Boolean).pop() ?? '']) {
    try {
      const v = JSON.parse(candidate);
      if (v && typeof v === 'object') { j = v as Record<string, unknown>; break; }
    } catch { /* next */ }
  }
  if (!j) return { ok: false, forwarded: false, windows: [], reason: 'not_json' };
  const turns = typeof j.num_turns === 'number' ? j.num_turns : 0;
  const cost = typeof j.total_cost_usd === 'number' ? j.total_cost_usd : 0;
  const local = j.local_command;
  if (turns > 0 || cost > 0 || (local !== undefined && local !== 'usage')) {
    return { ok: false, forwarded: true, windows: [], reason: `model_turn turns=${turns} cost=${cost}` };
  }
  if (j.is_error === true) return { ok: false, forwarded: false, windows: [], reason: 'cli_error' };
  const text = typeof j.result === 'string' ? j.result : '';
  const windows = parseUsageText(text, ref, defaultTz);
  if (!windows.length) return { ok: false, forwarded: local === undefined, windows: [], reason: 'no_windows' };
  const unclean = usageTextCheck(text);
  return { ok: true, forwarded: false, windows, reason: null, complete: unclean === null, unclean };
}

// ---- poller -----------------------------------------------------------------------------

export interface CliUsageSeat {
  key: string;               // account id
  configDir: string | null;  // null = default CLI login (seat A)
}

export interface CliUsageState {
  windows: UsageWindow[];
  dataAt: number | null;      // when the numbers were read (epoch ms)
  /** when the run that produced `dataAt` started: the numbers are hardly older. 0 = they can be of any age (they lift no limit stop); null for a restored snapshot */
  dataStartedAt?: number | null;
  /** the run's usage block was fully understood (usageTextClean); false / absent for a restored snapshot */
  complete?: boolean;
  lastRunAt: number | null;
  error: string | null;
  /** loaded from the persisted snapshot at start, not read live yet (shown as stale) */
  restored: boolean;
  /** `/usage` runs in a row that took too long, and until when it is not run again because of that */
  tooLong?: number;
  notBefore?: number;
  /** the Claude Code (cliKey) that has given current numbers of this seat directly, and the checks in a row since then in which it had only old ones, or got no answer in time */
  direct?: string;
  held?: number;
}

export interface CliUsageOptions {
  enabled: boolean;
  /** false = never run the CLI, only show the persisted snapshot (cli.ts snapshot --no-live) */
  live?: boolean;
  dataDir: string;
  env: Record<string, string | undefined>;
  probe: ProbeRunner;
  now: () => number;
  log: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: unknown) => void;
  resolveCli: () => { path: string; version: string } | null;
  onUpdate: () => void;
  /** identity guard: false = these numbers do not belong to the seat's account (never shown or persisted) */
  accept?: (key: string, windows: UsageWindow[]) => boolean;
  /** asked after a good run, before `accept`; false = the seat's account cannot be told right now (a repeat sign-in is under way): the run is dropped, the last numbers stay */
  confirm?: (key: string) => Promise<boolean>;
  /** called right before a seat's run (the links to the shared settings are repaired there); false = nothing may run on the seat now; must not throw */
  prepare?: (key: string) => boolean;
  intervalMs?: number;       // >= 5 min
  onDemandMinMs?: number;    // >= 60 s
  timeoutMs?: number;
}

interface BreakerFile { disabled: { version: string; reason: string; at: number } | null }
// fromSeat marks entries read through a seat dir; older entries came from the default ~/.claude login
// (whose identity is not trustworthy, see "seats" in index.ts) and are dropped on load.
interface SnapshotFile { version: 1; seats: Record<string, { windows: UsageWindow[]; dataAt: number; fromSeat?: boolean }> }

export class CliUsagePoller {
  opts: CliUsageOptions;
  intervalMs: number;
  onDemandMinMs: number;
  seats: CliUsageSeat[] = [];
  state = new Map<string, CliUsageState>();
  queue: string[] = [];
  running = false;
  breakerFile: string;
  snapshotFile: string;
  stopped = false;
  /** seat whose run is in flight (a seat never has two overlapping runs) */
  current: string | null = null;
  /** seats whose next run the user asked for */
  asked = new Set<string>();
  plan: PlanSupport;

  constructor(opts: CliUsageOptions) {
    this.opts = opts;
    this.intervalMs = Math.max(5 * 60_000, opts.intervalMs ?? 10 * 60_000);
    this.onDemandMinMs = Math.max(60_000, opts.onDemandMinMs ?? 60_000);
    this.breakerFile = path.join(opts.dataDir, 'claude-cli-usage.json');
    this.snapshotFile = path.join(opts.dataDir, 'claude-cli-usage-state.json');
    this.plan = new PlanSupport(opts.dataDir, opts.now, opts.log);
    if (opts.enabled) this.restore();
  }

  /** Last persisted numbers per seat, so the bar is not empty during the first run. */
  restore(): void {
    const f = readJson<Partial<SnapshotFile>>(this.snapshotFile, {});
    if (!f.seats || typeof f.seats !== 'object') return;
    let dropped = false;
    for (const [k, v] of Object.entries(f.seats)) {
      if (v && v.fromSeat !== true) { dropped = true; continue; }
      if (!v || !Array.isArray(v.windows) || typeof v.dataAt !== 'number') continue;
      this.state.set(k, { windows: v.windows, dataAt: v.dataAt, dataStartedAt: null, lastRunAt: null, error: null, restored: true });
    }
    if (dropped) this.persist();
  }

  /** Drop everything known about a seat (e.g. before a new sign-in). */
  forget(key: string): void {
    this.state.delete(key);
    this.asked.delete(key);
    this.plan.forget(key);
    this.queue = this.queue.filter((k) => k !== key);
    this.persist();
  }

  persist(): void {
    const seats: SnapshotFile['seats'] = {};
    for (const [k, v] of this.state) if (v.dataAt !== null && v.windows.length) seats[k] = { windows: v.windows, dataAt: v.dataAt, fromSeat: true };
    try { writeJsonAtomic(this.snapshotFile, { version: 1, seats } satisfies SnapshotFile); } catch { /* next run */ }
  }

  setSeats(seats: CliUsageSeat[]): void {
    this.seats = seats;
  }

  get(key: string): CliUsageState | null {
    return this.state.get(key) ?? null;
  }

  /** Switched off when disabled by option or tripped for the current CLI version. */
  disabledReason(): string | null {
    if (!this.opts.enabled) return 'off';
    const b = readJson<BreakerFile>(this.breakerFile, { disabled: null });
    const cli = this.opts.resolveCli();
    if (!cli) return 'no_cli';
    if (b.disabled && b.disabled.version === cli.version) return `tripped:${b.disabled.reason}`;
    return null;
  }

  /** Periodic: queue every seat whose last run is older than the interval. */
  tick(): void {
    const now = this.opts.now();
    for (const s of this.seats) {
      const st = this.state.get(s.key);
      if (!st || st.lastRunAt === null || now - st.lastRunAt >= this.intervalMs) this.enqueue(s.key);
    }
  }

  /** On demand (refresh button): at most once per onDemandMinMs per seat. */
  request(key?: string): void {
    const now = this.opts.now();
    for (const s of this.seats) {
      if (key && s.key !== key) continue;
      const st = this.state.get(s.key);
      if (!st || st.lastRunAt === null || now - st.lastRunAt >= this.onDemandMinMs) this.enqueue(s.key, true);
    }
  }

  enqueue(key: string, asked = false): void {
    if (this.stopped || this.opts.live === false || this.disabledReason()) return;
    if (this.current === key) return; // never two runs for the same seat
    if (asked) this.asked.add(key);
    if (this.queue.includes(key)) return;
    this.queue.push(key);
    void this.drain();
  }

  async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length && !this.stopped) {
        const key = this.queue.shift() as string;
        const seat = this.seats.find((s) => s.key === key);
        if (!seat) continue;
        this.current = key;
        try { await this.runOne(seat); } finally { this.current = null; }
      }
    } finally {
      this.running = false;
    }
  }

  /** One reading of a seat: the short request, and `/usage` when that gives nothing (at most two programs, one after the other). */
  async runOne(seat: CliUsageSeat): Promise<void> {
    const asked = this.asked.delete(seat.key);
    const cli = this.opts.resolveCli();
    if (!cli || this.disabledReason()) return;
    const started = this.opts.now();
    const prev: CliUsageState = this.state.get(seat.key) ?? { windows: [], dataAt: null, lastRunAt: null, error: null, restored: false };
    prev.lastRunAt = started;
    this.state.set(seat.key, prev);
    const cwd = path.join(this.opts.dataDir, 'probe-cwd');
    // asked before each of the two: the seat can be gone since the first one
    const run = async (args: string[], timeoutMs: number, input?: string): Promise<ProbeResult | null> => {
      const may = this.seats.some((s) => s.key === seat.key) && this.opts.prepare?.(seat.key) !== false;
      return may ? this.opts.probe(cli.path, args, { env: cleanClaudeEnv(this.opts.env, seat.configDir), cwd, timeoutMs, ...(input === undefined ? {} : { input }) }) : null;
    };
    const nothingRan = (): void => {
      // nothing is known then: the last numbers stay, and the seat is due again soon
      prev.error ??= 'not_run';
      prev.lastRunAt = started - this.intervalMs + TRY_AGAIN_MS;
      this.opts.onUpdate();
    };
    try {
      ensureDir(cwd);
      let r: ProbeResult | null = null;
      let parsed: UsageRunParse | null = null;
      let begun = started;
      if (this.plan.worthAsking(cli, seat.key)) {
        r = await run(PLAN_ARGS, PLAN_TIMEOUT_MS, PLAN_INPUT);
        if (this.stopped) return; // the run was ended with the app
        if (!r || r.notRun) return nothingRan();
        const answer = parsePlanAnswer(r.stdout);
        // a whole answer counts also when the program did not end behind it and was cut off
        if (answer.ok && (r.code === 0 || r.timedOut)) {
          parsed = answer;
          this.plan.answered(cli, seat.key);
          prev.direct = cliKey(cli);
          prev.held = 0;
        } else {
          // a turn of the model counts also in a run that was cut off: it costs, and may not happen a second time
          const reason = answer.forwarded ? 'model_turn' : r.timedOut ? 'timeout' : r.code !== 0 && (answer.ok || answer.reason === 'no_answer') ? `exit ${r.code}` : answer.reason ?? 'shape';
          this.opts.log('info', 'cli_usage: no plan limits from the short request', { seat: seat.key, reason });
          this.plan.missed(cli, seat.key, reason);
          // The server was not reached, or did not say so. `/usage` prints the last numbers then as if they were new (after
          // its long work): they can be from before a limit stop, so they are shown, but never lift one
          if (reason === 'not_current' || reason === 'timeout') {
            begun = 0;
            // they do not take the place of current ones either; that this Claude Code gives those on this seat is known
            // only when it has done so before. Not for ever: the server can also have stopped sending what marks them,
            // and then `/usage` is all there is
            if (prev.direct === cliKey(cli) && !asked) {
              prev.held = (prev.held ?? 0) + 1;
              if (prev.held >= NOT_CURRENT_HOLDS) prev.direct = undefined;
              prev.error = reason;
              this.opts.onUpdate();
              return;
            }
          }
        }
      }
      if (!parsed) {
        if (!asked && this.opts.now() < (prev.notBefore ?? 0)) {
          prev.error ??= 'timeout';
          this.opts.onUpdate();
          return;
        }
        const timeoutMs = this.opts.timeoutMs ?? USAGE_TIMEOUT_MS;
        r = await run(USAGE_ARGS, timeoutMs);
        if (this.stopped) return;
        if (!r || r.notRun) return nothingRan();
        parsed = parseUsageJson(r.stdout, this.opts.now());
        prev.tooLong = r.timedOut ? (prev.tooLong ?? 0) + 1 : 0;
        prev.notBefore = 0;
        if (prev.tooLong) {
          const wait = USAGE_BACKOFF_MS[Math.min(prev.tooLong, USAGE_BACKOFF_MS.length) - 1];
          prev.notBefore = started + wait;
          this.opts.log('warn', 'cli_usage: `/usage` took too long and is left out on this seat for a while', { seat: seat.key, inARow: prev.tooLong, limitSec: timeoutMs / 1000, againAfterMin: Math.round((prev.notBefore - this.opts.now()) / 60_000) });
        }
      }
      if (parsed.forwarded) {
        writeJsonAtomic(this.breakerFile, { disabled: { version: cli.version, reason: parsed.reason ?? 'forwarded', at: this.opts.now() } });
        this.opts.log('warn', 'cli_usage switched off: /usage was not handled locally', { version: cli.version, reason: parsed.reason });
        prev.error = 'usage.cli_forwarded';
      } else if (parsed.ok && this.opts.confirm && !(await this.opts.confirm(seat.key))) {
        this.opts.log('info', 'cli_usage run dropped: a sign-in is under way in this seat', { seat: seat.key });
      } else if (parsed.ok && this.opts.accept && !this.opts.accept(seat.key, parsed.windows)) {
        prev.windows = [];
        prev.dataAt = null;
        prev.dataStartedAt = null;
        prev.complete = false;
        prev.restored = false;
        // said once: the seat is asked again at every check
        if (prev.error !== 'seat.wrong_account') this.opts.log('warn', 'cli_usage numbers do not match the seat account: discarded', { seat: seat.key });
        prev.error = 'seat.wrong_account';
        this.persist();
      } else if (parsed.ok) {
        prev.windows = parsed.windows;
        prev.dataAt = this.opts.now();
        prev.dataStartedAt = begun;
        prev.complete = parsed.complete === true;
        // once per run (never per rebuild): why this reading cannot lift a stop by absence
        if (parsed.unclean) this.opts.log('info', 'cli_usage reading not clean', { seat: seat.key, reason: parsed.unclean.reason, keyword: parsed.unclean.keyword });
        prev.error = null;
        prev.restored = false;
        this.persist();
      } else {
        prev.error = r?.timedOut ? 'timeout' : parsed.reason ?? `exit ${r?.code}`;
        this.opts.log('warn', 'cli_usage run failed', { seat: seat.key, error: prev.error });
      }
    } catch (err) {
      prev.error = errText(err);
      this.opts.log('warn', 'cli_usage run threw', { seat: seat.key, error: prev.error });
    }
    this.opts.onUpdate();
  }

  stop(): void {
    this.stopped = true;
    this.queue = [];
  }
}

/** Remove a tripped breaker (e.g. after a CLI update proved it works again). Exposed for tests / tools. */
export function resetCliUsageBreaker(dataDir: string): void {
  try { fs.unlinkSync(path.join(dataDir, 'claude-cli-usage.json')); } catch { /* none */ }
}

/** A fresh verified reading (not restored, not stale) as `buildUsage` hands it to `limitSuperseded`. */
export interface FreshUsage { windows: UsageWindow[]; dataAt: number; startedAt: number | null; /** usageTextClean */ complete: boolean }

/**
 * Does this fresh reading lift the limit stop of `limitAt` whose overlay window is `lw` (the window
 * `limitWindow` builds: `five_hour`, `seven_day`, `seven_day_<model>`, `spend` or the unknown `limit`)?
 * - the reading ended at least LIMIT_SUPERSEDE_MARGIN_MS after the stop, and (when its start is known) even the oldest
 *   numbers it can hold are from after it;
 * - the reading has live windows at all (an empty one proves nothing);
 * - known window: absent from the reading (e.g. no five-hour window right after a renewal) while no other
 *   window of the same kind is full and the reading is clean, or present, not exhausted and below
 *   100 % (a null percent does not count);
 * - unknown type (`limit`): only a clean reading in which NO live window is exhausted or at 100 %;
 * - `spend` (extra-usage / spend cap): never, a reading does not hold it.
 * A reading that still shows the window exhausted keeps the overlay (unchanged behaviour).
 */
export function limitSuperseded(lw: UsageWindow, limitAt: number, fresh: FreshUsage, now: number): boolean {
  if (fresh.dataAt - limitAt < LIMIT_SUPERSEDE_MARGIN_MS) return false;
  if (fresh.startedAt !== null && fresh.startedAt - CLI_NUMBERS_MAX_AGE_MS <= limitAt) return false;
  if (lw.id === 'spend') return false;
  const live = fresh.windows.filter((w) => w.resetsAt === null || w.resetsAt > now);
  if (!live.length) return false;
  // the unknown-type and the absence rules conclude from what is NOT in the reading: only a clean one
  if (lw.id === 'limit') return fresh.complete && !live.some(windowFull);
  const same = live.find((w) => w.id === lw.id);
  // absent: only when no window of the same kind is full either (a model name in the stop message can slug
  // differently from the `/usage` label, e.g. "Fable 5" vs "Fable": the id would look absent)
  if (!same) return fresh.complete && !live.some((w) => w.kind === lw.kind && windowFull(w));
  return !windowFull(same) && same.usedPercent !== null;
}

function windowFull(w: UsageWindow): boolean {
  return w.exhausted || (w.usedPercent !== null && w.usedPercent >= 100);
}

/**
 * Does a later fresh reading show the window of a LIFTED stop full again (then the lift is undone)?
 * Present and full; for the unknown type, any live window full.
 */
export function limitReexhausted(lw: UsageWindow, fresh: FreshUsage, now: number): boolean {
  const live = fresh.windows.filter((w) => w.resetsAt === null || w.resetsAt > now);
  if (lw.id === 'limit') return live.some(windowFull);
  const same = live.find((w) => w.id === lw.id);
  return !!same && windowFull(same);
}
