// The second identity guard: the weekly percent of a seat against the figure of the Claude app for the same account. The
// numbers of another account are never shown under this one, and a seat that was held back wrongly comes back by itself.
// The real provider on the synthetic fixture, account B.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountState, ProviderContext } from '../../../src/shared/contract.ts';
import { createClaudeProvider } from '../../../src/engine/claude/index.ts';
import type { ProbeResult, ProbeRunner } from '../../../src/engine/claude/probe.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { buildClaudeFixture, planAnswer, signInSeat, ACC_B, ORG_B } from './fixture.ts';
import { seatDirFor } from '../../../src/engine/claude/seats.ts';
import { tempDir } from '../core/tmp.ts';

const NOW = Date.parse('2026-12-29T12:00:00Z');
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const accB = `claude:${ACC_B.slice(0, 8)}`;
const WRONG = { connected: false, detail: 'seat.wrong_account' };
const RIGHT = { connected: true, detail: 'seat.connected' };
const IN_THE_WEEK = NOW + 3 * DAY;

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), 'condition not reached');
}
const settle = () => new Promise((r) => setTimeout(r, 30));

/** What the seat's Claude Code says: `percent` of the week that ends at `end`. */
const week = (percent: number, end: number | null): ProbeResult => planAnswer({
  five_hour: null, seven_day: { utilization: percent, resets_at: end === null ? null : new Date(end).toISOString() }, limits: [{ kind: 'weekly_all', percent }], model_scoped: [],
});
const FAILED: ProbeResult = { code: 1, stdout: '', stderr: '', timedOut: false };
const TOO_LONG: ProbeResult = { code: null, stdout: '', stderr: '', timedOut: true };

/** Account B with a seat; `app` = the last figure of the Claude app and when it was, `seat` = what the first reading says. */
async function setup(t: TestContext, o: { app: [percent: number, at: number]; seat: ProbeResult; stored?: { percent: number; end: number } }) {
  t.mock.timers.enable({ apis: ['setInterval'] }); // the look of the provider every 12 s, by hand
  const root = tempDir('shift-claude-wrong-');
  const fx = buildClaudeFixture(root, NOW);
  const dataDir = path.join(root, 'shift');
  signInSeat(seatDirFor(dataDir, ACC_B), ORG_B);
  const app = (percent: number, at: number) => fs.writeFileSync(path.join(fx.secondProfile, 'plan-usage-history.json'), JSON.stringify({ version: 2, samples: [{ t: at, org: ORG_B, u: { sd: percent } }] }));
  app(...o.app);
  const usageFile = path.join(dataDir, 'claude-cli-usage-state.json');
  if (o.stored) {
    const window = { id: 'seven_day', kind: 'weekly', model: null, windowMinutes: 10080, usedPercent: o.stored.percent, resetsAt: o.stored.end, exhausted: false };
    fs.writeFileSync(usageFile, JSON.stringify({ version: 1, seats: { [accB]: { windows: [window], dataAt: NOW - DAY, fromSeat: true } } }));
  }
  const clock = { now: NOW };
  const cli = { says: o.seat, runs: 0 };
  const probe: ProbeRunner = async (file, args, opts) => {
    if (args[0] !== '-p') return fx.probe(file, args, opts);
    cli.runs++;
    return cli.says;
  };
  const seen: AccountState[] = []; // every state that the page could have shown
  const logs: string[] = [];
  const launcher = createRecordingLauncher();
  const ctx: ProviderContext = { dataDir, env: fx.env, now: () => clock.now, log: (_l, m) => void logs.push(m), launcher, onChange: () => { const a = p.accounts().find((x) => x.id === accB); if (a) seen.push(a); }, onHandoffUpdate: () => {} };
  const p = createClaudeProvider(ctx, { probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: true } });
  t.after(() => { t.mock.timers.reset(); return p.stop(); });
  const acc = () => p.accounts().find((a) => a.id === accB)!;
  /** the weekly percent on the page, and where it is from */
  const shown = () => [acc().usage.windows.find((w) => w.id === 'seven_day')?.usedPercent ?? null, acc().usage.source];
  /** `ms` later AI-Shift looks by itself, waited for */
  const later = async (ms = 10 * MIN) => { clock.now += ms; const n = cli.runs; t.mock.timers.tick(12_000); await until(() => cli.runs > n); await settle(); };
  const stored = () => JSON.parse(fs.readFileSync(usageFile, 'utf8')).seats[accB] ?? null;
  await p.start();
  await p.ready();
  await until(() => cli.runs > 0);
  await settle();
  return { p, clock, cli, app, acc, shown, later, stored, seen, logs, launcher, dataDir };
}

test('a new week does not make it another account: the reading is from after the reset, the figure of the app from before it', async (t) => {
  const s = await setup(t, { app: [80, NOW - 20 * MIN], seat: week(1, NOW - 10 * MIN + 7 * DAY) });
  assert.deepEqual([s.acc().seat, s.shown()], [RIGHT, [1, 'cli_usage']]);
  s.app(2, NOW + 5 * MIN); // the app looks again: the same week, and close
  await s.later();
  assert.deepEqual([s.acc().seat, s.shown()], [RIGHT, [1, 'cli_usage']]);
  assert.ok(s.seen.every((a) => a.seat.detail !== WRONG.detail));
});

test('the same the other way round: the figure of the app is from after the reset, the last reading from before it', async (t) => {
  const end = NOW + 5 * MIN;
  const s = await setup(t, { app: [78, NOW - 5 * MIN], seat: week(80, end) });
  assert.deepEqual([s.acc().seat, s.shown()], [RIGHT, [80, 'cli_usage']]);
  s.app(1, end); // the first moment of the new week
  s.clock.now += 6 * MIN;
  await s.p.refresh('claude:none'); // the page is built anew, without a reading
  assert.equal(s.cli.runs, 1);
  assert.deepEqual(s.acc().seat, RIGHT);
  await s.later(); // Claude Code still has the old number
  assert.deepEqual(s.acc().seat, RIGHT);
  s.cli.says = week(2, end + 7 * DAY);
  await s.later();
  assert.deepEqual([s.acc().seat, s.shown()], [RIGHT, [2, 'cli_usage']]);
  assert.ok(s.seen.every((a) => a.seat.detail !== WRONG.detail));
});

test('within one week it is caught, from its first moment to its last, whichever of the two comes first', async (t) => {
  const at = NOW - 5 * MIN;
  for (const [what, end] of Object.entries({ 'in the middle': IN_THE_WEEK, 'the first moment': at + 7 * DAY, 'the last moment': at + 1, 'no reset stated': null })) {
    await t.test(what, async (tt) => {
      const s = await setup(tt, { app: [25, at], seat: week(80, end) });
      assert.deepEqual([s.acc().seat, s.shown(), s.acc().plan, s.stored()], [WRONG, [25, 'desktop_history'], null, null]);
    });
  }
  await t.test('the figure of the app comes later', async (tt) => {
    const s = await setup(tt, { app: [25, at], seat: week(30, IN_THE_WEEK) });
    assert.deepEqual(s.acc().seat, RIGHT);
    s.app(60, NOW + MIN);
    s.clock.now += 2 * MIN;
    await s.p.refresh('claude:none');
    assert.equal(s.cli.runs, 1);
    assert.deepEqual([s.acc().seat, s.shown()], [WRONG, [60, 'desktop_history']]);
    await s.later(); // and the next reading says so too
    assert.deepEqual([s.acc().seat, s.stored()], [WRONG, null]);
  });
});

test('a seat that was held back wrongly is asked again, by itself and on the refresh button, and comes back with a reading that fits', async (t) => {
  await t.test('by itself: the figure of the app was the old one', async (tt) => {
    const s = await setup(tt, { app: [25, NOW - 40 * MIN], seat: week(45, IN_THE_WEEK) }); // a lot of work in 40 minutes
    assert.deepEqual(s.acc().seat, WRONG);
    s.app(46, NOW + 5 * MIN);
    await s.later();
    assert.deepEqual([s.acc().seat, s.shown(), s.acc().plan, s.stored().windows[0].usedPercent], [RIGHT, [45, 'cli_usage'], 'Max 5x', 45]);
  });
  await t.test('with the refresh button', async (tt) => {
    const s = await setup(tt, { app: [25, NOW - 5 * MIN], seat: week(80, IN_THE_WEEK) });
    assert.deepEqual(s.acc().seat, WRONG);
    s.cli.says = week(27, IN_THE_WEEK);
    s.clock.now += 2 * MIN;
    await s.p.refresh(accB);
    await until(() => s.cli.runs === 2);
    await settle();
    assert.deepEqual([s.acc().seat, s.shown()], [RIGHT, [27, 'cli_usage']]);
  });
  await t.test('at a start with the numbers of yesterday', async (tt) => {
    const s = await setup(tt, { app: [60, NOW - 5 * MIN], seat: week(61, IN_THE_WEEK), stored: { percent: 40, end: IN_THE_WEEK } });
    assert.deepEqual([s.acc().seat, s.shown()], [RIGHT, [61, 'cli_usage']]);
  });
});

test('a seat that is really another account stays held back, whatever comes, and nothing of it is shown', async (t) => {
  const OTHER = [80, 81, 82, 1];
  const s = await setup(t, { app: [25, NOW - 5 * MIN], seat: week(80, IN_THE_WEEK) });
  const held = (what: string) => assert.deepEqual([s.acc().seat, s.acc().plan, s.stored()], [WRONG, null, null], what);
  held('the first reading');
  s.app(26, NOW + 5 * MIN);
  s.cli.says = week(81, IN_THE_WEEK);
  await s.later();
  held('the next one');
  for (const says of [TOO_LONG, FAILED, TOO_LONG, TOO_LONG]) {
    s.cli.says = says;
    await s.later();
    held('a check that failed says nothing');
  }
  assert.ok(s.clock.now - (NOW + 5 * MIN) >= 45 * MIN);
  s.cli.says = week(82, IN_THE_WEEK);
  await s.later();
  held('the figure of the app is too old to compare with');
  s.app(27, s.clock.now + 5 * MIN);
  s.cli.says = week(1, s.clock.now + 6 * MIN + 7 * DAY);
  await s.later();
  held('a new week of the other account');
  s.app(28, s.clock.now + 5 * MIN);
  await s.later();
  held('and in it');
  for (const a of [...s.seen, s.acc()]) {
    assert.ok(!a.usage.windows.some((w) => OTHER.includes(w.usedPercent ?? -1)), 'never a percent of the other account');
    assert.ok(a.usage.source !== 'cli_usage');
    if (a.seat.detail === WRONG.detail) assert.deepEqual([a.plan, a.surfaces.find((x) => x.kind === 'claude_cli')!.ready], [null, false], 'and nothing can be moved there');
  }
  assert.ok(s.logs.filter((m) => m.includes('do not match the seat account')).length < s.cli.runs / 2, 'not said at every check');

  // a new sign-in on it starts from nothing
  await s.p.connectSeat(accB);
  t.mock.timers.tick(10_000); // the look after a sign-in
  await until(() => s.acc().seat.connected);
  s.cli.says = week(29, IN_THE_WEEK);
  await s.later(60 * MIN); // no fresh figure of the app: nothing speaks against it
  assert.deepEqual([s.acc().seat, s.shown()], [RIGHT, [29, 'cli_usage']]);
});
