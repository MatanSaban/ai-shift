// One conversation id under two accounts after a desktop hand-over. A task is (account, id);
// desktop hand-overs settle; the limit trigger skips repeats on the source. Fake providers, injected
// clock, temp dirs removed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountState, AppState, HandoffRequest, HandoffResult, Provider, ProviderContext, ProviderId, TaskState } from '../../../src/shared/contract.ts';
import { type ProviderSpec } from '../../../src/engine/index.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { evaluate, rememberHandover, isRepeatLimit, awaitingSettle, pruneRecords, transferForTask, REPEAT_FALLBACK_MS, AWAITING_DONE_MS, type RulesMemory, type TransferRecord } from '../../../src/engine/rules.ts';
import { loadSettings } from '../../../src/engine/settings.ts';
import { account, allTargets, createEngine, stopped, task, win } from './helpers.ts';
import { tempDir } from './tmp.ts';

const MIN = 60_000;
const H = 3600_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
    await sleep(10);
  }
}

interface Fake extends Provider { list: AccountState[]; handoffs: Array<{ to: string; req: HandoffRequest }>; opened: string[]; result: HandoffResult; ctx: ProviderContext | null }
function fake(id: ProviderId, list: AccountState[]): Fake {
  const p: Fake = {
    id, list, handoffs: [], opened: [], ctx: null,
    result: { state: 'awaiting_user', detail: 'transfer.awaiting_takeover' },
    async start() {}, async stop() {},
    accounts() { return p.list; },
    async refresh() {},
    transcriptPath() { return null; },
    async receiveHandoff(to, req) { p.handoffs.push({ to, req }); return p.result; },
    async connectSeat() {}, async openAccount() {},
    async openTask(taskId) { p.opened.push(`?|${taskId}`); },
    async addAccount() { throw new Error('account.add_failed'); },
    async removeAccount() { throw new Error('account.not_removable'); },
  };
  (p as Fake & { openTaskOf: (a: string, t: string) => Promise<void> }).openTaskOf = async (a, t) => { p.opened.push(`${a}|${t}`); };
  return p;
}
const spec = (p: Fake): ProviderSpec => ({ id: p.id, create: (ctx) => { p.ctx = ctx; return p; } });
const A = 'claude:aaaa';
const B = 'claude:bbbb';
const C = 'claude:cccc';
const copy = (s: AppState, acc: string, id: string): TaskState | undefined => s.accounts.find((a) => a.id === acc)?.tasks.find((t) => t.id === id);
const exhausted = (resetsAt: number) => ({ windows: [win('seven_day', 100, { exhausted: true, resetsAt })], source: 'cli_usage' as const, dataAt: 0, stale: false, note: null });

function engineWith(dir: string, P: Fake, clock: { now: number }, extra: Fake[] = []) {
  return createEngine({ dataDir: dir, env: {}, now: () => clock.now, launcher: createRecordingLauncher(), providers: [spec(P), ...extra.map(spec)], tickMs: 10 });
}

test('same id under two accounts: the transfer and the moved status belong to the source copy only; notices carry accountId', async () => {
  const dir = tempDir('shift-r7-');
  const clock = { now: Date.UTC(2026, 11, 5, 17, 0, 0) };
  const P = fake('claude', [
    account(A, { tasks: [stopped('x', A, clock.now - 2 * MIN)] }),
    account(B, { tasks: [task('x', B, { lastActivityAt: clock.now - 10 * MIN })] }),
    account(C),
  ]);
  const engine = engineWith(dir, P, clock);
  await engine.start();
  await until(() => engine.getState().transfers.length === 1);
  let s = engine.getState();
  const tr = s.transfers[0];
  assert.deepEqual([tr.fromAccountId, tr.state], [A, 'pending']);
  assert.equal(copy(s, A, 'x')!.transfer?.id, tr.id);
  assert.equal(copy(s, B, 'x')!.transfer, null, "B's copy is another task");
  const ask = s.notices.find((n) => n.text === 'notice.limit')!;
  assert.equal(ask.params?.accountId, A);
  await engine.dispatch({ type: 'transfer.confirm', transferId: tr.id });
  await until(() => engine.getState().transfers[0].state === 'awaiting_user');
  s = engine.getState();
  assert.equal(P.handoffs[0].req.task.accountId, A, 'executeTransfer used the source copy');
  assert.equal(copy(s, A, 'x')!.status, 'moved');
  assert.equal(copy(s, B, 'x')!.status, 'idle');
  assert.equal(s.notices.find((n) => n.text === 'notice.transfer_awaiting')!.params?.accountId, A);
  await engine.stop();
});

test('manual move: fromAccountId picks the copy; without it the only other holder, else the limit_stopped one, else transfer.source_ambiguous', async () => {
  const dir = tempDir('shift-r7-');
  const clock = { now: Date.UTC(2026, 11, 5, 17, 0, 0) };
  const P = fake('claude', [
    account(A, { tasks: [task('x', A, { lastActivityAt: clock.now - 30 * MIN }), task('y', A), task('z', A)] }),
    account(B, { tasks: [task('x', B, { lastActivityAt: clock.now - 5 * MIN }), stopped('y', B, clock.now - 3 * H), task('z', B)] }),
    account(C, { tasks: [task('z', C)] }),
  ]);
  const engine = engineWith(dir, P, clock);
  await engine.start();
  // with fromAccountId: B's copy of x to C
  await engine.dispatch({ type: 'transfer.request', taskId: 'x', toAccountId: C, fromAccountId: B });
  await until(() => P.handoffs.length === 1);
  assert.equal(P.handoffs[0].req.task.accountId, B);
  assert.equal(engine.getState().transfers.find((t) => t.taskId === 'x')!.fromAccountId, B);
  // without it, to B: A is the only other holder of x
  await engine.dispatch({ type: 'transfer.request', taskId: 'x', toAccountId: B });
  await until(() => P.handoffs.length === 2);
  assert.equal(P.handoffs[1].req.task.accountId, A);
  // without it, to C: y is under A and B, stopped on B only -> B
  await engine.dispatch({ type: 'transfer.request', taskId: 'y', toAccountId: C });
  await until(() => P.handoffs.length === 3);
  assert.equal(P.handoffs[2].req.task.accountId, B);
  // without it: z is under A, B and C, none stopped -> rejected
  await engine.dispatch({ type: 'transfer.request', taskId: 'z', toAccountId: C });
  const s = engine.getState();
  assert.equal(P.handoffs.length, 3);
  assert.ok(s.notices.some((n) => n.text === 'notice.action_failed' && n.params?.error === 'transfer.source_ambiguous'));
  // a fromAccountId that does not hold the task
  await engine.dispatch({ type: 'transfer.request', taskId: 'y', toAccountId: A, fromAccountId: C });
  assert.ok(engine.getState().notices.some((n) => n.params?.error === 'transfer.task_missing'));
  await engine.stop();
});

test('an awaiting_user hand-over blocks a new move of the same (task, source) only', async () => {
  const dir = tempDir('shift-r7-');
  const clock = { now: Date.UTC(2026, 11, 5, 17, 0, 0) };
  const P = fake('claude', [account(A, { tasks: [task('x', A)] }), account(B), account(C)]);
  const engine = engineWith(dir, P, clock);
  await engine.start();
  await engine.dispatch({ type: 'transfer.request', taskId: 'x', toAccountId: B, fromAccountId: A });
  await until(() => engine.getState().transfers[0]?.state === 'awaiting_user');
  // the app created B's copy
  P.list = [account(A, { tasks: [task('x', A)] }), account(B, { tasks: [task('x', B, { lastActivityAt: clock.now + 1000 })] }), account(C)];
  P.ctx!.onChange();
  await engine.dispatch({ type: 'transfer.request', taskId: 'x', toAccountId: C, fromAccountId: A });
  assert.equal(P.handoffs.length, 1, 'same (task, A): blocked while awaiting');
  await engine.dispatch({ type: 'transfer.request', taskId: 'x', toAccountId: C, fromAccountId: B });
  await until(() => P.handoffs.length === 2);
  assert.equal(P.handoffs[1].req.task.accountId, B, "B's copy moves");
  await engine.stop();
});

test('awaiting_user settles: target copy runs (taken_over), notice dismissed, 30 min (opened_app); the copy-prompt toast data stays until then', async () => {
  const dir = tempDir('shift-r7-');
  const clock = { now: Date.UTC(2026, 11, 5, 17, 0, 0) };
  const base = () => [account(A, { tasks: [task('x', A), task('y', A), task('z', A)] }), account(B), account(C)];
  const P = fake('claude', base());
  P.result = { state: 'awaiting_user', detail: 'transfer.awaiting_takeover', prompt: 'go on' };
  const engine = engineWith(dir, P, clock);
  await engine.start();
  for (const id of ['x', 'y', 'z']) await engine.dispatch({ type: 'transfer.request', taskId: id, toAccountId: B, fromAccountId: A });
  await until(() => engine.getState().transfers.filter((t) => t.state === 'awaiting_user').length === 3);
  const idOf = (id: string) => engine.getState().transfers.find((t) => t.taskId === id)!.id;
  const stateOf = (id: string) => engine.getState().transfers.find((t) => t.taskId === id)!;

  // B's copy of x appears with a fresh lastActivityAt (the app created the record): NOT done yet
  P.list = base();
  P.list[1].tasks = [task('x', B, { lastActivityAt: clock.now + 30_000 })];
  clock.now += MIN;
  P.ctx!.onChange();
  await sleep(40);
  assert.equal(stateOf('x').state, 'awaiting_user');
  assert.ok(engine.getState().notices.some((n) => n.id === `awaiting:${idOf('x')}`), 'awaiting notice (copy prompt) still there');
  assert.equal(stateOf('x').prompt, 'go on');

  // (a) the copy in B runs: done / transfer.taken_over
  P.list[1].tasks = [task('x', B, { status: 'running', lastActivityAt: clock.now })];
  P.ctx!.onChange();
  await until(() => stateOf('x').state === 'done');
  assert.equal(stateOf('x').detail, 'transfer.taken_over');
  assert.ok(!engine.getState().notices.some((n) => n.id === `awaiting:${idOf('x')}`));
  assert.ok(engine.getState().activity.some((e) => e.text === 'activity.transfer_done' && e.params?.detail === 'transfer.taken_over'));

  // (b) dismissing the awaiting notice of y
  await engine.dispatch({ type: 'notice.dismiss', id: `awaiting:${idOf('y')}` });
  assert.deepEqual([stateOf('y').state, stateOf('y').detail], ['done', 'transfer.opened_app']);

  // (c) z after 30 min
  clock.now += AWAITING_DONE_MS - 2 * MIN;
  await sleep(40);
  assert.equal(stateOf('z').state, 'awaiting_user');
  clock.now += 2 * MIN;
  await until(() => stateOf('z').state === 'done');
  assert.equal(stateOf('z').detail, 'transfer.opened_app');
  await engine.stop();
});

test('legacy stuck awaiting records settle on the first rules pass; the newer limit error of the original is then a silent repeat', async () => {
  const dir = tempDir('shift-r7-');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ transfer: { onLimit: 'auto' } }));
  const t0 = Date.UTC(2026, 11, 5, 17, 4, 0);
  const clock = { now: t0 + 10 * MIN };
  // the file of an older version: awaiting_user, no handedAt, nothing in memory.repeats
  const legacy = (id: string, taskId: string) => ({
    info: { id, taskId, fromAccountId: B, toAccountId: A, method: 'claude_desktop', state: 'awaiting_user', trigger: 'limit', startsAt: null, updatedAt: t0 + 20_000, detail: 'transfer.awaiting_takeover', prompt: 'p' },
    createdAt: t0, limitAt: t0 - MIN, taskTitle: `T ${taskId}`, briefPath: null,
  });
  fs.writeFileSync(path.join(dir, 'engine-state.json'), JSON.stringify({
    version: 1,
    transfers: [legacy('tr_old1', 'x'), legacy('tr_old2', 'w')],
    memory: { handled: { [`x@${t0 - MIN}`]: t0, [`w@${t0 - MIN}`]: t0 }, raised: {} },
    notices: [{ id: 'awaiting:tr_old1', kind: 'transfer', text: 'notice.transfer_awaiting', taskId: 'x', at: t0, params: { task: 'T x', to: 'A', transferId: 'tr_old1' } }],
  }));
  // B's original of x got a NEWER limit error 2 min after the hand-over
  const P = fake('claude', [
    account(A, { tasks: [task('x', A, { status: 'running', lastActivityAt: clock.now })] }),
    account(B, { usage: exhausted(t0 + 48 * H), tasks: [stopped('x', B, t0 + 2 * MIN), task('w', B)] }),
    account(C),
  ]);
  const engine = engineWith(dir, P, clock);
  await engine.start();
  await sleep(60);
  const s = engine.getState();
  for (const id of ['tr_old1', 'tr_old2']) {
    const tr = s.transfers.find((t) => t.id === id)!;
    assert.deepEqual([tr.state, tr.detail], ['done', 'transfer.opened_app'], id);
  }
  assert.ok(!s.notices.some((n) => n.id === 'awaiting:tr_old1'));
  assert.equal(s.transfers.length, 2, 'the repeat limit event of the original makes no transfer');
  assert.ok(!s.notices.some((n) => n.kind === 'limit' || (n.kind === 'transfer' && n.id !== 'awaiting:tr_old1')), 'and no notice');
  assert.ok(!s.activity.some((e) => e.text === 'activity.limit'), 'and no limit activity');
  assert.equal(copy(s, B, 'x')!.status, 'moved', 'the original shows moved, not a fresh stop');
  await engine.stop();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'engine-state.json'), 'utf8'));
  assert.equal(saved.memory.repeats[`${B}|x`].until, t0 + 48 * H, "until = B's blockedUntil");
  assert.ok(saved.transfers.every((t: { handedAt?: number }) => t.handedAt === t0));
});

test('repeat guard (auto): further limits of the task on the source are skipped, also after a restart; the other copy still moves; manual moves are free', async () => {
  const dir = tempDir('shift-r7-');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ transfer: { onLimit: 'auto', countdownSec: 5, order: [A, B, C] } }));
  const t0 = Date.UTC(2026, 11, 5, 17, 0, 0);
  const clock = { now: t0 };
  const resetA = t0 + 30 * H;
  const P = fake('claude', [account(A, { usage: exhausted(resetA), tasks: [stopped('x', A, t0 - MIN)] }), account(B), account(C)]);
  let engine = engineWith(dir, P, clock);
  await engine.start();
  await until(() => engine.getState().transfers.length === 1);
  clock.now += 6_000;
  await until(() => engine.getState().transfers[0].state === 'awaiting_user');
  assert.equal(engine.getState().transfers[0].toAccountId, B);
  // the user dismisses the awaiting toast; then A's original errors again
  await engine.dispatch({ type: 'notice.dismiss', id: `awaiting:${engine.getState().transfers[0].id}` });
  clock.now += 2 * MIN;
  P.list = [
    account(A, { usage: exhausted(resetA), tasks: [stopped('x', A, clock.now - 10_000)] }),
    account(B, { tasks: [task('x', B, { lastActivityAt: clock.now })] }),
    account(C),
  ];
  P.ctx!.onChange();
  await sleep(60);
  assert.equal(engine.getState().transfers.length, 1, 'repeat: no second move of A\'s copy');
  await engine.stop();

  // restart: still a repeat (memory persisted), even for an event the new process has not seen
  clock.now += MIN;
  P.list[0] = account(A, { usage: exhausted(resetA), tasks: [stopped('x', A, clock.now - 5_000)] });
  engine = engineWith(dir, P, clock);
  await engine.start();
  await sleep(60);
  assert.equal(engine.getState().transfers.length, 1, 'still a repeat after the restart');
  assert.ok(!engine.getState().notices.some((n) => n.kind === 'transfer' || n.kind === 'limit'));

  // B's copy of the same conversation hits a limit: a NEW event, moved (A blocked -> C)
  clock.now += MIN;
  P.list[1] = account(B, { tasks: [stopped('x', B, clock.now - 5_000)] });
  P.ctx!.onChange();
  await until(() => engine.getState().transfers.length === 2);
  const second = engine.getState().transfers.find((t) => t.fromAccountId === B)!;
  assert.deepEqual([second.taskId, second.toAccountId, second.trigger], ['x', C, 'limit']);
  clock.now += 6_000;
  await until(() => engine.getState().transfers.find((t) => t.id === second.id)!.state === 'awaiting_user');

  // a manual move of A's copy is never blocked by the guard
  await engine.dispatch({ type: 'transfer.request', taskId: 'x', toAccountId: C, fromAccountId: A });
  await until(() => engine.getState().transfers.filter((t) => t.fromAccountId === A).length === 2);
  assert.equal(engine.getState().transfers.find((t) => t.fromAccountId === A && t.trigger === 'manual')!.toAccountId, C);
  await engine.stop();
});

test('no rules pass before every provider started: a slow Claude start does not send a limit stop to Codex', async () => {
  const dir = tempDir('shift-r7-');
  const clock = { now: Date.UTC(2026, 11, 5, 17, 0, 0) };
  // Claude's accounts are listed at once, but its receive surfaces are ready only when start() ends
  const notReady = [{ kind: 'claude_desktop' as const, ready: false, detail: null }, { kind: 'claude_cli' as const, ready: false, detail: null }];
  const P = fake('claude', [account(A, { tasks: [stopped('x', A, clock.now - MIN)] }), account(B, { surfaces: notReady })]);
  let release: () => void = () => {};
  P.start = () => new Promise<void>((r) => { release = () => { P.list = [P.list[0], account(B)]; r(); }; });
  const X = fake('codex', [account('codex:main')]);
  X.start = async () => { X.ctx!.onChange(); }; // the Codex provider reports a change while Claude is still starting
  const engine = engineWith(dir, P, clock, [X]);
  const started = engine.start();
  await sleep(60);
  assert.equal(engine.getState().transfers.length, 0, 'nothing decided while Claude starts');
  release();
  await started;
  await until(() => engine.getState().transfers.length === 1);
  assert.equal(engine.getState().transfers[0].toAccountId, B, 'same provider first, once it is known');
  await engine.stop();
});

test('task.open goes to the copy of the given account', async () => {
  const dir = tempDir('shift-r7-');
  const clock = { now: Date.UTC(2026, 11, 5, 17, 0, 0) };
  const P = fake('claude', [account(A, { tasks: [task('x', A)] }), account(B, { tasks: [task('x', B)] })]);
  const engine = engineWith(dir, P, clock);
  await engine.start();
  await engine.dispatch({ type: 'task.open', taskId: 'x', accountId: B });
  await engine.dispatch({ type: 'task.open', taskId: 'x' });
  assert.deepEqual(P.opened, [`${B}|x`, `${A}|x`]);
  await engine.stop();
});

test('rules: repeat guard keys, until (blockedUntil or + 5 h), pruning by until; awaitingSettle; transferForTask by source', () => {
  const now = Date.UTC(2026, 11, 5, 17, 0, 0);
  const m: RulesMemory = { handled: {}, raised: {} };
  rememberHandover(m, A, 'x', now, now + 30 * H);
  rememberHandover(m, B, 'x', now, null);
  rememberHandover(m, C, 'x', now, now - H); // a block that already ended: unknown
  assert.deepEqual(m.repeats, { [`${A}|x`]: { at: now, until: now + 30 * H }, [`${B}|x`]: { at: now, until: now + REPEAT_FALLBACK_MS }, [`${C}|x`]: { at: now, until: now + REPEAT_FALLBACK_MS } });
  const lim = (at: number) => ({ id: 'x', limit: { message: 'm', kind: 'weekly', at, resetsAt: null } });
  assert.equal(isRepeatLimit(m, A, lim(now + 29 * H)), true);
  assert.equal(isRepeatLimit(m, A, lim(now + 30 * H)), false, 'at until: a new event');
  assert.equal(isRepeatLimit(m, 'claude:dddd', lim(now + MIN)), false, 'another account');
  // evaluate: repeat handled silently; the same id on another account is a new event
  const settings = loadSettings({ accounts: allTargets, transfer: { onLimit: 'ask' } });
  const accs = [account(A, { tasks: [stopped('x', A, now + MIN)] }), account(B, { tasks: [stopped('x', B, now + MIN + 1)] }), account(C)];
  const r = evaluate({ now: now + 2 * MIN, settings, accounts: accs, transfers: [], memory: { handled: {}, raised: {}, repeats: { [`${A}|x`]: { at: now, until: now + H } } }, newId: () => 'tr_n' });
  assert.deepEqual(r.handledKeys.sort(), [`x@${now + MIN}`, `x@${now + MIN + 1}`].sort());
  assert.equal(r.create.length, 1);
  assert.equal(r.create[0].info.fromAccountId, B);
  assert.equal(r.raise.length, 1);
  assert.equal(r.raise[0].params?.accountId, B);
  // prune
  pruneRecords([], m, now + 6 * H);
  assert.deepEqual(Object.keys(m.repeats!), [`${A}|x`]);
  // awaitingSettle
  const rec = (o: Partial<TransferRecord> = {}): TransferRecord => ({ info: { id: 't', taskId: 'x', fromAccountId: A, toAccountId: B, method: 'claude_desktop', state: 'awaiting_user', trigger: 'limit', startsAt: null, updatedAt: now, detail: null }, createdAt: now, limitAt: null, taskTitle: 'x', briefPath: null, handedAt: now, ...o });
  const bIdle = [account(B, { tasks: [task('x', B, { lastActivityAt: now + 10 * MIN })] })];
  assert.equal(awaitingSettle(rec(), bIdle, now + 10 * MIN), null);
  const bRuns = [account(B, { tasks: [task('x', B, { status: 'running' })] })];
  assert.equal(awaitingSettle(rec(), bRuns, now + MIN), 'transfer.taken_over', 'a provider without turn stamps: the list has to do');
  // with stamps: the list says "running" also when the app only opened the conversation, so a turn has to follow
  assert.deepEqual([null, now - MIN, now + 4000, now + 6000].map((at) => awaitingSettle(rec(), bRuns, now + MIN, at)), [null, null, null, 'transfer.taken_over']);
  assert.equal(awaitingSettle(rec(), bIdle, now + MIN, now + 6000), null, 'a turn, but not in the copy of the target');
  assert.equal(awaitingSettle(rec(), bRuns, now + AWAITING_DONE_MS, null), 'transfer.opened_app', 'and no longer than half an hour');
  assert.equal(awaitingSettle(rec(), bIdle, now + AWAITING_DONE_MS), 'transfer.opened_app');
  assert.equal(awaitingSettle(rec({ handedAt: undefined }), bIdle, now), 'transfer.opened_app');
  // transferForTask: only transfers from the copy's own account
  const done = rec({ info: { ...rec().info, state: 'done' } });
  assert.equal(transferForTask(task('x', A), [done]), done);
  assert.equal(transferForTask(task('x', B), [done]), null);
});
