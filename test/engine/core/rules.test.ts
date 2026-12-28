import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultSettings, mergeSettings } from '../../../src/engine/settings.ts';
import {
  evaluate,
  selectTarget,
  readyMethod,
  cancelTransfer,
  confirmTransfer,
  applyHandoffResult,
  transferForTask,
  movedStatus,
  limitKey,
  type RulesMemory,
  type TransferRecord,
} from '../../../src/engine/rules.ts';
import { deriveHealth, tightestWindow } from '../../../src/engine/health.ts';
import { account, allTargets, stopped, task, win, claudeSurfaces } from './helpers.ts';

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const MIN = 60_000;

function mem(): RulesMemory {
  return { handled: {}, raised: {} };
}
let seq = 0;
const newId = () => `tr_${++seq}`;

function settings(patch: unknown = {}) {
  return mergeSettings({ ...defaultSettings(), accounts: allTargets }, patch);
}

test('limit trigger, ask mode: one pending transfer + a limit notice with params', () => {
  const A = account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', NOW - 2 * MIN)] });
  const B = account('claude:bbbb');
  const r = evaluate({ now: NOW, settings: settings(), accounts: [A, B], transfers: [], memory: mem(), newId });
  assert.equal(r.create.length, 1);
  const t = r.create[0].info;
  assert.equal(t.state, 'pending');
  assert.equal(t.startsAt, null);
  assert.equal(t.detail, 'transfer.awaiting_confirm');
  assert.equal(t.trigger, 'limit');
  assert.equal(t.toAccountId, 'claude:bbbb');
  assert.equal(t.method, 'claude_desktop');
  assert.deepEqual(r.handledKeys, [limitKey('t1', NOW - 2 * MIN)]);
  assert.equal(r.raise[0].kind, 'limit');
  assert.equal(r.raise[0].text, 'notice.limit');
  assert.deepEqual(r.raise[0].params, { task: 'Task t1', account: 'claude:aaaa', accountId: 'claude:aaaa', to: 'claude:bbbb', transferId: t.id });
  assert.deepEqual(r.due, [], 'pending is never due by itself');
});

test('limit trigger, auto mode: countdown ends countdownSec later, then it is due', () => {
  const s = settings({ transfer: { onLimit: 'auto', countdownSec: 20 } });
  const A = account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', NOW - MIN)] });
  const B = account('claude:bbbb');
  const r = evaluate({ now: NOW, settings: s, accounts: [A, B], transfers: [], memory: mem(), newId });
  assert.equal(r.create[0].info.startsAt, NOW + 20_000);
  assert.equal(r.raise[0].text, 'notice.transfer_countdown');
  assert.deepEqual(r.due, []);
  const transfers = r.create;
  const m: RulesMemory = { handled: { [r.handledKeys[0]]: NOW }, raised: {} };
  const r2 = evaluate({ now: NOW + 19_999, settings: s, accounts: [A, B], transfers, memory: m, newId });
  assert.deepEqual(r2.due, []);
  assert.equal(r2.create.length, 0, 'no second transfer for the same event');
  const r3 = evaluate({ now: NOW + 20_000, settings: s, accounts: [A, B], transfers, memory: m, newId });
  assert.deepEqual(r3.due, [transfers[0].info.id]);
});

test('countdown 0 is due in the same pass', () => {
  const s = settings({ transfer: { onLimit: 'auto', countdownSec: 0 } });
  const A = account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', NOW - MIN)] });
  const r = evaluate({ now: NOW, settings: s, accounts: [A, account('claude:bbbb')], transfers: [], memory: mem(), newId });
  assert.deepEqual(r.due, [r.create[0].info.id]);
});

test('auto mode counts down only towards the way the user chose; a stand-in for it is a question', () => {
  const A = account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', NOW - MIN)] });
  const plan = (claudeMethod: string, target = account('claude:bbbb')) =>
    evaluate({ now: NOW, settings: settings({ transfer: { onLimit: 'auto', countdownSec: 0, claudeMethod } }), accounts: [A, target], transfers: [], memory: mem(), newId });
  const told = (r: ReturnType<typeof plan>) => [r.create[0].info.method, r.create[0].info.state, r.create[0].info.startsAt, r.raise[0].text, r.due.length];
  const [app, terminal] = [account('claude:bbbb', { surfaces: claudeSurfaces(true, false) }), account('claude:bbbb', { surfaces: claudeSurfaces(false, true) })];
  assert.deepEqual(told(plan('claude_desktop', app)), ['claude_desktop', 'countdown', NOW, 'notice.transfer_countdown', 1]);
  assert.deepEqual(told(plan('claude_desktop', terminal)), ['claude_cli', 'pending', null, 'notice.limit', 0]);
  assert.deepEqual(told(plan('claude_cli', terminal)), ['claude_cli', 'countdown', NOW, 'notice.transfer_countdown', 1]);
  assert.deepEqual(told(plan('claude_cli', app)), ['claude_desktop', 'pending', null, 'notice.limit', 0]);
  assert.deepEqual(told(plan('claude_desktop', account('codex:cccc'))), ['codex_brief', 'countdown', NOW, 'notice.transfer_countdown', 1]);
});

test('no trigger: stale stop, master switch off, onLimit off, disabled source, already handled', () => {
  const B = account('claude:bbbb');
  const fresh = account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', NOW - 5 * MIN)] });
  const stale = account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', NOW - 31 * MIN)] });
  const run = (accs = [fresh, B], s = settings(), m = mem()) => evaluate({ now: NOW, settings: s, accounts: accs, transfers: [], memory: m, newId }).create.length;
  assert.equal(run(), 1);
  assert.equal(run([stale, B]), 0, 'older than freshnessMin (30)');
  assert.equal(run([stale, B], settings({ transfer: { freshnessMin: 60 } })), 1, 'freshness is configurable');
  assert.equal(run(undefined, settings({ transfer: { enabled: false } })), 0);
  assert.equal(run(undefined, settings({ transfer: { onLimit: 'off' } })), 0);
  assert.equal(run(undefined, settings({ accounts: { 'claude:aaaa': { enabled: false } } })), 0);
  assert.equal(run(undefined, settings(), { handled: { [limitKey('t1', NOW - 5 * MIN)]: NOW - MIN }, raised: {} }), 0, 'dedupe on limit.at');
  // a NEW limit event of the same task triggers again
  assert.equal(run(undefined, settings(), { handled: { [limitKey('t1', NOW - 50 * MIN)]: NOW - 40 * MIN }, raised: {} }), 1);
});

test('no second transfer while one is active for the task', () => {
  const A = account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', NOW - MIN)] });
  const active: TransferRecord = {
    info: { id: 'x', taskId: 't1', fromAccountId: 'claude:aaaa', toAccountId: 'claude:bbbb', method: 'claude_desktop', state: 'awaiting_user', trigger: 'manual', startsAt: null, updatedAt: NOW, detail: null },
    createdAt: NOW - 10_000, limitAt: null, taskTitle: 't', briefPath: null,
  };
  const r = evaluate({ now: NOW, settings: settings(), accounts: [A, account('claude:bbbb')], transfers: [active], memory: mem(), newId });
  assert.equal(r.create.length, 0);
});

test('target selection: order, enabled, not source, not exhausted, ready surface; all exhausted = earliest reset', () => {
  const s = settings({ transfer: { order: ['codex:cccc', 'claude:bbbb'] } });
  const A = account('claude:aaaa');
  const B = account('claude:bbbb');
  const C = account('codex:cccc');
  // same provider first, even when Codex is first in the order
  assert.deepEqual(selectTarget(s, [A, B, C], 'claude:aaaa'), { ok: true, accountId: 'claude:bbbb', method: 'claude_desktop' });
  assert.deepEqual(selectTarget(settings(), [A, B, C], 'claude:aaaa'), { ok: true, accountId: 'claude:bbbb', method: 'claude_desktop' }, 'no order: accounts order');
  const s2 = settings({ transfer: { order: ['codex:cccc', 'claude:bbbb'] }, accounts: { 'codex:cccc': { enabled: false } } });
  assert.equal((selectTarget(s2, [A, B, C], 'claude:aaaa') as { accountId: string }).accountId, 'claude:bbbb');
  const Bx = account('claude:bbbb', { health: 'exhausted', blockedUntil: NOW + 5 * 3600_000 });
  const Cx = account('codex:cccc', { health: 'exhausted', blockedUntil: NOW + 3600_000 });
  assert.deepEqual(selectTarget(s, [A, Bx, Cx], 'claude:aaaa'), { ok: false, earliestReset: NOW + 3600_000 });
  const Bn = account('claude:bbbb', { surfaces: claudeSurfaces(false, false) });
  const Cn = account('codex:cccc', { surfaces: [{ kind: 'codex_app', ready: false, detail: null }] });
  assert.deepEqual(selectTarget(s, [A, Bn, Cn], 'claude:aaaa'), { ok: false, earliestReset: null });
  // unknown health is allowed (no data yet), only exhausted is skipped
  assert.equal((selectTarget(settings(), [A, account('claude:bbbb', { health: 'unknown' })], 'claude:aaaa') as { ok: boolean }).ok, true);
});

test('provider rule: Claude to Claude, Codex to Codex, the other provider only as a fallback', () => {
  const A = account('claude:aaaa');
  const B = account('claude:bbbb');
  const C = account('codex:cccc');
  const D = account('codex:dddd');
  const s = settings({ transfer: { order: ['codex:cccc', 'claude:aaaa', 'claude:bbbb', 'codex:dddd'] } });
  const pick = (st: ReturnType<typeof settings>, accs: typeof A[], src: string) => selectTarget(st, accs, src) as { ok: boolean; accountId?: string };
  // source Claude, a free Claude and Codex first in the order -> the Claude
  assert.equal(pick(s, [A, B, C, D], 'claude:aaaa').accountId, 'claude:bbbb');
  // the only other Claude exhausted / hidden / disabled / pending / not ready -> Codex (first Codex in the order)
  const Bx = account('claude:bbbb', { health: 'exhausted', blockedUntil: NOW + 3600_000 });
  assert.equal(pick(s, [A, Bx, C, D], 'claude:aaaa').accountId, 'codex:cccc', 'exhausted');
  const sHidden = settings({ transfer: { order: s.transfer.order }, accounts: { 'claude:bbbb': { hidden: true } } });
  assert.equal(pick(sHidden, [A, B, C, D], 'claude:aaaa').accountId, 'codex:cccc', 'hidden');
  const sOff = settings({ transfer: { order: s.transfer.order }, accounts: { 'claude:bbbb': { enabled: false } } });
  assert.equal(pick(sOff, [A, B, C, D], 'claude:aaaa').accountId, 'codex:cccc', 'disabled');
  assert.equal(pick(s, [A, account('claude:bbbb', { pending: true }), C, D], 'claude:aaaa').accountId, 'codex:cccc', 'pending');
  assert.equal(pick(s, [A, account('claude:bbbb', { surfaces: claudeSurfaces(false, false) }), C, D], 'claude:aaaa').accountId, 'codex:cccc', 'no ready surface');
  // source Codex with a second Codex seat -> that seat, although Claude accounts come earlier in the order
  assert.equal(pick(s, [A, B, C, D], 'codex:cccc').accountId, 'codex:dddd');
  assert.equal(pick(s, [A, B, C, account('codex:dddd', { health: 'exhausted' })], 'codex:cccc').accountId, 'claude:aaaa', 'second seat out: Claude in order');
  // order respected inside a group
  const s2 = settings({ transfer: { order: ['codex:dddd', 'claude:bbbb', 'codex:cccc', 'claude:aaaa'] } });
  const E = account('claude:eeee');
  assert.equal(pick(s2, [A, B, C, D, E], 'claude:eeee').accountId, 'claude:bbbb');
  assert.equal(pick(s2, [A, Bx, C, D, E], 'claude:eeee').accountId, 'claude:aaaa');
  assert.equal(pick(s2, [account('claude:aaaa', { health: 'exhausted' }), Bx, C, D, E], 'claude:eeee').accountId, 'codex:dddd');
  // earliestReset still covers skipped accounts of both groups
  const Cx = account('codex:cccc', { health: 'exhausted', blockedUntil: NOW + 2 * 3600_000 });
  const Dx = account('codex:dddd', { health: 'exhausted', blockedUntil: NOW + 1800_000 });
  assert.deepEqual(selectTarget(s, [A, Bx, Cx, Dx], 'claude:aaaa'), { ok: false, earliestReset: NOW + 1800_000 });
  // the limit trigger uses the same rule
  const As = account('claude:aaaa', { tasks: [stopped('t9', 'claude:aaaa', NOW - MIN)] });
  const r = evaluate({ now: NOW, settings: s, accounts: [As, B, C, D], transfers: [], memory: mem(), newId });
  assert.equal(r.create[0].info.toAccountId, 'claude:bbbb');
  // unknown source id: falls back to the id prefix
  assert.equal(pick(s, [A, B, C, D], 'codex:zzzz').accountId, 'codex:cccc');
});

test('readyMethod: preferred Claude method, fallback to the other, codex only codex_brief', () => {
  const s = settings({ transfer: { claudeMethod: 'claude_cli' } });
  assert.equal(readyMethod(account('claude:b'), s), 'claude_cli');
  assert.equal(readyMethod(account('claude:b', { surfaces: claudeSurfaces(true, false) }), s), 'claude_desktop');
  assert.equal(readyMethod(account('claude:b', { surfaces: claudeSurfaces(true, false) }), s, 'claude_cli'), null, 'explicit method: no fallback');
  assert.equal(readyMethod(account('codex:c'), s), 'codex_brief');
  assert.equal(readyMethod(account('codex:c'), s, 'claude_cli'), null);
});

test('no target: a no-target notice once per event, the event stays open for later', () => {
  const A = account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', NOW - MIN)] });
  const B = account('claude:bbbb', { health: 'exhausted', blockedUntil: NOW + 3600_000 });
  const m = mem();
  const r = evaluate({ now: NOW, settings: settings(), accounts: [A, B], transfers: [], memory: m, newId });
  assert.equal(r.create.length, 0);
  assert.equal(r.handledKeys.length, 0);
  assert.equal(r.raise[0].text, 'notice.limit_no_target');
  assert.equal(r.raise[0].params?.reset, NOW + 3600_000);
  m.raised[r.raise[0].id] = NOW;
  const r2 = evaluate({ now: NOW + 1000, settings: settings(), accounts: [A, B], transfers: [], memory: m, newId });
  assert.equal(r2.raise.length, 0, 'not raised twice');
  const r3 = evaluate({ now: NOW + 2000, settings: settings(), accounts: [A, account('claude:bbbb')], transfers: [], memory: m, newId });
  assert.equal(r3.create.length, 1, 'a target that frees up inside the window still gets the task');
});

test('threshold: one ask notice per window per reset period, never a move', () => {
  const resets = NOW + 2 * 24 * 3600_000;
  const A = account('claude:aaaa', { usage: { windows: [win('seven_day', 92, { resetsAt: resets }), win('five_hour', 50, { kind: 'session' })], source: 'cli_usage', dataAt: NOW, stale: false, note: null } });
  const m = mem();
  const r = evaluate({ now: NOW, settings: settings(), accounts: [A, account('claude:bbbb')], transfers: [], memory: m, newId });
  assert.equal(r.create.length, 0);
  assert.equal(r.raise.length, 1);
  assert.equal(r.raise[0].kind, 'threshold');
  assert.equal(r.raise[0].params?.percent, 92);
  m.raised[r.raise[0].id] = NOW;
  assert.equal(evaluate({ now: NOW + MIN, settings: settings(), accounts: [A], transfers: [], memory: m, newId }).raise.length, 0);
  // next reset period -> a new notice
  const A2 = account('claude:aaaa', { usage: { windows: [win('seven_day', 95, { resetsAt: resets + 7 * 24 * 3600_000 })], source: 'cli_usage', dataAt: NOW, stale: false, note: null } });
  assert.equal(evaluate({ now: NOW + MIN, settings: settings(), accounts: [A2], transfers: [], memory: m, newId }).raise.length, 1);
  // threshold off
  assert.equal(evaluate({ now: NOW, settings: settings({ transfer: { thresholdPercent: null } }), accounts: [A], transfers: [], memory: mem(), newId }).raise.length, 0);
  // an exhausted window is a limit, not a threshold
  const Ax = account('claude:aaaa', { usage: { windows: [win('seven_day', 100, { exhausted: true })], source: 'cli_usage', dataAt: NOW, stale: false, note: null } });
  assert.equal(evaluate({ now: NOW, settings: settings(), accounts: [Ax], transfers: [], memory: mem(), newId }).raise.length, 0);
});

test('transitions: cancel, confirm, results, moved status', () => {
  const rec = (state: TransferRecord['info']['state'], startsAt: number | null = null): TransferRecord => ({
    info: { id: 'tr', taskId: 't1', fromAccountId: 'claude:aaaa', toAccountId: 'claude:bbbb', method: 'claude_cli', state, trigger: 'limit', startsAt, updatedAt: NOW, detail: null },
    createdAt: NOW, limitAt: NOW - MIN, taskTitle: 't', briefPath: null,
  });
  const c = rec('countdown', NOW + 20_000);
  assert.equal(confirmTransfer(c, NOW + 1), true);
  assert.equal(c.info.startsAt, NOW + 1);
  const d = rec('countdown', NOW + 20_000);
  assert.equal(cancelTransfer(d, NOW + 2), true);
  assert.equal(d.info.state, 'cancelled');
  assert.equal(cancelTransfer(d, NOW + 3), false);
  assert.equal(confirmTransfer(d, NOW + 3), false);
  const e = rec('countdown', NOW);
  applyHandoffResult(e, { state: 'running', detail: null }, NOW + 5);
  assert.equal(e.info.state, 'running');
  assert.equal(cancelTransfer(e, NOW + 6), false, 'a running move cannot be cancelled');

  const t = stopped('t1', 'claude:aaaa', NOW - MIN);
  assert.equal(transferForTask(t, [e]), e);
  assert.equal(movedStatus(t, e), true);
  assert.equal(movedStatus(task('t1', 'claude:aaaa', { status: 'running' }), e), false, 'running again = not moved');
  const failed = rec('failed');
  assert.equal(movedStatus(t, failed), false);
  // a transfer older than the task's current limit event is not shown on it
  const old = { ...rec('done'), createdAt: NOW - 10 * MIN };
  assert.equal(transferForTask(stopped('t1', 'claude:aaaa', NOW - MIN), [old]), null);
});

test('health: ok / warn at 75 / exhausted with blockedUntil / unknown; reset windows ignored', () => {
  const snap = (windows: ReturnType<typeof win>[], source: 'cli_usage' | 'none' = 'cli_usage') => ({ windows, source, dataAt: NOW, stale: false, note: null });
  assert.deepEqual(deriveHealth(snap([win('a', 74)]), NOW), { health: 'ok', blockedUntil: null });
  assert.deepEqual(deriveHealth(snap([win('a', 75)]), NOW), { health: 'warn', blockedUntil: null });
  assert.deepEqual(deriveHealth(snap([win('a', 100, { resetsAt: NOW + 10 }), win('b', 100, { exhausted: true, resetsAt: NOW + 20 })]), NOW), { health: 'exhausted', blockedUntil: NOW + 20 });
  assert.deepEqual(deriveHealth(snap([win('a', 100, { exhausted: true, resetsAt: NOW - 1 })]), NOW), { health: 'unknown', blockedUntil: null }, 'already reset');
  assert.deepEqual(deriveHealth(snap([], 'none'), NOW), { health: 'unknown', blockedUntil: null });
  assert.deepEqual(deriveHealth(snap([win('a', null)]), NOW), { health: 'unknown', blockedUntil: null });
  assert.equal(tightestWindow(snap([win('a', 10), win('b', 80), win('c', 50)]), NOW)?.id, 'b');
});
