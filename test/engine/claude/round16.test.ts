// A fresh verified /usage reading taken after a limit stop lifts the stop's overlay (the plan was
// renewed). Pure rule (limitSuperseded) + the real Claude provider on the synthetic fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { ProviderContext, UsageWindow } from '../../../src/shared/contract.ts';
import { createClaudeProvider } from '../../../src/engine/claude/index.ts';
import { CLI_NUMBERS_MAX_AGE_MS, LIMIT_SUPERSEDE_MARGIN_MS, USAGE_TIMEOUT_MS, limitReexhausted, limitSuperseded, parseUsageJson, usageTextCheck, usageTextClean } from '../../../src/engine/claude/cliUsage.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { buildClaudeFixture, signInSeat, ACC_A, ORG_A, TASK_STOPPED } from './fixture.ts';
import { seatDirFor } from '../../../src/engine/claude/seats.ts';
import { tempDir } from '../core/tmp.ts';

const NOW = Date.parse('2026-12-07T14:10:00Z');
const MIN = 60_000;
const w = (id: string, used: number | null, o: Partial<UsageWindow> = {}): UsageWindow => ({ id, kind: 'weekly', model: null, windowMinutes: 10080, usedPercent: used, resetsAt: NOW + 3600_000, exhausted: used !== null && used >= 100, ...o });
const five = w('five_hour', 100, { kind: 'session', windowMinutes: 300 });
const unknown = w('limit', 100, { kind: 'other', windowMinutes: null });
const spend = w('spend', 100, { kind: 'other', windowMinutes: null });
const at = NOW - 10 * MIN;
const fresh = (windows: UsageWindow[], dataAt = NOW, startedAt: number | null = NOW - MIN, complete = true) => ({ windows, dataAt, startedAt, complete });

test('the margin is about the age of the numbers, not about the length of a run: a run may take longer, its start decides then', () => {
  assert.equal(LIMIT_SUPERSEDE_MARGIN_MS, 120_000);
  assert.equal(USAGE_TIMEOUT_MS, 300_000);
  assert.ok(LIMIT_SUPERSEDE_MARGIN_MS > CLI_NUMBERS_MAX_AGE_MS);
  const free = [w('five_hour', 95, { kind: 'session' })];
  const longRun = (startedAfter: number) => limitSuperseded(five, at, fresh(free, at + startedAfter + USAGE_TIMEOUT_MS, at + startedAfter), NOW);
  assert.equal(longRun(-1), false, 'it began before the stop');
  assert.equal(longRun(1), false, 'it began after the stop, with numbers that can be from before it');
  assert.equal(longRun(CLI_NUMBERS_MAX_AGE_MS), false);
  assert.equal(longRun(CLI_NUMBERS_MAX_AGE_MS + 1), true);
});

test('limitSuperseded: timing (margin, run start), absent / present windows, unknown and spend limits', () => {
  // a renewed plan: 0 %, no five-hour window, other windows present
  assert.equal(limitSuperseded(five, at, fresh([w('seven_day', 0)]), NOW), true, 'window absent, others present');
  assert.equal(limitSuperseded(five, at, fresh([w('five_hour', 3, { kind: 'session' }), w('seven_day', 40)]), NOW), true, 'present, below 100');
  assert.equal(limitSuperseded(five, at, fresh([w('five_hour', 100, { kind: 'session' })]), NOW), false, 'still exhausted');
  assert.equal(limitSuperseded(five, at, fresh([w('five_hour', 60, { kind: 'session', exhausted: true })]), NOW), false, 'flagged exhausted');
  assert.equal(limitSuperseded(five, at, fresh([w('five_hour', null, { kind: 'session' })]), NOW), false, 'unknown percent proves nothing');
  assert.equal(limitSuperseded(five, at, fresh([]), NOW), false, 'an empty reading proves nothing');
  assert.equal(limitSuperseded(five, at, fresh([w('seven_day', 5, { resetsAt: NOW - 1 })]), NOW), false, 'only windows that already reset');
  // timing
  assert.equal(limitSuperseded(five, at, fresh([w('seven_day', 0)], at + LIMIT_SUPERSEDE_MARGIN_MS - 1, null), NOW), false, 'inside the margin');
  assert.equal(limitSuperseded(five, at, fresh([w('seven_day', 0)], at + LIMIT_SUPERSEDE_MARGIN_MS, null), NOW), true, 'at the margin, start unknown');
  assert.equal(limitSuperseded(five, at, fresh([w('seven_day', 0)], at + 3 * MIN, at - 1), NOW), false, 'the run started before the stop');
  assert.equal(limitSuperseded(five, at, fresh([w('seven_day', 0)], at - MIN), NOW), false, 'a reading older than the stop');
  // unknown type: only when nothing in the reading is exhausted or at 100 %
  assert.equal(limitSuperseded(unknown, at, fresh([w('five_hour', 10, { kind: 'session' }), w('seven_day', 40)]), NOW), true);
  assert.equal(limitSuperseded(unknown, at, fresh([w('five_hour', 10, { kind: 'session' }), w('seven_day_fable', 100, { kind: 'weekly_model', model: 'Fable' })]), NOW), false);
  // a spend cap is not in /usage: never
  assert.equal(limitSuperseded(spend, at, fresh([w('seven_day', 0)]), NOW), false);
  // per-model window
  const fable = w('seven_day_fable', 100, { kind: 'weekly_model', model: 'Fable' });
  assert.equal(limitSuperseded(fable, at, fresh([w('seven_day', 50), w('seven_day_fable', 100, { kind: 'weekly_model' })]), NOW), false);
  assert.equal(limitSuperseded(fable, at, fresh([w('seven_day', 50), w('seven_day_fable', 20, { kind: 'weekly_model' })]), NOW), true);
  // the stop names the model differently from the /usage label ("Fable 5" -> seven_day_fable_5): the id looks
  // absent, but a full window of the same kind keeps the stop
  const fable5 = w('seven_day_fable_5', 100, { kind: 'weekly_model', model: 'Fable 5' });
  assert.equal(limitSuperseded(fable5, at, fresh([w('seven_day', 50), w('seven_day_fable', 100, { kind: 'weekly_model' })]), NOW), false);
  assert.equal(limitSuperseded(fable5, at, fresh([w('seven_day', 50), w('seven_day_fable', 10, { kind: 'weekly_model' })]), NOW), true);
});


test('the parser says whether the usage block was fully understood; only a clean reading lifts by absence', () => {
  const doc = 'You are currently using your subscription\n\nCurrent week (all models): 30% used · resets Dec 9, 8am (Asia/Jerusalem)\nCurrent week (Fable): 20% used · resets Dec 9, 8am (Asia/Jerusalem)\n';
  assert.equal(usageTextClean(doc), true, 'the documented output');
  assert.equal(usageTextClean(`${doc}\nWhat's contributing to your usage\nCurrent session limit reached in folder X\nWeekly: mostly Fable`), true, 'the analysis after the heading is not looked at');
  assert.equal(usageTextClean(`Current session: limit reached · resets 7pm\n${doc}`), false, 'a session line without a percent');
  assert.equal(usageTextClean(`${doc}You have hit your rate limit\n`), false, 'limit words outside a window line');
  const run = (text: string) => parseUsageJson(JSON.stringify({ type: 'result', is_error: false, num_turns: 0, total_cost_usd: 0, local_command: 'usage', result: text }), NOW);
  assert.equal(run(doc).complete, true);
  assert.equal(run(`Current session: limit reached\n${doc}`).complete, false);
  // absence (and the unknown-type rule) needs a clean reading; presence below 100 % works either way
  assert.equal(limitSuperseded(five, at, fresh([w('seven_day', 0)], NOW, NOW - MIN, false), NOW), false, 'absent, but not clean');
  assert.equal(limitSuperseded(unknown, at, fresh([w('seven_day', 10)], NOW, NOW - MIN, false), NOW), false, 'unknown type, not clean');
  assert.equal(limitSuperseded(five, at, fresh([w('five_hour', 3, { kind: 'session' })], NOW, NOW - MIN, false), NOW), true, 'present and below 100 %');
  // a later reading showing the window full again undoes a lift
  assert.equal(limitReexhausted(five, fresh([w('five_hour', 100, { kind: 'session' })]), NOW), true);
  assert.equal(limitReexhausted(five, fresh([w('seven_day', 100)]), NOW), false, 'another window full: not this stop');
  assert.equal(limitReexhausted(unknown, fresh([w('seven_day', 100)]), NOW), true);
});

function setup(stoppedAgoMs: number, cli: { enabled: boolean; live?: boolean }, prepare?: (dataDir: string) => void, reuse?: { root: string; clock: { now: number } }) {
  const root = reuse?.root ?? tempDir('shift-claude-r16-');
  const clock = reuse?.clock ?? { now: NOW };
  const fx = buildClaudeFixture(root, NOW, stoppedAgoMs);
  const dataDir = path.join(root, 'shift');
  signInSeat(seatDirFor(dataDir, ACC_A), ORG_A);
  prepare?.(dataDir);
  const logs: Array<{ m: string; d: unknown }> = [];
  const ctx: ProviderContext = { dataDir, env: fx.env, now: () => clock.now, log: (_l, m, d) => logs.push({ m, d }), launcher: createRecordingLauncher(), onChange: () => {}, onHandoffUpdate: () => {} };
  const p = createClaudeProvider(ctx, { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: cli });
  return { p, fx, logs, root, clock, dataDir };
}
const accA = `claude:${ACC_A.slice(0, 8)}`;
const acc = (p: ReturnType<typeof setup>['p']) => p.accounts().find((a) => a.id === accA)!;
const stoppedTask = (p: ReturnType<typeof setup>['p']) => acc(p).tasks.find((x) => x.id === TASK_STOPPED)!;
async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), 'condition not reached');
}

test('provider: a live reading 3 min after a weekly stop that shows the window free lifts the overlay; the task stays stopped, marked supersededAt; logged once over many rebuilds', async () => {
  const { p, logs } = setup(3 * MIN, { enabled: true });
  await p.start();
  await p.ready();
  await waitFor(() => acc(p).usage.source === 'cli_usage');
  const A = acc(p);
  assert.equal(A.usage.windows.find((x) => x.id === 'seven_day')!.exhausted, false, 'no overlay: 70 % as read');
  assert.equal(A.health, 'unknown', 'the provider no longer says exhausted (the engine derives ok / warn)');
  const t = stoppedTask(p);
  assert.equal(t.status, 'limit_stopped');
  assert.equal(t.limit!.supersededAt, NOW);
  for (let i = 0; i < 3; i++) await p.refresh(); // each refresh scans and rebuilds
  assert.equal(logs.filter((l) => l.m === 'limit stop superseded by fresh usage').length, 1, 'once per lift, not per rebuild');
  assert.deepEqual(Object.keys(logs.find((l) => l.m === 'limit stop superseded by fresh usage')!.d as object).sort(), ['account', 'dataAt', 'limitAt', 'task', 'window']);
  await p.stop();
});

test('provider: a restored (stale) snapshot never lifts a stop by itself', async () => {
  const { p } = setup(3 * MIN, { enabled: true, live: false }, (dataDir) => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'claude-cli-usage-state.json'), JSON.stringify({ version: 1, seats: { [accA]: { windows: [w('seven_day', 70, { exhausted: false })], dataAt: NOW, fromSeat: true } } }));
  });
  await p.start();
  await p.ready();
  const A = acc(p);
  assert.equal(A.usage.source, 'cli_usage');
  assert.equal(A.usage.stale, true);
  assert.equal(A.usage.windows.find((x) => x.id === 'seven_day')!.exhausted, true, 'overlay kept');
  assert.equal(stoppedTask(p).limit!.supersededAt, undefined);
  await p.stop();
});

test('provider: a lift survives a restart with a stale reading and a reading discarded by the identity guard; a later full reading undoes it', async () => {
  // 1. the lift, from a live reading
  const first = setup(3 * MIN, { enabled: true });
  await first.p.start();
  await first.p.ready();
  await waitFor(() => stoppedTask(first.p).limit?.supersededAt === NOW);
  await first.p.stop();
  const file = JSON.parse(fs.readFileSync(path.join(first.dataDir, 'claude-limit-lifts.json'), 'utf8'));
  assert.deepEqual(Object.values(file.lifts), [NOW], 'persisted, keyed by task + limit.at');
  assert.ok(Object.keys(file.lifts)[0].startsWith(`${accA}|${TASK_STOPPED}@`), 'the key: account | task @ stop');

  // 2. restart (no live run: the restored snapshot is stale): still lifted, the account not blocked
  const second = setup(3 * MIN, { enabled: true, live: false }, undefined, { root: first.root, clock: first.clock });
  await second.p.start();
  await second.p.ready();
  assert.equal(acc(second.p).usage.stale, true);
  assert.equal(stoppedTask(second.p).limit!.supersededAt, NOW);
  assert.equal(acc(second.p).health, 'unknown');
  assert.ok(!acc(second.p).usage.windows.some((x) => x.exhausted));
  await second.p.stop();

  // 3. a new live reading that the identity guard discards (100 % against the app's fresh 72 %): still lifted
  const third = setup(3 * MIN, { enabled: true }, undefined, { root: first.root, clock: first.clock });
  third.fx.usageOverride.week = 100;
  third.clock.now = NOW + 2 * MIN;
  await third.p.start();
  await third.p.ready();
  await waitFor(() => third.logs.some((l) => l.m === 'cli_usage numbers do not match the seat account: discarded'));
  assert.equal(stoppedTask(third.p).limit!.supersededAt, NOW, 'a discarded reading does not undo the lift');
  assert.ok(!acc(third.p).usage.windows.some((x) => x.exhausted));
  await third.p.stop();

  // 4. later, the app history is no longer fresh, and a real reading shows the weekly window full: the lift is undone
  const fourth = setup(3 * MIN, { enabled: true }, undefined, { root: first.root, clock: first.clock });
  fourth.fx.usageOverride.week = 100;
  fourth.clock.now = NOW + 60 * MIN;
  await fourth.p.start();
  await fourth.p.ready();
  await waitFor(() => stoppedTask(fourth.p).limit?.supersededAt === undefined);
  assert.equal(acc(fourth.p).health, 'exhausted');
  assert.ok(fourth.logs.some((l) => l.m === 'limit stop lift undone: the window is full again'));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(first.dataDir, 'claude-limit-lifts.json'), 'utf8')).lifts, {});
  await fourth.p.stop();
});

// ---- what the log says, and what is dropped at load ---------------------------------------------

test('an unclean reading says why once per run (reason code + keyword, never the line); a stop kept only for that is logged once', () => {
  assert.deepEqual(usageTextCheck('Current session: limit reached for someone@example.com\n'), { reason: 'window_without_percent', keyword: 'session' });
  assert.deepEqual(usageTextCheck('Current week (all models): 30% used\nYou have reached your plan cap\n'), { reason: 'limit_word', keyword: 'reached' });
  assert.equal(usageTextCheck('Current week (all models): 30% used\n'), null);
});

test('provider: the run log names reason + keyword only; "limit stop kept: reading not clean" once per stop', async () => {
  const s = setup(3 * MIN, { enabled: true });
  // the weekly window is ABSENT (only a session line), and one line is not understood: absence may not lift
  s.fx.usageOverride.text = 'You are currently using your subscription\n\nCurrent session: 12% used · resets 3:45pm (Asia/Jerusalem)\nWeekly limit reached for someone@example.com\n';
  await s.p.start();
  await s.p.ready();
  await waitFor(() => s.logs.some((l) => l.m === 'cli_usage reading not clean'));
  for (let i = 0; i < 3; i++) await s.p.refresh();
  const runs = s.logs.filter((l) => l.m === 'cli_usage reading not clean');
  assert.equal(runs.length, 1, 'once per run');
  assert.deepEqual(runs[0].d, { seat: accA, reason: 'window_without_percent', keyword: 'Weekly' });
  assert.ok(!JSON.stringify(s.logs).includes('@example.com'), 'never the line text');
  assert.equal(stoppedTask(s.p).limit!.supersededAt, undefined, 'not lifted');
  assert.equal(acc(s.p).health, 'exhausted');
  const kept = s.logs.filter((l) => l.m === 'limit stop kept: reading not clean');
  assert.equal(kept.length, 1, 'once per stop over several rebuilds');
  assert.deepEqual(Object.keys(kept[0].d as object).sort(), ['account', 'dataAt', 'limitAt', 'task', 'window']);
  await s.p.stop();
});

test('provider: at load, lifts of old stops, corrupt values and old-shape keys are dropped; a lift of another account never applies', async () => {
  // the stop's limit.at as the provider sees it (no reading at all)
  const first = setup(3 * MIN, { enabled: true, live: false });
  await first.p.start();
  await first.p.ready();
  const at = stoppedTask(first.p).limit!.at;
  await first.p.stop();
  const old = NOW - 9 * 24 * 3600_000;
  fs.writeFileSync(path.join(first.dataDir, 'claude-limit-lifts.json'), JSON.stringify({ version: 1, lifts: {
    [`claude:other000|${TASK_STOPPED}@${at}`]: NOW - MIN, // another account's copy of the same conversation
    [`${accA}|old-task@${old}`]: old + MIN, // a stop older than 8 days
    [`${accA}|bad-task@${at}`]: 'yesterday', // a corrupt value
    [`${TASK_STOPPED}@${at}`]: NOW - MIN, // the key shape of an older version (no account)
  } }));
  const second = setup(3 * MIN, { enabled: true, live: false }, undefined, { root: first.root, clock: first.clock });
  await second.p.start();
  await second.p.ready();
  assert.equal(stoppedTask(second.p).limit!.supersededAt, undefined, 'no lift of another account, no old-shape key');
  assert.equal(acc(second.p).health, 'exhausted');
  const kept = JSON.parse(fs.readFileSync(path.join(first.dataDir, 'claude-limit-lifts.json'), 'utf8')).lifts;
  assert.deepEqual(Object.keys(kept), [`claude:other000|${TASK_STOPPED}@${at}`], 'old, corrupt and old-shape entries pruned from the file');
  await second.p.stop();
});
