// The short request for the limits of the plan (planUsage.ts), what happens when it gives nothing, and a `/usage` run
// that takes too long.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { ProviderContext } from '../../../src/shared/contract.ts';
import { deriveHealth } from '../../../src/engine/health.ts';
import { createClaudeProvider } from '../../../src/engine/claude/index.ts';
import { CliUsagePoller, NOT_CURRENT_HOLDS, parseUsageText, USAGE_ARGS, USAGE_BACKOFF_MS, USAGE_TIMEOUT_MS } from '../../../src/engine/claude/cliUsage.ts';
import { parsePlanAnswer, PLAN_ARGS, PLAN_INPUT, PLAN_TIMEOUT_MS } from '../../../src/engine/claude/planUsage.ts';
import { cleanClaudeEnv, execProbe, type ProbeResult, type ProbeRunner } from '../../../src/engine/claude/probe.ts';
import { seatDirFor } from '../../../src/engine/claude/seats.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { ACC_A, buildClaudeFixture, isPlanRequest, OLD_CLI, ORG_A, planAnswer, signInSeat, TASK_STOPPED } from './fixture.ts';
import { tempDir } from '../core/tmp.ts';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = Date.parse('2026-12-29T12:35:00Z');
const RESET = '2027-01-04T19:00:00+00:00';
const RESET_AT = Date.parse(RESET);

/** `rate_limits` of 2.1.357 as it was really answered, without the parts that nobody reads */
const REAL = {
  five_hour: null,
  seven_day: { utilization: 10, utilization_precise: 9.9, resets_at: RESET, limit_dollars: null, locked_reason: null },
  seven_day_oauth_apps: null, seven_day_opus: null, seven_day_sonnet: null, seven_day_cowork: null, iguana_necktie: null,
  extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null, currency: null },
  limits: [
    { kind: 'weekly_all', group: 'weekly', percent: 10, severity: 'normal', resets_at: RESET, scope: null, is_active: false, percent_precise: 9.9 },
    { kind: 'weekly_scoped', group: 'weekly', percent: 17, severity: 'normal', resets_at: RESET, scope: { model: { id: null, display_name: 'Fable' }, surface: null }, is_active: true, scope_key: 'fable' },
  ],
  model_scoped: [{ display_name: 'Fable', utilization: 17, utilization_precise: 16.5, resets_at: RESET }],
};
/** the same without a connection: the last numbers, and no rows of the server */
const OLD_NUMBERS = (({ limits, ...rest }) => rest)(REAL);
const USAGE_TEXT = `You are currently using your subscription to power your Claude Code usage

Current week (all models): 10% used · day 1 of 7 · resets Jan 4, 2027, 9pm (Asia/Jerusalem)
Current week (Fable): 17% used · resets Jan 4, 2027, 9pm (Asia/Jerusalem)`;
const USAGE_ANSWER: ProbeResult = { code: 0, stdout: JSON.stringify({ num_turns: 0, total_cost_usd: 0, local_command: 'usage', result: USAGE_TEXT }), stderr: '', timedOut: false };
const CUT_OFF: ProbeResult = { code: null, stdout: '', stderr: '', timedOut: true };
const SONNET_ROW = (percent: number) => ({ kind: 'weekly_scoped', percent, resets_at: RESET, scope: { model: { display_name: 'Sonnet' } } });
const parse = (limits: unknown, body?: Record<string, unknown>) => parsePlanAnswer(planAnswer(limits, body).stdout);

// ---- the answer ---------------------------------------------------------------------------

test('the answer to the short request gives the windows that `/usage` prints at the same moment', () => {
  const r = parse(REAL);
  assert.deepEqual([r.ok, r.complete, r.reason, r.forwarded], [true, true, null, false]);
  assert.deepEqual(r.windows, parseUsageText(USAGE_TEXT, NOW));
  assert.deepEqual(r.windows.map((w) => [w.id, w.kind, w.model, w.windowMinutes, w.usedPercent, w.resetsAt, w.exhausted]), [
    ['seven_day', 'weekly', null, 10080, 10, RESET_AT, false],
    ['seven_day_fable', 'weekly_model', 'Fable', 10080, 17, RESET_AT, false],
  ]);
});

test('every window has the id of its `/usage` line; a full one is exhausted, one that has not begun has no reset', () => {
  const r = parse({
    five_hour: { utilization: 0, resets_at: null }, seven_day: { utilization: 100, resets_at: RESET },
    seven_day_sonnet: { utilization: 3.4, resets_at: RESET }, seven_day_opus: { utilization: 104, resets_at: RESET },
    limits: [{ kind: 'session', percent: 0 }, { kind: 'weekly_all', percent: 100 }], model_scoped: [],
  });
  const text = parseUsageText('Current session: 0% used\nCurrent week (all models): 100% used\nCurrent week (Opus): 100% used\nCurrent week (Sonnet only): 3.4% used', NOW);
  assert.deepEqual(r.windows.map((w) => ({ ...w, resetsAt: null })), text);
  assert.deepEqual(r.windows.map((w) => w.resetsAt), [null, RESET_AT, RESET_AT, RESET_AT]);
  assert.equal(r.complete, true);
});

test('an answer that is not as expected is none: never a crash, never a number from it', () => {
  const week = (o: Record<string, unknown>) => ({ ...REAL, seven_day: { ...REAL.seven_day, ...o } });
  const reasons: Array<[string, string]> = [
    ['no_answer', ''], ['no_answer', 'not json\n{"type":"system","subtype":"init"}\n[]\n"x"\nnull\n'],
    ['no_answer', planAnswer(REAL).stdout.replace('"request_id":"usage"', '"request_id":"another"')],
    ['unsupported', OLD_CLI.stdout],
    ['unsupported', '{"type":"control_response","response":{"subtype":"error","request_id":"usage","error":"Unsupported control request subtype: get_usage"}}'],
    ['refused', '{"type":"control_response","response":{"subtype":"error","request_id":"usage","error":"boom"}}'],
    ['shape', '{"type":"control_response","response":{"subtype":"success","request_id":"usage"}}'],
    ['shape', '{"type":"control_response","response":{"subtype":"success","request_id":"usage","response":[1]}}'],
    ['model_turn', `{"type":"assistant","message":{}}\n${planAnswer(REAL).stdout}`],
    ['model_turn', `${planAnswer(REAL).stdout}{"type":"result","num_turns":1}`],
  ];
  for (const [reason, stdout] of reasons) assert.deepEqual([parsePlanAnswer(stdout).reason, parsePlanAnswer(stdout).windows], [reason, []], stdout.slice(0, 80));
  assert.equal(parse(REAL, { session: { total_cost_usd: 0.01 } }).reason, 'model_turn');
  assert.equal(parse(null, { rate_limits_available: false }).reason, 'no_plan_limits', 'an API key');
  // no connection: its last numbers, and nothing that says how old they are
  assert.equal(parse(null).reason, 'not_current');
  assert.equal(parse(OLD_NUMBERS).reason, 'not_current');
  assert.equal(parse({ ...REAL, limits: null }).reason, 'not_current');
  assert.equal(parse({ limits: [], model_scoped: [] }).reason, 'no_windows');
  for (const [what, limits] of Object.entries({
    'not an object': [1], 'rows of another kind': { ...REAL, limits: {} }, 'a row that is none': { ...REAL, limits: [null] }, 'a row without a percent': { ...REAL, limits: [{ kind: 'weekly_all' }] },
    'a percent as text': week({ utilization: '10' }), 'no percent': week({ utilization: undefined }), 'below zero': week({ utilization: -1 }),
    'a fraction, while the row has a percent': week({ utilization: 0.1 }), 'another number than the row': week({ utilization: 12 }),
    'a reset that is no date': week({ resets_at: 'Jan 4, 9pm' }), 'a reset as a number': week({ resets_at: Date.UTC(2026, 11, 28, 19) / 1000 }), 'a date that does not exist': week({ resets_at: '2027-99-99T00:00:00Z' }), 'no reset at all': week({ resets_at: undefined }),
    'a reset without a time zone': week({ resets_at: '2027-01-04T19:00:00' }),
    'a window that is a list': { ...REAL, seven_day: [] }, 'a row of the week without its window': { ...REAL, seven_day: null }, 'a row of the session without its window': { ...REAL, limits: [...REAL.limits, { kind: 'session', percent: 5 }] },
    'a row of a model that says another number': { ...REAL, limits: [REAL.limits[0], { ...REAL.limits[1], percent: 50 }] },
    'the same for Sonnet, whose row has a shorter name': { ...REAL, seven_day_sonnet: { utilization: 3, resets_at: RESET }, limits: [...REAL.limits, SONNET_ROW(50)] },
    'a fraction, and no rows': { ...week({ utilization: 0.97 }), limits: [], model_scoped: [] }, 'a fraction for a model, and no rows': { limits: [], model_scoped: [{ ...REAL.model_scoped[0], utilization: 0.97 }] },
    'the week without its row': { ...REAL, limits: [REAL.limits[1]] }, 'the session without its row': { ...REAL, five_hour: { utilization: 3, resets_at: RESET } },
    'models of another form': { ...REAL, model_scoped: { Fable: 17 } }, 'a model without a name': { ...REAL, model_scoped: [{ utilization: 17, resets_at: RESET }] },
  })) assert.deepEqual([parse(limits).reason, parse(limits).windows], ['shape', []], what);
  // the zone can be written in another way
  for (const at of ['2027-01-04T19:00:00Z', '2027-01-04T19:00:00.000000+00:00', '2027-01-04T21:00:00+02:00', '2027-01-04T14:00:00-0500']) assert.equal(parse(week({ resets_at: at })).windows[0]?.resetsAt, RESET_AT, at);
});

test('a reading that leaves something open is not clean: it cannot lift a stop by what is missing in it', () => {
  const unknownPercent = parse({ ...REAL, model_scoped: [...REAL.model_scoped, { display_name: 'Opus', utilization: null, resets_at: null }] });
  assert.deepEqual([unknownPercent.ok, unknownPercent.complete, unknownPercent.unclean], [true, false, { reason: 'window_without_percent', keyword: 'seven_day_opus' }]);
  const row = (percent: number) => parse({ ...REAL, limits: [...REAL.limits, { kind: 'weekly_scoped', percent, resets_at: RESET, scope: { surface: { display_name: 'Cowork' } } }] });
  assert.deepEqual([row(100).ok, row(100).complete, row(100).unclean], [true, false, { reason: 'unknown_limit', keyword: 'weekly_scoped' }], 'a full limit that is not shown');
  assert.deepEqual([row(40).ok, row(40).complete], [true, true], 'one that is not full stops nobody');
  const sonnet = parse({ ...REAL, seven_day_sonnet: { utilization: 100, resets_at: RESET }, limits: [...REAL.limits, SONNET_ROW(100)] });
  assert.deepEqual([sonnet.windows.map((w) => w.id), sonnet.complete], [['seven_day', 'seven_day_sonnet_only', 'seven_day_fable'], true], 'the full row is the one of the window that is shown');
});

// ---- the poller ---------------------------------------------------------------------------

/** A poller on a clock of its own; `cli.plan` and `cli.usage` = what Claude Code says next, `only` = what it says to the short request on one seat. */
function poller(o: { seats?: string[]; dataDir?: string; now?: number; cli?: { path: string; version: string } } = {}) {
  const dataDir = o.dataDir ?? tempDir('shift-plan-');
  const clock = { now: o.now ?? NOW };
  const cli = { path: 'claude.exe', version: '2.1.357', ...o.cli, plan: planAnswer(REAL) as ProbeResult | Error, usage: USAGE_ANSWER };
  const runs: Array<{ what: 'plan' | 'usage'; seat: string; args: string[]; opts: Parameters<ProbeRunner>[2] }> = [];
  const during: { plan?: () => void } = {};
  const only: Record<string, ProbeResult> = {};
  const probe: ProbeRunner = async (_file, args, opts) => {
    const what = isPlanRequest(args) ? 'plan' as const : 'usage' as const;
    runs.push({ what, seat: opts.env.CLAUDE_CONFIG_DIR, args, opts });
    if (what === 'plan') during.plan?.();
    const r = (what === 'plan' && only[path.win32.basename(opts.env.CLAUDE_CONFIG_DIR)]) || cli[what];
    if (r instanceof Error) throw r;
    return r;
  };
  const logs: Array<{ level: string; msg: string; data: Record<string, unknown> }> = [];
  const p = new CliUsagePoller({
    enabled: true, dataDir, env: { PATH: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'secret' }, probe, now: () => clock.now, onUpdate: () => {},
    log: (level, msg, data) => void logs.push({ level, msg, data: data as Record<string, unknown> }),
    resolveCli: () => ({ path: cli.path, version: cli.version }),
  });
  const seats = (o.seats ?? ['a']).map((k) => ({ key: k, configDir: `C:\\seats\\${k}` }));
  p.setSeats(seats);
  const settle = async () => { while (p.running) await new Promise((r) => setTimeout(r, 1)); };
  /** `ms` later the next check, waited for; what ran in it */
  const check = async (ms = 10 * MIN): Promise<string> => { clock.now += ms; const n = runs.length; p.tick(); await settle(); return runs.slice(n).map((r) => r.what).join(' '); };
  /** the user presses the refresh button */
  const refresh = async (ms = MIN): Promise<string> => { clock.now += ms; const n = runs.length; p.request('a'); await settle(); return runs.slice(n).map((r) => r.what).join(' '); };
  return { p, dataDir, clock, cli, only, runs, during, logs, seats, check, refresh, said: (text: string) => logs.filter((l) => l.msg.includes(text)) };
}

test('the short request comes first, and when it answers, `/usage` does not run', async () => {
  const s = poller({ seats: ['a', 'b'] });
  assert.equal(await s.check(0), 'plan plan');
  const [run] = s.runs;
  assert.deepEqual(run.args, PLAN_ARGS);
  assert.equal(run.args.includes('/usage'), false);
  for (const flag of ['--no-session-persistence', '--safe-mode', '--strict-mcp-config', '{"cleanupPeriodDays":36500}']) assert.ok(run.args.includes(flag), flag);
  assert.deepEqual(JSON.parse(run.opts.input!), { type: 'control_request', request_id: 'usage', request: { subtype: 'get_usage', skip_behaviors: true } });
  assert.equal(run.opts.input!.split('\n').length, 2, 'one line, and no message for the model');
  assert.equal(run.opts.timeoutMs, PLAN_TIMEOUT_MS);
  assert.deepEqual(run.opts.env, { PATH: 'x', CLAUDE_CONFIG_DIR: 'C:\\seats\\a' });
  const a = s.p.get('a')!;
  assert.deepEqual([a.windows.length, a.dataAt, a.dataStartedAt, a.complete, a.error, a.restored], [2, NOW, NOW, true, null, false]);
  assert.equal(await s.check(), 'plan plan');
  assert.equal(s.said('gives them directly').length, 1, 'said once, not for each account and check');
  assert.deepEqual(s.said('gives them directly')[0].data, { version: '2.1.357' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dataDir, 'claude-cli-usage-state.json'), 'utf8')).seats.b.windows[1].resetsAt, RESET_AT);
});

test('whatever goes wrong with the short request, `/usage` runs in the same check and its numbers count', async () => {
  const wrong: Record<string, ProbeResult> = {
    unsupported: OLD_CLI, 'exit 1': { code: 1, stdout: '', stderr: "error: unknown option '--safe-mode'", timedOut: false }, timeout: CUT_OFF,
    no_answer: { code: 0, stdout: '', stderr: '', timedOut: false }, shape: planAnswer({ ...REAL, seven_day: { utilization: 0.1, resets_at: RESET } }),
    'exit 3': { ...planAnswer(REAL), code: 3 }, no_plan_limits: planAnswer(null, { rate_limits_available: false }),
    not_current: planAnswer(OLD_NUMBERS), // this seat never had current ones: nobody knows yet whether this Claude Code marks them
  };
  for (const [reason, answer] of Object.entries(wrong)) {
    const s = poller();
    s.cli.plan = answer;
    assert.equal(await s.check(0), 'plan usage', reason);
    assert.deepEqual(s.runs[1].args, USAGE_ARGS);
    assert.deepEqual([s.runs[1].opts.timeoutMs, s.runs[1].opts.input], [USAGE_TIMEOUT_MS, undefined]);
    assert.deepEqual([s.p.get('a')!.windows, s.p.get('a')!.error], [parseUsageText(USAGE_TEXT, NOW), null], reason);
    assert.deepEqual(s.said('no plan limits').map((l) => l.data.reason), [reason]);
    // no word from the server: what `/usage` prints then can be of any age
    assert.equal(s.p.get('a')!.dataStartedAt, reason === 'timeout' || reason === 'not_current' ? 0 : NOW, reason);
  }
});

test('without a connection the old numbers do not count as new, and `/usage`, which would say they are, does not run', async () => {
  const s = poller();
  await s.check(0);
  const { windows, dataAt } = s.p.get('a')!;
  s.cli.plan = planAnswer(OLD_NUMBERS);
  assert.equal(await s.check(), 'plan');
  assert.deepEqual([s.p.get('a')!.windows, s.p.get('a')!.dataAt, s.p.get('a')!.error], [windows, dataAt, 'not_current']);
  assert.equal(await s.check(), 'plan');
  assert.equal(s.said('does not give them directly').length, 0, 'that is no reason to give the request up');
  s.cli.plan = planAnswer(REAL);
  await s.check();
  assert.deepEqual([s.p.get('a')!.dataAt, s.p.get('a')!.error], [s.clock.now, null]);
  // another version may not mark them: its first answer has to show that
  s.cli.version = '2.2.0';
  s.cli.plan = planAnswer(OLD_NUMBERS);
  assert.equal(await s.check(), 'plan usage');
});

test('old numbers hold a seat for three checks in a row, then `/usage` is asked again, until there is a current answer', async () => {
  assert.equal(NOT_CURRENT_HOLDS, 3);
  const s = poller();
  const next = async (n: number) => { const out: string[] = []; for (let i = 0; i < n; i++) out.push(await s.check()); return out; };
  await s.check(0);
  s.cli.plan = planAnswer(OLD_NUMBERS);
  assert.deepEqual(await next(2), ['plan', 'plan']);
  s.cli.plan = planAnswer(REAL);
  await s.check(); // a current answer in between: the count begins anew
  const { dataAt } = s.p.get('a')!;
  s.cli.plan = planAnswer(OLD_NUMBERS);
  assert.deepEqual(await next(3), ['plan', 'plan', 'plan']);
  assert.equal(s.p.get('a')!.dataAt, dataAt);
  assert.deepEqual(await next(3), ['plan usage', 'plan usage', 'plan usage'], 'the server may have stopped sending the rows');
  assert.deepEqual([s.p.get('a')!.dataAt, s.p.get('a')!.dataStartedAt, s.p.get('a')!.error], [s.clock.now, 0, null], 'shown, but nobody knows how old they are');
  // the usual pauses count there too
  s.cli.usage = CUT_OFF;
  assert.deepEqual(await next(3), ['plan usage', 'plan', 'plan usage']);
  // a current answer: from now on old numbers are told apart again
  s.cli.plan = planAnswer(REAL);
  assert.equal(await s.check(), 'plan');
  s.cli.plan = planAnswer(OLD_NUMBERS);
  assert.equal(await s.check(), 'plan');
  assert.equal(s.p.get('a')!.error, 'not_current');
});

test('the refresh button gets past old numbers: `/usage` runs, for this one time', async () => {
  const s = poller();
  await s.check(0);
  s.cli.plan = planAnswer(OLD_NUMBERS);
  assert.equal(await s.check(), 'plan');
  assert.equal(await s.refresh(), 'plan usage');
  assert.deepEqual([s.p.get('a')!.dataAt, s.p.get('a')!.dataStartedAt, s.p.get('a')!.error], [s.clock.now, 0, null]);
  assert.equal(await s.check(), 'plan', 'the next check by itself does not');
});

test('a server that does not answer is like no connection: the numbers stay, and `/usage` runs after three such checks', async () => {
  const s = poller();
  await s.check(0);
  const { windows, dataAt } = s.p.get('a')!;
  s.cli.plan = CUT_OFF;
  assert.deepEqual([await s.check(), await s.check()], ['plan', 'plan']);
  s.cli.plan = planAnswer(OLD_NUMBERS);
  assert.equal(await s.check(), 'plan', 'the third of either kind');
  assert.deepEqual([s.p.get('a')!.windows, s.p.get('a')!.dataAt], [windows, dataAt]);
  s.cli.plan = CUT_OFF;
  assert.equal(await s.check(), 'plan usage');
  assert.deepEqual([s.p.get('a')!.dataAt, s.p.get('a')!.dataStartedAt], [s.clock.now, 0]);
});

test('a start without a connection: no current answer is known yet, so `/usage` runs as it always did, also over the saved numbers', async () => {
  const before = poller();
  await before.check(0);
  const s = poller({ dataDir: before.dataDir, now: before.clock.now + 60 * MIN });
  s.cli.plan = planAnswer(OLD_NUMBERS);
  assert.equal(s.p.get('a')!.restored, true);
  for (const ms of [0, 10 * MIN, 10 * MIN, 10 * MIN, 10 * MIN]) assert.equal(await s.check(ms), 'plan usage');
  assert.deepEqual([s.p.get('a')!.restored, s.p.get('a')!.dataAt, s.p.get('a')!.error], [false, s.clock.now, null]);
  s.cli.plan = planAnswer(REAL);
  assert.equal(await s.check(), 'plan', 'the connection is back');
});

test('a Claude Code that does not know the request is asked once, also over a restart; another version or another file is asked again', async () => {
  const s = poller({ seats: ['a', 'b'] });
  s.cli.plan = OLD_CLI;
  assert.equal(await s.check(0), 'plan usage usage', 'not for the second account either');
  assert.equal(await s.check(), 'usage usage');
  assert.deepEqual(s.said('does not give them directly').map((l) => l.data), [{ version: '2.1.357', reason: 'unsupported' }]);

  const later = poller({ dataDir: s.dataDir, now: s.clock.now + 30 * DAY });
  assert.equal(await later.check(0), 'usage', 'remembered, however long ago');
  later.cli.version = '2.1.358';
  assert.equal(await later.check(), 'plan');
  later.cli.version = '2.1.357';
  assert.equal(await later.check(), 'usage');
  later.cli.path = 'D:\\claude.exe';
  assert.equal(await later.check(), 'plan');
});

test('one that only failed is given up after three tries in a row, for a day', async () => {
  for (const [reason, answer] of Object.entries({ no_answer: { code: 0, stdout: '', stderr: '', timedOut: false }, 'exit 1': { code: 1, stdout: '', stderr: '', timedOut: false }, shape: planAnswer([]) })) {
    const s = poller();
    s.cli.plan = answer;
    assert.deepEqual([await s.check(0), await s.check(), await s.check(), await s.check()], ['plan usage', 'plan usage', 'plan usage', 'usage'], reason);
    assert.deepEqual(s.said('does not give them directly').map((l) => l.data.reason), [reason]);
    assert.equal(await poller({ dataDir: s.dataDir, now: s.clock.now }).check(0), 'usage', 'also after a restart');
    assert.equal(await s.check(DAY - 21 * MIN), 'usage');
    s.cli.plan = planAnswer(REAL);
    assert.equal(await s.check(), 'usage');
    assert.equal(await s.check(), 'plan', 'a day later');
    assert.equal(await s.check(), 'plan');
  }
  // too slow: that passes sooner, so it is only an hour
  const slow = poller();
  slow.cli.plan = CUT_OFF;
  assert.deepEqual([await slow.check(0), await slow.check(), await slow.check(), await slow.check()], ['plan usage', 'plan usage', 'plan usage', 'usage']);
  assert.deepEqual(slow.said('does not give them directly').map((l) => l.data.reason), ['timeout']);
  assert.equal(await slow.check(40 * MIN), 'usage', '50 minutes after the last try');
  slow.cli.plan = planAnswer(REAL);
  assert.deepEqual([await slow.check(), await slow.check()], ['plan', 'plan'], 'an hour after it');
  // an answer in between: not in a row
  const s = poller();
  const withoutNumbers = [planAnswer(OLD_NUMBERS), planAnswer(null, { rate_limits_available: false }), planAnswer({ limits: [], model_scoped: [] })];
  for (const between of [planAnswer(REAL), ...withoutNumbers]) {
    for (const answer of [planAnswer([]), planAnswer([]), between, planAnswer([]), planAnswer([]), between]) { s.cli.plan = answer; await s.check(); }
    assert.equal(s.said('does not give them directly').length, 0);
  }
  // an account without such limits, or without a window now: the program is not to blame, however often
  for (const answer of withoutNumbers.slice(1)) {
    const q = poller();
    q.cli.plan = answer;
    for (let i = 0; i < 5; i++) assert.equal(await q.check(), 'plan usage');
    assert.equal(q.said('does not give them directly').length, 0);
  }
});

test('each seat counts for itself: one bad moment for three seats is one try, and a seat that fails takes nothing from the others', async () => {
  const s = poller({ seats: ['a', 'b', 'c'] });
  s.cli.plan = CUT_OFF;
  assert.equal(await s.check(0), 'plan usage plan usage plan usage');
  s.cli.plan = planAnswer(REAL);
  assert.equal(await s.check(), 'plan plan plan');
  assert.equal(await poller({ seats: ['a', 'b', 'c'], dataDir: s.dataDir, now: s.clock.now }).check(0), 'plan plan plan', 'nor after a restart');
  // the answers of the others in between do not help the seat that gets none
  s.only.b = planAnswer([]);
  for (let i = 0; i < 3; i++) assert.equal(await s.check(), 'plan plan usage plan');
  assert.equal(await s.check(), 'plan usage plan');
  assert.deepEqual(s.said('does not give them directly').map((l) => l.data), [{ seat: 'b', version: '2.1.357', reason: 'shape' }]);
  const later = poller({ seats: ['a', 'b', 'c'], dataDir: s.dataDir, now: s.clock.now });
  assert.equal(await later.check(0), 'plan usage plan');
  // a new sign-in on that seat starts from nothing, also after the next restart
  later.p.forget('b');
  assert.equal(await poller({ seats: ['b'], dataDir: s.dataDir, now: s.clock.now }).check(0), 'plan');
  assert.equal(await later.check(), 'plan plan plan');
});

test('an answer counts also when the program does not end behind it and is cut off; without a whole answer it was too slow', async () => {
  const s = poller();
  await s.check(0);
  const more = { ...REAL, seven_day: { ...REAL.seven_day, utilization: 95 }, limits: [{ ...REAL.limits[0], percent: 95 }, REAL.limits[1]] };
  const hung = { ...planAnswer(more), code: null, timedOut: true };
  s.cli.plan = hung;
  for (let i = 0; i < 5; i++) assert.equal(await s.check(), 'plan');
  const a = s.p.get('a')!;
  assert.deepEqual([a.windows[0].usedPercent, a.dataAt, a.dataStartedAt, a.error], [95, s.clock.now, s.clock.now, null]);
  // the same behind old numbers, or behind half a line: no current answer
  for (const stdout of [planAnswer(OLD_NUMBERS).stdout, hung.stdout.slice(0, -20)]) {
    s.cli.plan = { ...hung, stdout };
    assert.equal(await s.check(), 'plan');
    assert.deepEqual([s.p.get('a')!.dataAt! < s.clock.now, s.p.get('a')!.error], [true, 'timeout']);
  }
});

test('a turn of the model is the end of the request for this Claude Code, on every seat and also when the run was cut off: it costs', async () => {
  const turn = '{"type":"assistant","message":{}}\n';
  for (const [what, answer] of Object.entries({ 'a whole run': { ...planAnswer(REAL), stdout: turn + planAnswer(REAL).stdout }, 'cut off': { ...CUT_OFF, stdout: turn }, 'cut off behind the answer': { ...CUT_OFF, stdout: planAnswer(REAL).stdout + turn } })) {
    const s = poller({ seats: ['a', 'b'] });
    await s.check(0); // it has answered before
    s.cli.plan = answer;
    assert.equal(await s.check(), 'plan usage usage', what);
    for (let i = 0; i < 3; i++) assert.equal(await s.check(), 'usage usage', what);
    assert.deepEqual(s.said('does not give them directly').map((l) => l.data), [{ version: '2.1.357', reason: 'model_turn' }]);
    const later = poller({ dataDir: s.dataDir, now: s.clock.now + 30 * DAY });
    assert.equal(await later.check(0), 'usage', `${what}: remembered, however long ago`);
    later.cli.version = '2.1.358';
    assert.equal(await later.check(), 'plan');
  }
});

test('a time in the memory that lies ahead does not hold the request back until then: the clock of the PC was wrong', async () => {
  const start = (seat: string, reason: string, at: number) => {
    const dataDir = tempDir('shift-plan-');
    fs.writeFileSync(path.join(dataDir, 'claude-plan-usage.json'), JSON.stringify({ version: 1, gaveUp: { [seat]: { path: 'claude.exe', version: '2.1.357', reason, at } } }));
    return poller({ dataDir }).check(0);
  };
  assert.equal(await start('a', 'shape', NOW - DAY + MIN), 'usage');
  assert.equal(await start('a', 'shape', NOW - DAY), 'plan');
  assert.equal(await start('a', 'shape', NOW + 30 * DAY), 'plan');
  assert.equal(await start('a', 'timeout', NOW - 59 * MIN), 'usage');
  assert.equal(await start('a', 'timeout', NOW - 60 * MIN), 'plan');
  assert.equal(await start('a', 'timeout', NOW + 2 * 60 * MIN), 'plan');
  assert.equal(await start('*', 'unsupported', NOW + 30 * DAY), 'usage', 'this one holds at any time');
});

test('one that has answered is not given up because the PC or the network is slow', async () => {
  const s = poller();
  await s.check(0);
  s.cli.plan = CUT_OFF;
  for (let i = 0; i < 9; i++) assert.equal(await s.check(), i < NOT_CURRENT_HOLDS ? 'plan' : 'plan usage');
  assert.equal(s.said('does not give them directly').length, 0);
});

test('a damaged memory file, or one that cannot be written, does no harm', async () => {
  for (const text of ['null', '[]', '{"gaveUp":7}', '{"gaveUp":{"path":"claude.exe"}}', '{"gaveUp":{"*":7,"a":{"path":"claude.exe"}}}', '{broken']) {
    const dataDir = tempDir('shift-plan-');
    fs.writeFileSync(path.join(dataDir, 'claude-plan-usage.json'), text);
    assert.equal(await poller({ dataDir }).check(0), 'plan', text);
  }
  const s = poller();
  fs.mkdirSync(path.join(s.dataDir, 'claude-plan-usage.json')); // a folder in its place
  s.cli.plan = OLD_CLI;
  assert.deepEqual([await s.check(0), await s.check()], ['plan usage', 'usage'], 'then it is known until AI-Shift ends');
});

test('nothing more is started on a seat that is gone after the short request, or when AI-Shift ends', async () => {
  const s = poller();
  s.cli.plan = CUT_OFF;
  s.during.plan = () => s.p.setSeats([]);
  assert.equal(await s.check(0), 'plan', 'the account was disconnected in the meantime');
  const q = poller();
  q.cli.plan = CUT_OFF;
  q.during.plan = () => q.p.stop();
  assert.equal(await q.check(0), 'plan');
  // a program that Windows did not start says nothing about what it can do
  const n = poller();
  n.cli.plan = { code: null, stdout: '', stderr: 'spawn EBUSY', timedOut: false, notRun: true };
  for (let i = 0; i < 5; i++) assert.equal(await n.check(MIN), 'plan', 'due again after a minute');
  assert.equal(n.said('does not give them directly').length, 0);
});

// ---- `/usage` takes too long --------------------------------------------------------------

test('a `/usage` run that took too long: the numbers stay, and it is left out for 20, 40 and then 60 minutes', async () => {
  assert.deepEqual(USAGE_BACKOFF_MS, [20 * MIN, 40 * MIN, 60 * MIN]);
  const s = poller();
  s.cli.plan = OLD_CLI;
  await s.check(0);
  const { windows, dataAt } = s.p.get('a')!;
  s.cli.usage = CUT_OFF;
  const next = async (n: number) => { const out: string[] = []; for (let i = 0; i < n; i++) out.push((await s.check()) || '-'); return out.join(' '); };
  assert.equal(await next(1), 'usage');
  assert.deepEqual([s.p.get('a')!.windows, s.p.get('a')!.dataAt, s.p.get('a')!.error], [windows, dataAt, 'timeout']);
  assert.equal(await next(2), '- usage');
  assert.equal(await next(4), '- - - usage');
  assert.equal(await next(6), '- - - - - usage');
  assert.equal(await next(6), '- - - - - usage', 'never longer than an hour');
  const said = s.said('took too long');
  assert.deepEqual(said.map((l) => [l.level, l.data.inARow, l.data.againAfterMin]), [['warn', 1, 20], ['warn', 2, 40], ['warn', 3, 60], ['warn', 4, 60], ['warn', 5, 60]]);
  assert.deepEqual(Object.keys(said[0].data).sort(), ['againAfterMin', 'inARow', 'limitSec', 'seat']);
  // the user asks: at once, and only for this one run
  assert.equal(await s.refresh(), 'usage');
  assert.equal(await next(1), '-');
  // it ends by itself again: the usual pace from the next check on, and the count begins anew
  s.cli.usage = USAGE_ANSWER;
  assert.equal(await s.refresh(), 'usage');
  assert.deepEqual([s.p.get('a')!.dataAt, s.p.get('a')!.error], [s.clock.now, null]);
  assert.equal(await next(1), 'usage');
  assert.deepEqual([s.p.get('a')!.dataAt, s.p.get('a')!.error], [s.clock.now, null]);
  assert.equal(await next(1), 'usage');
  s.cli.usage = CUT_OFF;
  assert.equal(await next(3), 'usage - usage');
  assert.deepEqual(s.said('took too long').at(-2)!.data.inARow, 1);
});

test('while `/usage` is left out, the short request goes on at the usual pace', async () => {
  const s = poller();
  s.cli.plan = CUT_OFF;
  s.cli.usage = CUT_OFF;
  assert.deepEqual([await s.check(0), await s.check()], ['plan usage', 'plan']);
  s.cli.plan = planAnswer(REAL);
  assert.equal(await s.check(), 'plan');
  assert.deepEqual([s.p.get('a')!.dataAt, s.p.get('a')!.error], [s.clock.now, null]);
});

/** Hours on a PC where every run lasts until it is cut off, with a look every 12 s as in the app. */
async function slowPc(plan: ProbeResult, hours: number) {
  const clock = { now: NOW };
  const ends: Array<{ at: number; end: () => void }> = [];
  const usage: Array<{ seat: string; at: number }> = [];
  let open = 0;
  let most = 0;
  let longest = 0;
  const probe: ProbeRunner = (_f, args, o) => new Promise((resolve) => {
    most = Math.max(most, ++open);
    const short = isPlanRequest(args);
    if (!short) usage.push({ seat: o.env.CLAUDE_CONFIG_DIR, at: clock.now });
    ends.push({ at: clock.now + (short && !plan.timedOut ? 3000 : o.timeoutMs), end: () => { open--; resolve(short ? plan : CUT_OFF); } });
  });
  const p = new CliUsagePoller({ enabled: true, dataDir: tempDir('shift-plan-'), env: {}, probe, now: () => clock.now, log: () => {}, onUpdate: () => {}, resolveCli: () => ({ path: 'claude.exe', version: '1.0.0' }) });
  p.setSeats(['a', 'b', 'c'].map((k) => ({ key: k, configDir: k })));
  for (const until = NOW + hours * 60 * MIN; clock.now < until; clock.now += 12_000) {
    for (const e of ends.filter((x) => x.at <= clock.now)) { ends.splice(ends.indexOf(e), 1); e.end(); }
    await new Promise((r) => setImmediate(r));
    p.tick();
    longest = Math.max(longest, p.queue.length);
    await new Promise((r) => setImmediate(r));
  }
  p.stop();
  for (const e of ends) e.end();
  return { usage, most, longest, busyMin: usage.length * (USAGE_TIMEOUT_MS / MIN) };
}

test('checks do not pile up when three seats take too long: one program at a time, each seat waits once, and the pauses grow', async () => {
  for (const [what, plan] of Object.entries({ 'an old Claude Code': OLD_CLI, 'the short request takes too long too': CUT_OFF })) {
    const r = await slowPc(plan, 6);
    assert.equal(r.most, 1, what);
    assert.ok(r.longest <= 2, `${r.longest} seats waiting`);
    for (const seat of ['a', 'b', 'c']) {
      const at = r.usage.filter((u) => u.seat === seat).map((u) => u.at);
      const gaps = at.slice(1).map((t, i) => (t - at[i]) / MIN);
      assert.ok(at.length >= 6 && gaps[0] >= 19 && gaps[1] >= 39 && gaps.slice(2).every((g) => g >= 59 && g < 80), `${what}, ${seat}: ${gaps.join(' ')}`);
    }
    assert.ok(r.busyMin <= 0.3 * 6 * 60, `${what}: ${r.busyMin} of 360 minutes`);
  }
});

// ---- the real runner, and the whole provider ----------------------------------------------

test('the runner gives a program its input and closes it; one that never reads it does no harm', async () => {
  const run = (script: string, input?: string) => execProbe(process.execPath, ['-e', script], { env: cleanClaudeEnv(process.env, null), timeoutMs: 60_000, ...(input === undefined ? {} : { input }) });
  const echo = await run("let s = ''; process.stdin.on('data', (d) => { s += d; }).on('end', () => process.stdout.write(s.toUpperCase()))", PLAN_INPUT);
  assert.deepEqual([echo.code, echo.stdout], [0, PLAN_INPUT.toUpperCase()]);
  const deaf = await run('process.exit(4)', 'x'.repeat(4_000_000));
  assert.deepEqual([deaf.code, deaf.timedOut, deaf.notRun], [4, false, undefined]);
  const missing = await execProbe(path.join(tempDir('shift-plan-'), 'missing.exe'), [], { env: {}, timeoutMs: 1000, input: 'x' });
  assert.equal(missing.notRun, true);
});

test('provider: the numbers of the short request are shown like those of `/usage`, and lift a stop of a renewed plan', async (t: TestContext) => {
  const root = tempDir('shift-plan-');
  const fx = buildClaudeFixture(root, NOW, 5 * MIN); // stopped by the weekly limit 5 min ago
  const dataDir = path.join(root, 'shift');
  signInSeat(seatDirFor(dataDir, ACC_A), ORG_A);
  const week = { utilization: 70, resets_at: RESET };
  fx.usageOverride.plan = { five_hour: null, seven_day: week, limits: [{ kind: 'weekly_all', percent: 70 }], model_scoped: [] };
  const ctx: ProviderContext = { dataDir, env: fx.env, now: () => NOW, log: () => {}, launcher: createRecordingLauncher(), onChange: () => {}, onHandoffUpdate: () => {} };
  const p = createClaudeProvider(ctx, { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: true } });
  t.after(() => p.stop());
  await p.start();
  await p.ready();
  const acc = () => p.accounts().find((a) => a.id === `claude:${ACC_A.slice(0, 8)}`)!;
  for (let i = 0; i < 300 && acc().usage.source !== 'cli_usage'; i++) await new Promise((r) => setTimeout(r, 10));
  const { source, stale, dataAt, windows } = acc().usage;
  assert.deepEqual([source, stale, dataAt], ['cli_usage', false, NOW]);
  assert.deepEqual(windows.map((w) => [w.id, w.usedPercent, w.resetsAt, w.exhausted]), [['seven_day', 70, RESET_AT, false]]);
  assert.equal(acc().tasks.find((x) => x.id === TASK_STOPPED)!.limit!.supersededAt, NOW);
  const ran = fx.probeCalls.filter((c) => c.args[0] === '-p');
  assert.ok(ran.length > 0 && ran.every((c) => isPlanRequest(c.args) && c.configDir), 'only the short request, on the seat');
});

test('provider: numbers of an unknown age are shown, but lift no stop: not on the refresh button, and not at a start without a connection', async (t: TestContext) => {
  const plan = (utilization: number) => ({ five_hour: null, seven_day: { utilization, resets_at: RESET }, limits: [{ kind: 'weekly_all', percent: utilization }], model_scoped: [] });
  const offline = (({ limits, ...rest }) => rest)(plan(80));
  for (const what of ['the refresh button', 'a start']) {
    const root = tempDir('shift-plan-');
    const fx = buildClaudeFixture(root, NOW, 10 * MIN); // the weekly limit stopped a conversation 10 min ago
    const clock = { now: what === 'a start' ? NOW : NOW - 15 * MIN };
    const dataDir = path.join(root, 'shift');
    signInSeat(seatDirFor(dataDir, ACC_A), ORG_A);
    fx.usageOverride.plan = what === 'a start' ? offline : plan(80);
    fx.usageOverride.text = 'Current week (all models): 80% used · resets Jan 4, 2027, 9pm (Asia/Jerusalem)';
    const ctx: ProviderContext = { dataDir, env: fx.env, now: () => clock.now, log: () => {}, launcher: createRecordingLauncher(), onChange: () => {}, onHandoffUpdate: () => {} };
    const p = createClaudeProvider(ctx, { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: true } });
    t.after(() => p.stop());
    const acc = () => p.accounts().find((a) => a.id === `claude:${ACC_A.slice(0, 8)}`)!;
    const read = async () => { for (let i = 0; i < 300 && !(acc()?.usage.source === 'cli_usage' && acc().usage.dataAt === clock.now); i++) await new Promise((r) => setTimeout(r, 10)); assert.equal(acc().usage.dataAt, clock.now, what); };
    const ran = () => fx.probeCalls.filter((c) => c.args[0] === '-p').map((c) => (isPlanRequest(c.args) ? 'plan' : 'usage')).join(' ');
    const lifts = path.join(dataDir, 'claude-limit-lifts.json');
    await p.start();
    await p.ready();
    await read();
    if (what === 'the refresh button') {
      assert.equal(ran(), 'plan', '80 %, read before the stop');
      clock.now = NOW;
      fx.usageOverride.plan = offline;
      await p.refresh();
      await read();
    }
    assert.match(ran(), /plan usage$/, what);
    assert.deepEqual(acc().usage.windows.map((w) => [w.id, w.usedPercent, w.exhausted]), [['seven_day', 100, true]], what);
    assert.deepEqual([acc().usage.stale, deriveHealth(acc().usage, NOW).health], [false, 'exhausted'], `${what}: no target for a move`);
    assert.equal(acc().tasks.find((x) => x.id === TASK_STOPPED)!.limit!.supersededAt ?? null, null, what);
    assert.equal(fs.existsSync(lifts), false, what);
    // the server is there again, and the plan was renewed: that is a current number, and lifts it
    clock.now += 10 * MIN;
    fx.usageOverride.plan = plan(70);
    await p.refresh();
    await read();
    assert.deepEqual([deriveHealth(acc().usage, clock.now).health, fs.existsSync(lifts)], ['ok', true], what);
  }
});
