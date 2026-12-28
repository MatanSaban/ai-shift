// "sign in again" on a connected seat (Claude Code keeps the plan type it stored at sign-in, so the
// label stays old after an upgrade). The seat keeps its label, numbers and connected state until the new
// sign-in shows; another account's numbers never appear. The real provider on the synthetic fixture.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountState, ProviderContext } from '../../../src/shared/contract.ts';
import { createClaudeProvider } from '../../../src/engine/claude/index.ts';
import type { ProbeRunner } from '../../../src/engine/claude/probe.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { buildClaudeFixture, signInSeat, ACC_B, ORG_A, ORG_B } from './fixture.ts';
import { seatDirFor } from '../../../src/engine/claude/seats.ts';
import { tempDir } from '../core/tmp.ts';

const NOW = Date.parse('2026-12-07T14:10:00Z');
const MIN = 60_000;
const accB = `claude:${ACC_B.slice(0, 8)}`;

/** Account B, its seat signed in as a 5x plan with 28 % of the week used; `seat` scripts what the CLI says next. */
async function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setInterval'] }); // the 10 s login watch, stepped by hand
  const root = tempDir('shift-claude-r17-');
  const fx = buildClaudeFixture(root, NOW);
  const dataDir = path.join(root, 'shift');
  signInSeat(seatDirFor(dataDir, ACC_B), ORG_B);
  const clock = { now: NOW };
  const seat = { org: ORG_B, tier: 'max_5x', loggedIn: true, fail: false };
  const runs = { auth: 0, usage: 0, gate: null as Promise<void> | null };
  const probe: ProbeRunner = async (file, args, o) => {
    if (args.includes('auth')) {
      runs.auth++;
      if (seat.fail) throw new Error('spawn failed');
      const body = seat.loggedIn ? { loggedIn: true, orgId: seat.org, subscriptionType: 'max', planTier: seat.tier } : { loggedIn: false };
      return { code: seat.loggedIn ? 0 : 1, stdout: JSON.stringify(body), stderr: '', timedOut: false };
    }
    if (args[1] === '/usage') {
      runs.usage++;
      if (runs.gate) await runs.gate;
    }
    return fx.probe(file, args, o);
  };
  const launcher = createRecordingLauncher();
  const seen: AccountState[] = []; // account B in every state the UI could have shown
  const logs: string[] = [];
  const ctx: ProviderContext = { dataDir, env: fx.env, now: () => clock.now, log: (_l, m) => void logs.push(m), launcher, onChange: () => { const a = p.accounts().find((x) => x.id === accB); if (a) seen.push(a); }, onHandoffUpdate: () => {} };
  const p = createClaudeProvider(ctx, { probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: true } });
  t.after(() => p.stop());
  const acc = () => p.accounts().find((a) => a.id === accB)!;
  const shown = () => { const { plan, seat: s, usage, surfaces } = acc(); return { plan, seat: s, usage, surfaces }; };
  const week = () => acc().usage.windows.find((x) => x.id === 'seven_day')?.usedPercent ?? null;
  /** one step of the login watch, waited for */
  const watchTick = async () => {
    const n = runs.auth;
    t.mock.timers.tick(10_000);
    await until(() => runs.auth > n);
    await settle();
  };
  const storedUsage = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'claude-cli-usage-state.json'), 'utf8')).seats[accB] ?? null;
  await p.start();
  await p.ready();
  await until(() => acc().usage.source === 'cli_usage');
  assert.equal(acc().plan, 'Max 5x');
  assert.equal(week(), 28);
  seen.length = 0;
  return { p, fx, clock, seat, runs, launcher, seen, logs, acc, shown, week, watchTick, storedUsage, dataDir };
}
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), 'condition not reached');
}
const settle = () => new Promise((r) => setTimeout(r, 30));

test('a connected seat keeps label, numbers and state while the sign-in is open; closing it without signing in changes nothing', async (t) => {
  const s = await setup(t);
  const before = s.shown();
  await s.p.connectSeat(accB);
  const spec = s.launcher.calls[0].spec!;
  assert.equal(spec.kind, 'terminal');
  assert.deepEqual(spec.args.slice(-2), ['auth', 'login'], 'the same official sign-in');
  assert.equal(spec.env!.CLAUDE_CONFIG_DIR, seatDirFor(s.dataDir, ACC_B));
  assert.deepEqual(s.shown(), before, 'right after the click');
  await s.watchTick();
  assert.deepEqual(s.shown(), before, 'the watch reads the old sign-in');
  // the CLI between the old and the new login, and a check that fails: neither is a sign-out
  s.seat.loggedIn = false;
  await s.watchTick();
  s.seat.fail = true;
  await s.watchTick();
  assert.deepEqual(s.shown(), before);
  // the user closes the terminal, nothing was signed in; the first check after it fails, the next one works
  const n = s.runs.auth;
  s.launcher.exit(1);
  await until(() => s.runs.auth > n);
  await settle();
  assert.deepEqual(s.shown(), before, 'a failed check after closing is not a sign-out either');
  Object.assign(s.seat, { loggedIn: true, fail: false });
  await s.watchTick();
  assert.deepEqual(s.shown(), before);
  assert.deepEqual(s.seen, [], 'the UI never got another state');
  assert.equal(s.storedUsage().windows.find((x: { id: string }) => x.id === 'seven_day').usedPercent, 28, 'the persisted numbers stay too');
});

test('the new sign-in updates the plan label on the next step of the 10 s watch, numbers untouched', async (t) => {
  const s = await setup(t);
  const before = s.shown();
  await s.p.connectSeat(accB);
  s.seat.tier = 'max_20x';
  await s.watchTick();
  assert.deepEqual(s.shown(), { ...before, plan: 'Max 20x' }, 'only the label changed');
  s.launcher.exit(0);
  await settle();
  assert.equal(s.acc().plan, 'Max 20x');
  assert.deepEqual([...new Set(s.seen.map((a) => `${a.plan} ${a.seat.connected}`))], ['Max 20x true'], 'no other state on the way');
});

test('a sign-in that ends after the 10 minute watch still updates the label when its terminal closes', async (t) => {
  const s = await setup(t);
  await s.p.connectSeat(accB);
  s.clock.now += 11 * MIN;
  const n = s.runs.auth;
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(s.runs.auth, n, 'the watch is over');
  s.seat.tier = 'max_20x';
  s.launcher.exit(0);
  await until(() => s.acc().plan === 'Max 20x');
});

test('a different account is caught, and its numbers never appear, also when a /usage run ends before the next check', async (t) => {
  const s = await setup(t);
  await s.p.connectSeat(accB);
  // a run is under way while another account signs in; its numbers are close to the app's own figure
  // (25 %), so only the account check can tell them apart
  let release = () => {};
  s.runs.gate = new Promise((r) => { release = r; });
  s.clock.now += 2 * MIN;
  await s.p.refresh(accB);
  await until(() => s.runs.usage === 2);
  Object.assign(s.seat, { org: ORG_A, tier: 'max_20x' });
  s.fx.usageOverride.week = 35;
  release();
  await until(() => s.acc().seat.detail === 'seat.wrong_account');
  assert.equal(s.acc().seat.connected, false);
  assert.equal(s.acc().plan, null, 'not the other account\'s plan');
  await s.watchTick();
  s.launcher.exit(0);
  await settle();
  assert.equal(s.acc().seat.detail, 'seat.wrong_account');
  assert.ok(s.seen.length > 0);
  for (const a of [...s.seen, s.acc()]) {
    assert.ok(!a.usage.windows.some((x) => x.usedPercent === 35), 'never the other account\'s percent');
    assert.notEqual(a.plan, 'Max 20x', 'never the other account\'s plan');
  }
  assert.equal(s.storedUsage(), null, 'nor on disk');
});

test('a run that ends while nobody is signed in is dropped: the last numbers stay', async (t) => {
  const s = await setup(t);
  await s.p.connectSeat(accB);
  const before = s.shown();
  s.seat.loggedIn = false;
  s.fx.usageOverride.week = 35;
  s.clock.now += 2 * MIN;
  await s.p.refresh(accB);
  await until(() => s.logs.some((m) => m.startsWith('cli_usage run dropped')));
  assert.deepEqual(s.shown(), before);
  // signed in again as the same account: the next run counts
  s.seat.loggedIn = true;
  s.launcher.exit(0);
  await settle();
  s.clock.now += 2 * MIN;
  await s.p.refresh(accB);
  await until(() => s.week() === 35);
  assert.equal(s.acc().seat.connected, true);
});

test('really signed out once the terminal closed: shown as it is', async (t) => {
  const s = await setup(t);
  await s.p.connectSeat(accB);
  s.seat.loggedIn = false;
  await s.watchTick();
  assert.equal(s.acc().seat.connected, true, 'not while the sign-in is open');
  s.launcher.exit(1);
  await until(() => !s.acc().seat.connected);
  assert.equal(s.acc().seat.detail, 'seat.not_signed_in');
});

test('two sign-in windows: closing one does not end the other', async (t) => {
  const s = await setup(t);
  await s.p.connectSeat(accB);
  await s.p.connectSeat(accB);
  s.seat.loggedIn = false;
  s.launcher.exit(1, 0);
  await s.watchTick();
  assert.equal(s.acc().seat.connected, true);
  s.launcher.exit(1, 1);
  await until(() => !s.acc().seat.connected);
});

test('not connected (first time, wrong account): connecting still starts from a clean slate', async (t) => {
  const s = await setup(t);
  // the seat turns out to hold another account (the /usage run of this refresh is held, so the old numbers are still stored)
  let release = () => {};
  s.runs.gate = new Promise((r) => { release = r; });
  s.seat.org = ORG_A;
  s.clock.now += 31 * MIN;
  await s.p.refresh(accB);
  await until(() => s.acc().seat.detail === 'seat.wrong_account');
  assert.notEqual(s.storedUsage(), null);
  await s.p.connectSeat(accB);
  assert.equal(s.storedUsage(), null, 'the old numbers are forgotten at once');
  release();
  s.seat.loggedIn = false;
  await s.watchTick();
  assert.deepEqual(s.acc().seat, { connected: false, detail: 'seat.not_signed_in' }, 'nothing is held back here');
  Object.assign(s.seat, { loggedIn: true, org: ORG_B });
  await s.watchTick();
  assert.equal(s.acc().seat.connected, true);
  assert.equal(s.acc().plan, 'Max 5x');
});
