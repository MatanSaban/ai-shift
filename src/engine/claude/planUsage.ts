// The limits of the plan, asked from Claude Code directly: the numbers of `/usage` (cliUsage.ts) without its report.
//
// `/usage` also says what the usage went to. For that it reads every conversation of the last seven days, and does so
// again for each account: gigabytes for somebody who works a lot, and minutes on a busy PC. AI-Shift needs the limits
// only, and Claude Code gives them alone to a program that asks for them on its standard input:
//   {"type":"control_request","request_id":"usage","request":{"subtype":"get_usage","skip_behaviors":true}}
// The answer is one line on the standard output. Tried with 2.1.357 (3 s and 3 MB read, instead of 49 s and 8 GB):
// - no conversation begins: there is no message for the model, the answer counts no cost, and nothing is saved;
// - it ends by itself when the standard input is closed, also right behind the request;
// - it asks the servers that `/usage` asks, and it gives the same numbers;
// - without a connection it answers all the same, with the last numbers it has, however old. Only the rows of the
//   server (`limits`) are missing then. `/usage` does not tell the difference at all.
//
// The Agent SDK calls the request experimental (`SDKControlGetUsageRequest` in its types): it can change or go in any
// version. So an answer that is not exactly as expected is no answer, and `/usage` is asked instead, as before.
import path from 'node:path';
import type { UsageWindow } from '../../shared/contract.ts';
import type { UncleanReason, UsageRunParse } from './cliUsage.ts';
import { KEEP_CONVERSATIONS } from './probe.ts';
import { readJson, writeJsonAtomic } from '../util.ts';

const REQUEST_ID = 'usage';
export const PLAN_ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--safe-mode', '--strict-mcp-config', ...KEEP_CONVERSATIONS];
export const PLAN_INPUT = `${JSON.stringify({ type: 'control_request', request_id: REQUEST_ID, request: { subtype: 'get_usage', skip_behaviors: true } })}\n`;
/**
 * It takes 2-5 s, but when the server does not answer, Claude Code itself waits for minutes. Not much shorter than this:
 * a run can be renewing the sign-in of the seat, and one that is cut off in that moment can lose it.
 */
export const PLAN_TIMEOUT_MS = 60_000;

export function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'x';
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);

type WindowHead = Pick<UsageWindow, 'id' | 'kind' | 'model' | 'windowMinutes'>;
const FIVE_HOUR: WindowHead = { id: 'five_hour', kind: 'session', model: null, windowMinutes: 300 };
const SEVEN_DAY: WindowHead = { id: 'seven_day', kind: 'weekly', model: null, windowMinutes: 10080 };
/** the ids are those of the lines of `/usage`, e.g. "Current week (Fable)" */
const perModel = (model: string): WindowHead => ({ id: `seven_day_${slug(model)}`, kind: 'weekly_model', model, windowMinutes: 10080 });
/** `/usage` says "Sonnet only", the row of the server "Sonnet" */
const SONNET = perModel('Sonnet only');
const SONNET_ROW = perModel('Sonnet').id;
/** a moment, not the time of day of some place: without its zone it would be read as the time of this PC */
const MOMENT = /^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:?\d\d)$/;

/**
 * The windows in the answer, or why there are none (`reason`):
 * - `unsupported`: this Claude Code does not know the request; `refused`: it knows it and gave an error;
 * - `no_answer`, `shape`: nothing, or not what is expected here;
 * - `not_current`: only numbers that it still had, of an age it does not say;
 * - `no_plan_limits`, `no_windows`: the account has no such limits, or none that counts now;
 * - `model_turn`: it answered as in a conversation (cannot happen: it was sent no message).
 */
export function parsePlanAnswer(stdout: string): UsageRunParse {
  const none = (reason: string): UsageRunParse => ({ ok: false, forwarded: reason === 'model_turn', windows: [], reason });
  let answer: Obj | null = null;
  for (const line of String(stdout).split(/\r?\n/)) {
    let m: Obj | null = null;
    try { m = obj(JSON.parse(line)); } catch { /* not a message */ }
    if (!m) continue;
    if (m.type === 'assistant' || Number(m.num_turns) > 0 || Number(m.total_cost_usd) > 0) return none('model_turn');
    const r = m.type === 'control_response' ? obj(m.response) : null;
    if (r?.request_id === REQUEST_ID) answer = r;
  }
  if (!answer) return none('no_answer');
  if (answer.subtype !== 'success') return none(answer.error_code === 'unsupported_request' || /^unsupported control request/i.test(String(answer.error)) ? 'unsupported' : 'refused');
  const body = obj(answer.response);
  if (Number(obj(body?.session)?.total_cost_usd) > 0) return none('model_turn');
  if (body?.rate_limits_available === false) return none('no_plan_limits');
  if (body?.rate_limits === null) return none('not_current');
  const limits = obj(body?.rate_limits);
  if (!limits) return none('shape');
  const rows = limits.limits;
  if (rows === undefined || rows === null) return none('not_current');
  if (!Array.isArray(rows)) return none('shape');

  const windows: UsageWindow[] = [];
  let unclean: UncleanReason | null = null;
  /** false = it is there, but not as expected */
  const add = (v: unknown, head: WindowHead): boolean => {
    if (v === undefined || v === null) return true; // no such window now
    const { utilization, resets_at: at } = obj(v) ?? {};
    const resetsAt = at === null ? null : typeof at === 'string' && MOMENT.test(at) ? Date.parse(at) : NaN;
    if (Number.isNaN(resetsAt)) return false;
    if (utilization === null) {
      unclean ??= { reason: 'window_without_percent', keyword: head.id.slice(0, 20) };
      return true;
    }
    if (typeof utilization !== 'number' || !(utilization >= 0)) return false;
    if (!windows.some((w) => w.id === head.id)) windows.push({ ...head, usedPercent: Math.min(100, utilization), resetsAt, exhausted: utilization >= 100 });
    return true;
  };
  const scoped = limits.model_scoped ?? [];
  const asExpected = add(limits.five_hour, FIVE_HOUR) && add(limits.seven_day, SEVEN_DAY)
    && add(limits.seven_day_opus, perModel('Opus')) && add(limits.seven_day_sonnet, SONNET)
    && Array.isArray(scoped) && scoped.every((v) => { const name = obj(v)?.display_name; return typeof name === 'string' && !!name.trim() && add(v, perModel(name.trim())); });
  if (!asExpected) return none('shape');

  // the rows say the same once more: two different percents for one window, and one of them is not what it is taken for
  const confirmed = new Set<UsageWindow>();
  for (const v of rows) {
    const row = obj(v);
    const percent = row?.percent;
    if (!row || typeof percent !== 'number') return none('shape');
    const model = obj(obj(row.scope)?.model)?.display_name;
    const id = row.kind === 'session' ? FIVE_HOUR.id : row.kind === 'weekly_all' ? SEVEN_DAY.id : typeof model === 'string' ? perModel(model).id : null;
    const w = windows.find((x) => x.id === id) ?? (id === SONNET_ROW ? windows.find((x) => x.id === SONNET.id) : undefined);
    if (w ? Math.abs((w.usedPercent ?? 0) - Math.min(100, percent)) > 1 : id === FIVE_HOUR.id || id === SEVEN_DAY.id) return none('shape');
    if (w) confirmed.add(w);
    // a limit that is not shown, and full: an account that stands still can stand because of it
    if (!w && percent >= 100) unclean ??= { reason: 'unknown_limit', keyword: String(row.kind).slice(0, 20) };
  }
  if (!windows.length) return none('no_windows');
  // a number without its row can be anything, say a fraction. The two of all models always need theirs; those of single
  // models are of the same kind as they are, so one row is enough there
  if (!confirmed.size || windows.some((w) => !w.model && !confirmed.has(w))) return none('shape');
  return { ok: true, forwarded: false, windows, reason: null, complete: unclean === null, unclean };
}

export interface Cli { path: string; version: string }
/** One Claude Code: the same file in another version is another one. */
export const cliKey = (cli: Cli): string => `${cli.path}|${cli.version}`;

interface GaveUp extends Cli { reason: string; at: number }

/** After so many tries in a row without an answer a seat is not asked again (one bad moment is one try on every seat) ... */
const MISSES = 3;
/** ... for this long, or until there is another version: it can have been the PC and not the program. */
const AGAIN_MS = 24 * 3600_000;
/** The same when the last try took too long: most likely that was the network or the PC, and it passes sooner. */
const AGAIN_AFTER_TIMEOUT_MS = 3600_000;
/** These two are the answer of the program itself, on every seat: only another version is asked again. A turn of the model costs. */
const FINAL = new Set(['unsupported', 'model_turn']);
/** These say nothing about the program, only about the account or the connection: an answer, but without numbers. */
const NOT_THE_PROGRAM = new Set(['no_plan_limits', 'no_windows', 'not_current']);
/** stands for all seats where a seat is named */
const EVERY = '*';

/** Remembers, also over a restart, which Claude Code does not answer the request: a check must not begin with a try in vain every time. */
export class PlanSupport {
  file: string;
  now: () => number;
  log: (level: 'info', msg: string, data?: unknown) => void;
  /** by seat, or EVERY */
  gaveUp = new Map<string, GaveUp>();
  /** the Claude Code that was asked last: did it ever answer, and by seat how often in a row it did not */
  last = { key: '', answered: false, misses: new Map<string, number>() };

  constructor(dataDir: string, now: () => number, log: PlanSupport['log']) {
    this.file = path.join(dataDir, 'claude-plan-usage.json');
    this.now = now;
    this.log = log;
    for (const [seat, v] of Object.entries(obj(obj(readJson<unknown>(this.file, null))?.gaveUp) ?? {})) {
      const g = obj(v);
      if (g && typeof g.path === 'string' && typeof g.version === 'string' && typeof g.reason === 'string' && typeof g.at === 'number') this.gaveUp.set(seat, g as unknown as GaveUp);
    }
  }

  private save(): void {
    try { writeJsonAtomic(this.file, { version: 1, gaveUp: Object.fromEntries(this.gaveUp) }); } catch { /* known until AI-Shift ends */ }
  }

  private of(cli: Cli): PlanSupport['last'] {
    if (this.last.key !== cliKey(cli)) this.last = { key: cliKey(cli), answered: false, misses: new Map() };
    return this.last;
  }

  /** Is it worth asking this one on this seat? */
  worthAsking(cli: Cli, seat: string): boolean {
    return ![EVERY, seat].some((k) => {
      const g = this.gaveUp.get(k);
      // a time that lies ahead was written while the clock of the PC was wrong: it must not hold until then
      return g && cliKey(g) === cliKey(cli) && (FINAL.has(g.reason) || Math.abs(this.now() - g.at) < (g.reason === 'timeout' ? AGAIN_AFTER_TIMEOUT_MS : AGAIN_MS));
    });
  }

  answered(cli: Cli, seat: string): void {
    const l = this.of(cli);
    if (!l.answered) this.log('info', 'plan limits: Claude Code gives them directly, without `/usage`', { version: cli.version });
    l.answered = true;
    l.misses.delete(seat);
  }

  missed(cli: Cli, seat: string, reason: string): void {
    const l = this.of(cli);
    if (NOT_THE_PROGRAM.has(reason)) { l.misses.delete(seat); return; }
    const final = FINAL.has(reason);
    if (!final) {
      if (reason === 'timeout' && l.answered) return; // it can do it, only the PC or the network was slow
      const misses = (l.misses.get(seat) ?? 0) + 1;
      l.misses.set(seat, misses);
      if (misses < MISSES) return;
      l.misses.delete(seat);
    }
    this.gaveUp.set(final ? EVERY : seat, { path: cli.path, version: cli.version, reason, at: this.now() });
    this.log('info', 'plan limits: this Claude Code does not give them directly, `/usage` is used', { ...(final ? {} : { seat }), version: cli.version, reason });
    this.save();
  }

  /** What was found out on this seat goes with it. */
  forget(seat: string): void {
    this.last.misses.delete(seat);
    if (this.gaveUp.delete(seat)) this.save();
  }
}
