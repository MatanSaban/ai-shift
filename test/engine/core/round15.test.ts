// The draft queue (Codex app / Claude draft targets). Fake providers with a recording
// launcher, injected clock, temp data dirs; every test drives the real engine through its actions
// and its rules pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountState, HandoffRequest, HandoffResult, Provider, ProviderContext, ProviderId } from '../../../src/shared/contract.ts';
import { DRAFT_REMIND_EVERY_MS, DRAFT_REMIND_FIRST_MS } from '../../../src/engine/rules.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { account, createEngine, stopped, task, win } from './helpers.ts';
import { tempDir } from './tmp.ts';

const MIN = 60_000;
const H = 3600_000;
const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);
const A = 'claude:aaaa';
const B = 'claude:bbbb';
const CX = 'codex:main';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
    await sleep(10);
  }
}
/** a few rules passes (tickMs 10) */
const passes = () => sleep(80);

const exhausted = () => ({ windows: [win('seven_day', 100, { exhausted: true, resetsAt: T0 + 5 * H })], source: 'cli_usage' as const, dataAt: T0, stale: false, note: null });
const fine = () => ({ windows: [win('seven_day', 20)], source: 'cli_usage' as const, dataAt: T0, stale: false, note: null });

interface Fake extends Provider {
  list: AccountState[];
  received: HandoffRequest[];
  ctx: ProviderContext | null;
  /** while set, receiveHandoff waits for it (a hand-over that is mid-launch) */
  gate: Promise<void> | null;
  sent: Set<string>;
  activity: { open: boolean; lastTurnAt: number | null } | null;
}
function fake(id: ProviderId, list: AccountState[]): Fake {
  const p = {
    id, list, received: [] as HandoffRequest[], ctx: null as ProviderContext | null, gate: null as Promise<void> | null,
    sent: new Set<string>(), activity: null as { open: boolean; lastTurnAt: number | null } | null,
    async start() {}, async stop() {},
    accounts() { return p.list; },
    async refresh() {},
    transcriptPath() { return null; },
    async receiveHandoff(_to: string, req: HandoffRequest): Promise<HandoffResult> {
      p.received.push(req);
      if (p.gate) await p.gate;
      if (id === 'codex') return { state: 'awaiting_user', detail: 'handoff.codex_prefilled', prompt: req.continuePrompt };
      if (req.task.accountId.startsWith('codex:')) return { state: 'awaiting_user', detail: 'handoff.claude_prefilled', prompt: req.continuePrompt };
      return { state: 'awaiting_user', detail: 'transfer.awaiting_takeover', prompt: req.continuePrompt || null };
    },
    async connectSeat() {}, async openAccount() {}, async openTask() {},
    async addAccount(): Promise<string> { throw new Error('x'); },
    async removeAccount() { throw new Error('x'); },
  } as unknown as Fake;
  if (id === 'codex') (p as unknown as { draftSentScope(n: string): string | null }).draftSentScope = (n: string) => (p.sent.has(n) ? 'chatgpt-global' : null);
  return p;
}
function withTurns(p: Fake): Fake {
  Object.assign(p, { turnActivity: () => p.activity ?? { open: false, lastTurnAt: null } });
  return p;
}

interface Setup {
  dir: string;
  clock: { now: number };
  claude: Fake;
  codex: Fake;
  logs: Array<{ m: string; d: unknown }>;
  engine: ReturnType<typeof createEngine>;
  tr(taskId: string): ReturnType<ReturnType<typeof createEngine>['getState']>['transfers'][number] | undefined;
  saved(): { transfers: Array<Record<string, any>>; notices: Array<Record<string, any>> };
  changed(): void;
}
function setup(o: { claudeAccounts?: AccountState[]; settings?: object; state?: object; dir?: string } = {}): Setup {
  const dir = o.dir ?? tempDir('shift-r15-');
  if (!o.dir) {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(o.settings ?? { transfer: { onLimit: 'auto', countdownSec: 20, order: [A, B, CX] } }));
    if (o.state) fs.writeFileSync(path.join(dir, 'engine-state.json'), JSON.stringify(o.state));
  }
  const clock = { now: T0 };
  const claude = withTurns(fake('claude', o.claudeAccounts ?? [
    account(A, { usage: exhausted(), tasks: [task('one', A), task('two', A), task('three', A), stopped('lim', A, T0 - MIN, T0 + 5 * H)] }),
    account(B, { usage: exhausted() }),
  ]));
  const codex = fake('codex', [account(CX)]);
  const logs: Array<{ m: string; d: unknown }> = [];
  const engine = createEngine({
    dataDir: dir, env: {}, now: () => clock.now, log: (_l, m, d) => logs.push({ m, d }), launcher: createRecordingLauncher(), tickMs: 10,
    providers: [{ id: 'claude', create: (ctx) => { claude.ctx = ctx; return claude; } }, { id: 'codex', create: (ctx) => { codex.ctx = ctx; return codex; } }],
    retryTiming: { sleep: async () => {} },
  });
  return {
    dir, clock, claude, codex, logs, engine,
    tr: (taskId) => engine.getState().transfers.find((x) => x.taskId === taskId),
    saved: () => JSON.parse(fs.readFileSync(path.join(dir, 'engine-state.json'), 'utf8')),
    changed: () => claude.ctx!.onChange(),
  };
}
const briefName = (req: HandoffRequest) => req.briefPath!.split(/[\\/]/).pop()!;
/** a manual move; the clock moves 1 ms so creation times differ (FIFO ties fall back to the random id) */
const move = (s: Setup, taskId: string, to = CX) => {
  s.clock.now += 1;
  return s.engine.dispatch({ type: 'transfer.request', taskId, toAccountId: to, fromAccountId: A });
};

test('a draft still inside its launch blocks an EARLIER-indexed transfer that comes due; then FIFO', async (t) => {
  const s = setup();
  t.after(() => s.engine.stop());
  await s.engine.start();
  // the limit move of "lim" is created first (index 0) and counts down 20 s
  await until(() => s.tr('lim')?.state === 'countdown');
  // a manual move (index 1) starts at once and hangs inside the launch
  let open!: () => void;
  s.codex.gate = new Promise<void>((r) => { open = r; });
  await move(s, 'one');
  await until(() => s.codex.received.length === 1);
  // the limit move comes due while the manual one is still launching: it must wait
  s.clock.now = T0 + 21_000;
  await passes();
  assert.equal(s.codex.received.length, 1, 'no second link while the first is mid-launch');
  assert.equal(s.tr('lim')?.detail, 'transfer.codex_queued');
  s.codex.gate = null;
  open();
  await until(() => s.tr('one')?.state === 'awaiting_user');
  await passes();
  assert.equal(s.codex.received.length, 1, 'an unsent draft is never overwritten');
  assert.equal(s.tr('one')?.draft?.behind, 1, 'the waiting draft counts the one behind it');
  await s.engine.dispatch({ type: 'transfer.sent', transferId: s.tr('one')!.id });
  await until(() => s.codex.received.length === 2);
  assert.equal(s.codex.received[1].task.id, 'lim');
  assert.equal(s.tr('one')?.state, 'done');
  assert.equal(s.tr('one')?.detail, 'transfer.draft_marked_sent');
});

test('FIFO by creation time, not by the order of the records in the file; one link per release', async (t) => {
  const rec = (id: string, taskId: string, createdAt: number, o: object = {}) => ({
    info: { id, taskId, fromAccountId: A, toAccountId: CX, method: 'codex_brief', state: 'countdown', trigger: 'manual', startsAt: createdAt, updatedAt: createdAt, detail: 'transfer.codex_queued' },
    createdAt, limitAt: null, taskTitle: taskId, briefPath: null, ...o,
  });
  const head = rec('tr_head', 'one', T0 - 10 * MIN, { draftTarget: true, handedAt: T0 - 10 * MIN, briefPath: 'C:\\x\\20261207-115000-one.md' });
  Object.assign(head.info, { state: 'awaiting_user', startsAt: null, detail: 'handoff.codex_prefilled' });
  // the younger one is FIRST in the array
  const s = setup({ state: { version: 1, transfers: [head, rec('tr_young', 'three', T0 - 2 * MIN), rec('tr_old', 'two', T0 - 5 * MIN)], memory: { handled: {}, raised: {} }, notices: [] } });
  t.after(() => s.engine.stop());
  await s.engine.start();
  await passes();
  assert.equal(s.codex.received.length, 0);
  await s.engine.dispatch({ type: 'transfer.sent', transferId: 'tr_head' });
  await until(() => s.codex.received.length === 1);
  await passes();
  assert.equal(s.codex.received.length, 1, 'exactly one link per release');
  assert.equal(s.codex.received[0].task.id, 'two', 'the older queued move goes first');
  await s.engine.dispatch({ type: 'transfer.sent', transferId: 'tr_old' });
  await until(() => s.codex.received.length === 2);
  assert.equal(s.codex.received[1].task.id, 'three');
});

test('the queue is released through the transfer actions after the awaiting notice was evicted (cap 50)', async (t) => {
  const s = setup();
  t.after(() => s.engine.stop());
  await s.engine.start();
  for (const id of ['one', 'two', 'three']) await move(s, id);
  await until(() => s.tr('one')?.state === 'awaiting_user');
  const first = s.tr('one')!.id;
  // 51 failing actions push the awaiting notice out of the capped list
  for (let i = 0; i < 51; i++) await s.engine.dispatch({ type: 'seat.connect', accountId: `nope:${i}` });
  assert.ok(!s.engine.getState().notices.some((n) => n.id === `awaiting:${first}`), 'the awaiting notice is gone');
  await s.engine.dispatch({ type: 'transfer.sent', transferId: first });
  await until(() => s.tr('two')?.state === 'awaiting_user');
  // skip: cancelled, not a success, the next goes
  for (let i = 0; i < 51; i++) await s.engine.dispatch({ type: 'seat.connect', accountId: `nope2:${i}` });
  await s.engine.dispatch({ type: 'transfer.skip', transferId: s.tr('two')!.id });
  assert.equal(s.tr('two')?.state, 'cancelled');
  assert.equal(s.tr('two')?.detail, 'transfer.draft_skipped');
  await until(() => s.tr('three')?.state === 'awaiting_user');
  // dismissing the awaiting id settles it also without the notice
  for (let i = 0; i < 51; i++) await s.engine.dispatch({ type: 'seat.connect', accountId: `nope3:${i}` });
  await s.engine.dispatch({ type: 'notice.dismiss', id: `awaiting:${s.tr('three')!.id}` });
  assert.equal(s.tr('three')?.state, 'done');
  assert.equal(s.codex.received.length, 3);
});

test('skipping a limit draft: cancelled, and no new automatic move of that conversation in the same block', async (t) => {
  const s = setup();
  t.after(() => s.engine.stop());
  await s.engine.start();
  await until(() => s.tr('lim')?.state === 'countdown');
  s.clock.now = T0 + 21_000;
  await until(() => s.tr('lim')?.state === 'awaiting_user');
  await s.engine.dispatch({ type: 'transfer.skip', transferId: s.tr('lim')!.id });
  // the same limit event, then a NEW limit event of the same conversation inside the block
  s.clock.now = T0 + 2 * MIN;
  await passes();
  const lim = s.claude.list[0].tasks.find((x) => x.id === 'lim')!;
  lim.limit = { ...lim.limit!, at: T0 + 90_000 };
  lim.lastActivityAt = T0 + 90_000;
  s.changed();
  await passes();
  const moves = s.engine.getState().transfers.filter((x) => x.taskId === 'lim');
  assert.equal(moves.length, 1, 'no second automatic move');
  assert.equal(moves[0].state, 'cancelled');
  assert.equal(s.codex.received.length, 1);
});

test('send detection: a sent Codex draft settles as transfer.draft_sent, logs only the scope kind, and releases the next', async (t) => {
  const s = setup();
  t.after(() => s.engine.stop());
  await s.engine.start();
  await move(s, 'one');
  await move(s, 'two');
  await until(() => s.tr('one')?.state === 'awaiting_user');
  assert.equal(s.tr('one')?.draft?.auto, true);
  await passes();
  assert.equal(s.codex.received.length, 1);
  s.codex.sent.add(briefName(s.codex.received[0]));
  await until(() => s.tr('one')?.state === 'done');
  assert.equal(s.tr('one')?.detail, 'transfer.draft_sent');
  const line = s.logs.find((x) => x.m === 'codex draft sent detected');
  assert.deepEqual(line?.d, { transfer: s.tr('one')!.id, scope: 'chatgpt-global' });
  assert.ok(s.engine.getState().activity.some((a) => a.text === 'activity.draft_sent' && a.taskId === 'one'));
  await until(() => s.codex.received.length === 2);
  assert.equal(s.codex.received[1].task.id, 'two');
  // a brief that was never sent keeps its draft waiting
  await passes();
  assert.equal(s.tr('two')?.state, 'awaiting_user');
});

for (const c of [
  { name: 'the source copy is no longer stopped', reason: 'not_stopped', apply: (s: Setup) => { const x = s.claude.list[0].tasks.find((y) => y.id === 'lim')!; x.status = 'idle'; x.limit = null; } },
  { name: 'the conversation went on (turn after the move was created)', reason: 'continued', apply: (s: Setup) => { s.claude.activity = { open: false, lastTurnAt: T0 + 40_000 }; } },
  { name: 'the source account is no longer blocked', reason: 'unblocked', apply: (s: Setup) => { s.claude.list[0].usage = fine(); } },
]) {
  test(`stale queued limit move is cancelled quietly when ${c.name}; a queued manual move is kept`, async (t) => {
    const s = setup();
    t.after(() => s.engine.stop());
    await s.engine.start();
    await move(s, 'one'); // the head
    await until(() => s.tr('one')?.state === 'awaiting_user');
    await until(() => s.tr('lim')?.state === 'countdown');
    await move(s, 'two'); // a manual move queued behind
    s.clock.now = T0 + 21_000;
    await until(() => s.tr('lim')?.detail === 'transfer.codex_queued');
    s.clock.now = T0 + 60_000;
    c.apply(s);
    // the manual one is under the same conditions (idle, account not blocked, activity): kept
    s.changed();
    await until(() => s.tr('lim')?.state === 'cancelled');
    assert.equal(s.tr('lim')?.detail, 'transfer.queue_stale');
    assert.deepEqual(s.logs.find((x) => x.m === 'draft queue: stale move cancelled')?.d, { transfer: s.tr('lim')!.id, reason: c.reason });
    assert.ok(s.engine.getState().activity.some((a) => a.text === 'activity.queue_stale'));
    assert.ok(!s.engine.getState().notices.some((n) => n.kind === 'error'), 'no error toast');
    assert.equal(s.tr('two')?.state, 'countdown', 'the manual move stays queued');
    await s.engine.dispatch({ type: 'transfer.sent', transferId: s.tr('one')!.id });
    await until(() => s.codex.received.length === 2);
    assert.equal(s.codex.received[1].task.id, 'two');
    assert.ok(!s.codex.received.some((r) => r.task.id === 'lim'));
  });
}

test('a queued manual move keeps the running check for its turn', async (t) => {
  const s = setup();
  t.after(() => s.engine.stop());
  await s.engine.start();
  await move(s, 'one');
  await until(() => s.tr('one')?.state === 'awaiting_user');
  await move(s, 'two');
  await until(() => s.tr('two')?.detail === 'transfer.codex_queued');
  s.claude.list[0].tasks.find((x) => x.id === 'two')!.status = 'running';
  s.changed();
  await passes();
  assert.equal(s.tr('two')?.state, 'countdown', 'kept while it waits');
  await s.engine.dispatch({ type: 'transfer.sent', transferId: s.tr('one')!.id });
  await until(() => s.tr('two')?.state === 'cancelled');
  assert.equal(s.tr('two')?.detail, 'transfer.task_running');
  assert.equal(s.codex.received.length, 1);
});

// the reminder repeats every 30 min whether or not something waits behind
test('reminder: once after 5 min, then every 30 min while it waits; replaced, never piled up', async (t) => {
  const s = setup({ claudeAccounts: [account(A, { usage: exhausted(), tasks: [task('one', A), task('two', A)] }), account(B, { usage: exhausted() })] });
  t.after(() => s.engine.stop());
  await s.engine.start();
  await move(s, 'one');
  await until(() => s.tr('one')?.state === 'awaiting_user');
  const id = s.tr('one')!.id;
  const handed = s.clock.now;
  const reminders = () => s.engine.getState().notices.filter((n) => n.id.startsWith('remind:'));
  s.clock.now = handed + DRAFT_REMIND_FIRST_MS - 1000;
  await passes();
  assert.equal(reminders().length, 0);
  s.clock.now = handed + DRAFT_REMIND_FIRST_MS;
  await until(() => reminders().length === 1);
  assert.equal(reminders()[0].id, `remind:${id}`);
  assert.equal(reminders()[0].params?.n, 0);
  const first = reminders()[0].at;
  // nothing behind it: it repeats all the same
  s.clock.now = handed + DRAFT_REMIND_FIRST_MS + DRAFT_REMIND_EVERY_MS + MIN;
  await until(() => reminders()[0].at !== first);
  const second = reminders()[0].at;
  // something queued behind: repeats every 30 min, the same id replaced, the count follows
  await move(s, 'two');
  s.clock.now += DRAFT_REMIND_EVERY_MS;
  await until(() => reminders()[0].at !== second);
  assert.equal(reminders().length, 1);
  assert.equal(reminders()[0].params?.n, 1);
  for (let k = 2; k <= 4; k++) {
    s.clock.now += DRAFT_REMIND_EVERY_MS;
    const before = reminders()[0].at;
    await until(() => reminders()[0].at !== before);
  }
  assert.equal(reminders().length, 1, 'one reminder notice, however long it waits');
  await s.engine.dispatch({ type: 'transfer.skip', transferId: id });
  assert.equal(reminders().filter((n) => n.id === `remind:${id}`).length, 0, 'the reminder goes with the draft');
});

test('state of older versions (a queued move without queuedAt, a draft without draftTarget) loads and behaves; only optional fields were added since', async (t) => {
  const oldHead = {
    info: { id: 'tr_h14', taskId: 'one', fromAccountId: A, toAccountId: CX, method: 'codex_brief', state: 'awaiting_user', trigger: 'manual', startsAt: null, updatedAt: T0 - H, detail: 'handoff.codex_prefilled', prompt: 'p' },
    createdAt: T0 - H, limitAt: null, taskTitle: 'one', briefPath: 'C:\\x\\20261207-110000-one.md', handedAt: T0 - H, draftTarget: true,
  };
  const oldQueued = {
    info: { id: 'tr_q14', taskId: 'two', fromAccountId: A, toAccountId: CX, method: 'codex_brief', state: 'countdown', trigger: 'manual', startsAt: T0 - 50 * MIN, updatedAt: T0 - 50 * MIN, detail: 'transfer.codex_queued' },
    createdAt: T0 - 50 * MIN, limitAt: null, taskTitle: 'two', briefPath: null,
  };
  const s = setup({ state: { version: 1, transfers: [oldHead, oldQueued], memory: { handled: {}, raised: {} }, notices: [] } });
  t.after(() => s.engine.stop());
  await s.engine.start();
  await passes();
  assert.equal(s.codex.received.length, 0, 'the queue of the older version holds after the upgrade');
  assert.deepEqual(s.tr('one')?.draft, { behind: 1, auto: true });
  assert.equal(s.engine.getState().notices.filter((n) => n.id === 'remind:tr_h14').length, 1, 'a draft that waited an hour is reminded at once');
  await s.engine.dispatch({ type: 'transfer.sent', transferId: 'tr_h14' });
  await until(() => s.codex.received.length === 1);
  assert.equal(s.codex.received[0].task.id, 'two');
  await s.engine.stop();
  // what is written now: only keys the older record had, plus the two optional ones; `draft` is never stored
  const OLD_KEYS = ['draftTarget', 'info', 'createdAt', 'limitAt', 'taskTitle', 'briefPath', 'askCompany', 'openedAt', 'handedAt', 'auto', 'retry'];
  const OLD_INFO = ['id', 'taskId', 'fromAccountId', 'toAccountId', 'method', 'state', 'trigger', 'startsAt', 'updatedAt', 'detail', 'prompt', 'retry'];
  for (const tr of s.saved().transfers) {
    for (const k of Object.keys(tr)) assert.ok([...OLD_KEYS, 'queuedAt', 'remindedAt'].includes(k), `record key ${k}`);
    for (const k of Object.keys(tr.info)) assert.ok(OLD_INFO.includes(k), `info key ${k}`);
  }

  // an awaiting Codex hand-over without draftTarget still blocks a new draft, and still settles after 30 min
  const olderDraft = {
    info: { id: 'tr_13', taskId: 'one', fromAccountId: A, toAccountId: CX, method: 'codex_brief', state: 'awaiting_user', trigger: 'manual', startsAt: null, updatedAt: T0, detail: 'handoff.codex_prefilled', prompt: 'p' },
    createdAt: T0, limitAt: null, taskTitle: 'one', briefPath: 'C:\\x\\20261207-120000-one.md', handedAt: T0,
  };
  const s2 = setup({ state: { version: 1, transfers: [olderDraft], memory: { handled: {}, raised: {} }, notices: [] } });
  t.after(() => s2.engine.stop());
  await s2.engine.start();
  await move(s2, 'two');
  await passes();
  assert.equal(s2.codex.received.length, 0, 'the draft of the older version is not overwritten');
  s2.clock.now = T0 + 31 * MIN;
  await until(() => s2.codex.received.length === 1);
  assert.equal(s2.tr('one')?.detail, 'transfer.opened_app');
});

// ---- a queued limit move is not pinned to its old target --------------------------------------------

/** head = a manual Codex draft; "lim" (limit move) queued behind it while every Claude account is blocked */
async function queuedLimit(t: { after(fn: () => unknown): void }): Promise<Setup> {
  const s = setup();
  t.after(() => s.engine.stop());
  await s.engine.start();
  await move(s, 'one');
  await until(() => s.tr('one')?.state === 'awaiting_user');
  s.clock.now = T0 + 21_000;
  await until(() => s.tr('lim')?.detail === 'transfer.codex_queued');
  assert.equal(s.tr('lim')?.toAccountId, CX);
  return s;
}
const freeB = (s: Setup) => { s.claude.list[1].usage = fine(); };
const rerouted = (s: Setup) => s.logs.filter((x) => x.m === 'draft queue: queued move re-routed').map((x) => x.d);

for (const c of [
  { name: 'Codex is exhausted', apply: async (s: Setup) => { s.codex.list[0].usage = exhausted(); s.codex.ctx!.onChange(); } },
  { name: 'Codex is hidden', apply: (s: Setup) => s.engine.dispatch({ type: 'settings.patch', patch: { accounts: { [CX]: { hidden: true } } } }) },
  { name: 'Codex is disabled', apply: (s: Setup) => s.engine.dispatch({ type: 'settings.patch', patch: { accounts: { [CX]: { enabled: false } } } }) },
]) {
  test(`a queued limit move goes to a free Claude account when ${c.name}`, async (t) => {
    const s = await queuedLimit(t);
    freeB(s);
    await c.apply(s);
    s.changed();
    await until(() => s.claude.received.length === 1);
    assert.equal(s.claude.received[0].task.id, 'lim');
    assert.equal(s.tr('lim')?.toAccountId, B);
    assert.deepEqual(rerouted(s), [{ transfer: s.tr('lim')!.id, from: CX, to: B }]);
    await passes();
    assert.equal(s.claude.received.length, 1, 'fired once');
    assert.equal(s.codex.received.length, 1, 'nothing more into Codex');
  });
}

test('a Claude account that is available again takes the queued limit move although Codex is usable; the queue behind the head still advances', async (t) => {
  const s = await queuedLimit(t);
  await move(s, 'two'); // a manual move queued behind the same head
  await until(() => s.tr('two')?.detail === 'transfer.codex_queued');
  freeB(s);
  s.changed();
  await until(() => s.claude.received.length === 1);
  assert.equal(s.claude.received[0].task.id, 'lim');
  await passes();
  assert.equal(s.claude.received.length, 1, 'the re-routed move fires once');
  assert.equal(s.tr('two')?.toAccountId, CX, 'a queued manual move keeps its target');
  assert.equal(s.tr('two')?.state, 'countdown');
  assert.equal(s.tr('one')?.draft?.behind, 1);
  await s.engine.dispatch({ type: 'transfer.sent', transferId: s.tr('one')!.id });
  await until(() => s.codex.received.length === 2);
  assert.equal(s.codex.received[1].task.id, 'two');
});

test('the stale check wins over re-routing', async (t) => {
  const s = await queuedLimit(t);
  freeB(s);
  const x = s.claude.list[0].tasks.find((y) => y.id === 'lim')!;
  x.status = 'idle';
  x.limit = null;
  s.changed();
  await until(() => s.tr('lim')?.state === 'cancelled');
  assert.equal(s.tr('lim')?.detail, 'transfer.queue_stale');
  await passes();
  assert.equal(s.claude.received.length, 0);
  assert.deepEqual(rerouted(s), []);
});
