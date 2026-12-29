// The moves and the automatic continue (src/engine/continueFlow.ts): how a move ends for which AI-Shift rang, the tries
// while the user is away, and the button for the marked conversations. The provider and its automatic continue are
// stand-ins (continueSide.ts); the real ones are tested in ../claude/.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountState, ContinuePause, ContinueRefusal, UiAction } from '../../../src/shared/contract.ts';
import { CONTINUE_LIMITS as LIMITS } from '../../../src/shared/autoContinue.ts';
import { OPENED_DONE_MS, RETRY_IDLE_SEC, type Presence } from '../../../src/engine/index.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { AWAITING_DONE_MS, CLAUDE_DRAFT_GATE_MS } from '../../../src/engine/rules.ts';
import { DEFAULT_CONTINUE_PROMPT } from '../../../src/engine/settings.ts';
import { validAction } from '../../../src/main/actions.ts';
import { scrub } from '../../../src/main/scrub.ts';
import { account, createEngine, stopped, task, win } from './helpers.ts';
import { fakeClaude, sleep, until } from './continueSide.ts';
import { tempDir } from './tmp.ts';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 5, 20, 0, 0);
const A = 'claude:aaaa';
const B = 'claude:bbbb';

const exhausted = { usage: { windows: [win('seven_day', 100, { exhausted: true, resetsAt: T0 + 5000 * MIN })], source: 'cli_usage' as const, dataAt: T0, stale: false, note: null } };

/** A move of conversation x<n> to account B at T0. Its first ring was not answered, so it waits for the user, and for a try. */
const waiting = (n: number, o: { info?: object; retry?: object | null; limitAt?: number | null } = {}) => ({
  info: { id: `tr_${n}`, taskId: `x${n}`, fromAccountId: A, toAccountId: B, method: 'claude_desktop', state: 'awaiting_user', trigger: 'limit', startsAt: null, updatedAt: T0, detail: 'transfer.awaiting_takeover', prompt: 'p', notStarted: 'silent', ...o.info },
  createdAt: T0,
  limitAt: o.limitAt === undefined ? T0 - MIN : o.limitAt,
  taskTitle: `T x${n}`,
  briefPath: null,
  handedAt: T0,
  ...(o.retry === null ? {} : { retry: { until: T0 + LIMITS.retryWindowMs, nextAt: T0 + 8 * MIN, attempts: 0, inFlight: null, ...o.retry } }),
});

/** A hand-over from Codex: since `at`, a draft waits in account B until the user sends it. */
const draft = (at: number) => ({ ...waiting(9, { retry: null, limitAt: null, info: { fromAccountId: 'codex:main', trigger: 'manual', detail: 'handoff.claude_prefilled', notStarted: undefined } }), handedAt: at, draftTarget: true });

interface Options {
  /** moves that are there already; without them x0 stands at a limit in account A */
  moves?: ReturnType<typeof waiting>[];
  /** the data folder of an earlier run */
  dir?: string;
  settings?: object;
  /** null = nothing says whether the user is there */
  presence?: null;
  at?: number;
  accounts?: AccountState[];
  offered?: false;
  /** it is paused when the engine starts */
  paused?: ContinuePause;
  sleep?: () => Promise<void>;
}

async function setup(t: TestContext, o: Options = {}) {
  const dir = o.dir ?? tempDir('shift-flow-');
  if (!o.dir) fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(o.settings ?? {}));
  const notices = (o.moves ?? []).map(({ info }) => ({ id: `awaiting:${info.id}`, kind: 'transfer', text: 'notice.transfer_awaiting', taskId: info.taskId, at: T0, params: { accountId: A, to: 'B', transferId: info.id } }));
  if (o.moves) fs.writeFileSync(path.join(dir, 'engine-state.json'), JSON.stringify({ version: 1, transfers: o.moves, memory: { handled: {}, raised: {} }, notices }));
  const ids = o.moves?.map((m) => m.info.taskId) ?? [];
  const clock = { now: o.at ?? T0 };
  const pres: Presence = { idleSec: 900, locked: false, fullscreen: false };
  const P = fakeClaude(o.accounts ?? [
    account(A, { label: 'Main', tasks: ids.length ? ids.map((id) => task(id, A, { status: 'moved' })) : [stopped('x0', A, T0 - MIN), task('idle', A)] }),
    account(B, { label: 'Spare', tasks: ids.map((id) => task(id, B, { lastActivityAt: T0 })) }),
  ]);
  const side = P.autoContinue!;
  side.shown.paused = o.paused ?? null;
  if (o.offered === false) P.autoContinue = null;
  const logs: Array<{ m: string; d: unknown }> = [];
  const engine = createEngine({
    dataDir: dir, env: {}, now: () => clock.now, log: (_l, m, d) => logs.push({ m, d }), launcher: createRecordingLauncher(), tickMs: 10,
    providers: [{ id: 'claude', create: (ctx) => { P.ctx = ctx; return P; } }],
    ...(o.presence === null ? {} : { presence: () => pres }),
    retryTiming: { sleep: o.sleep ?? (async () => {}) },
  });
  t.after(() => engine.stop());
  await engine.start();
  const s = {
    dir, clock, pres, P, side, engine, logs,
    tr: (id = 'x0') => engine.getState().transfers.find((x) => x.taskId === id)!,
    /** the texts of the activity list, the oldest first, without the one of the start */
    lines: () => engine.getState().activity.map((a) => a.text.replace('activity.', '')).filter((x) => x !== 'start').reverse(),
    toasts: () => engine.getState().notices.map((n) => n.text.replace('notice.', '')),
    card: (id = 'x0') => engine.getState().notices.some((n) => n.id === `awaiting:${s.tr(id).id}`),
    errors: () => engine.getState().notices.filter((n) => n.text === 'notice.action_failed').map((n) => n.params?.error),
    does: (a: UiAction) => engine.dispatch(a),
    /** the user says yes to the move of x0, and the provider has it */
    async moves() {
      await until('the question', () => s.tr()?.state === 'pending');
      await engine.dispatch({ type: 'transfer.confirm', transferId: s.tr().id });
      await until('the move', () => ['running', 'awaiting_user'].includes(s.tr().state));
    },
    rings: () => side.events.filter((e) => e.startsWith('ring')).length,
  };
  return s;
}
type Running = Awaited<ReturnType<typeof setup>>;

/** some passes of the rules */
const passes = (): Promise<void> => sleep(70);

test('a move because of a limit rings, and when a turn was seen it is done: one toast, one line, no card', async (t) => {
  const s = await setup(t);
  await s.moves();
  const { req, to } = s.P.handoffs[0];
  assert.deepEqual([to, req.method, req.wake], [B, 'claude_desktop', true]);
  assert.deepEqual([s.tr().state, s.tr().detail, s.tr().notStarted], ['running', 'transfer.auto_continue', undefined]);
  s.clock.now += OPENED_DONE_MS + 1000;
  await passes();
  assert.equal(s.tr().state, 'running', 'not a terminal window, which is done once it is open');
  assert.equal(s.card(), false);

  s.side.ends('x0', 'woke');
  await until('its end', () => s.tr().state === 'done');
  assert.equal(s.tr().detail, 'transfer.auto_continued');
  assert.deepEqual(s.toasts().filter((x) => x !== 'limit'), ['auto_continued']);
  assert.deepEqual(s.lines().slice(-2), ['transfer_auto_continue', 'transfer_auto_continued']);
  await passes();
  assert.equal(s.lines().filter((l) => l === 'transfer_auto_continued').length, 1);
  assert.deepEqual(s.side.events, ['ring x0']);
});

test('it was not started: the card of every other move, with the reason, and a try later only when that can change', async (t) => {
  for (const [why, again] of [['silent', true], ['no_turn', true], ['mode', false], ['total_ceiling', false], ['off', false]] as const) {
    const s = await setup(t);
    await s.moves();
    s.clock.now += LIMITS.validMs;
    s.side.ends('x0', why);
    await until(why, () => s.tr().state === 'awaiting_user');
    assert.deepEqual([s.tr().detail, s.tr().notStarted, s.tr().prompt], ['transfer.awaiting_takeover', why, DEFAULT_CONTINUE_PROMPT]);
    assert.deepEqual(s.tr().retry, again ? { until: T0 + LIMITS.retryWindowMs, nextAt: s.clock.now + 5 * MIN, attempts: 0 } : undefined);
    assert.equal(s.card(), true);
    assert.equal(s.engine.getState().activity[0].text, 'activity.auto_continue_failed');
    assert.equal(s.engine.getState().activity[0].params?.detail, `continue.why.${why}`);
    // the user closes the card: then it is done, as ever
    await s.does({ type: 'notice.dismiss', id: `awaiting:${s.tr().id}` });
    assert.deepEqual([s.tr().state, s.tr().detail, s.tr().retry], ['done', 'transfer.opened_app', undefined]);
  }
});

test('the folder is gone: the move waits for the user, no click and no later try starts it, and it is done like every other', async (t) => {
  for (const folder of ['D:\\Projects\\demo-shop', null]) {
    const s = await setup(t);
    s.P.receiveHandoff = async (to, req) => {
      s.P.handoffs.push({ to, req });
      return { state: 'awaiting_user', detail: 'transfer.folder_gone', prompt: req.continuePrompt, originFolder: folder };
    };
    await s.moves();
    assert.equal(s.P.handoffs[0].req.wake, true, 'the provider decides');
    assert.deepEqual([s.tr().state, s.tr().detail, s.tr().originFolder, s.tr().prompt], ['awaiting_user', 'transfer.folder_gone', folder, DEFAULT_CONTINUE_PROMPT]);
    assert.deepEqual([s.tr().notStarted, s.tr().retry, s.tr().canStart, s.card()], [undefined, undefined, undefined, true]);
    const line = s.engine.getState().activity[0];
    assert.deepEqual([line.text, line.params?.folder], folder ? ['activity.transfer_folder_gone', folder] : ['activity.transfer_folder_gone_unknown', undefined]);
    await s.does({ type: 'tasks.continue', accountId: B, taskIds: ['x0'] });
    assert.deepEqual([s.errors(), s.side.events], [['continue.nothing'], []]);
    // the user chose a folder, so the app went on with a copy of its own: nothing here says so
    s.clock.now += AWAITING_DONE_MS;
    await until('its end', () => s.tr().state === 'done');
    assert.deepEqual([s.tr().detail, s.card(), s.side.events], ['transfer.opened_app', false, []]);
  }
});

test('refused before it rang: the move waits at once, and says why', async (t) => {
  for (const [why, again] of [['mode', false], ['too_old', false], ['working', true], ['gap', true]] as const) {
    const s = await setup(t);
    s.side.refuse = why;
    await s.moves();
    assert.deepEqual([s.tr().state, s.tr().notStarted, !!s.tr().retry, s.card()], ['awaiting_user', why, again, true]);
    assert.deepEqual(s.lines().slice(-2), ['transfer_awaiting', 'auto_continue_failed']);
    assert.deepEqual(s.side.events, []);
  }
});

test('AI-Shift was closed in between: the request is gone with it, and the move waits', async (t) => {
  const first = await setup(t);
  await first.moves();
  await first.engine.stop();
  const s = await setup(t, { dir: first.dir, accounts: first.P.list });
  await until('its end', () => s.tr().state === 'awaiting_user');
  assert.deepEqual([s.tr().notStarted, s.tr().retry?.attempts, s.card()], ['lost', 0, true]);

  // the same in the middle of a later try: it counts, and the next one follows
  const later = await setup(t, { moves: [waiting(0, { retry: { attempts: 1, inFlight: { startedAt: T0 } } })], at: T0 + 30 * MIN });
  await until('its end', () => later.tr().retry?.attempts === 2);
  assert.deepEqual([later.tr().state, later.tr().notStarted, later.tr().retry?.nextAt], ['awaiting_user', 'lost', later.clock.now + 20 * MIN]);
});

test('everything else is as without it: switched off, not offered, a move by hand, the terminal', async (t) => {
  const off = await setup(t);
  off.side.shown.on = false;
  await off.moves();
  const none = await setup(t, { offered: false });
  await none.moves();
  for (const s of [off, none]) {
    assert.deepEqual([s.P.handoffs[0].req.wake, s.tr().state, s.tr().notStarted, s.tr().canStart], [undefined, 'awaiting_user', undefined, undefined]);
    assert.ok(!s.lines().some((l) => l.includes('continue')));
    s.clock.now += AWAITING_DONE_MS;
    await until('its end', () => s.tr().state === 'done');
    assert.equal(s.tr().detail, 'transfer.opened_app');
  }
  assert.equal(none.engine.getState().autoContinue, undefined);
  assert.equal(off.engine.getState().autoContinue?.on, false);

  const byHand = await setup(t);
  await byHand.does({ type: 'transfer.request', taskId: 'idle', toAccountId: B, fromAccountId: A });
  await until('the move', () => byHand.P.handoffs.length === 1);
  assert.deepEqual([byHand.P.handoffs[0].req.task.id, byHand.P.handoffs[0].req.wake], ['idle', undefined]);

  const terminal = await setup(t, { settings: { transfer: { claudeMethod: 'claude_cli' } } });
  await terminal.moves();
  assert.deepEqual([terminal.P.handoffs[0].req.method, terminal.P.handoffs[0].req.wake], ['claude_cli', undefined]);
});

test('while the user is away: six tries, each a longer time after the one before, and then no more', async (t) => {
  const s = await setup(t, { moves: [waiting(0)] });
  const begun: number[] = [];
  for (let n = 1; n <= 6; n++) {
    s.clock.now = s.tr().retry!.nextAt - 1000;
    await passes();
    assert.equal(s.rings(), n - 1, 'not before its time');
    s.clock.now += 1000;
    await until('a try', () => s.rings() === n);
    begun.push((s.clock.now - T0) / MIN);
    await passes();
    assert.equal(s.tr().canStart, undefined, 'no button for one that is being started');
    // three minutes later nobody has asked
    s.clock.now += LIMITS.validMs;
    s.side.ends('x0', 'silent');
    await until('its end', () => (n < 6 ? s.tr().retry?.attempts === n : !s.tr().retry));
    assert.equal(s.tr().canStart, true);
  }
  assert.deepEqual(begun, [8, 21, 44, 87, 150, 213]);
  assert.deepEqual([s.tr().state, s.tr().notStarted, s.card()], ['awaiting_user', 'silent', true], 'the card stays');
  assert.deepEqual(s.engine.getState().activity.filter((a) => a.text.includes('auto_continue')).map((a) => [a.text, a.params?.n]), [['activity.auto_continue_gave_up', 6]], 'one line for all of them');
  s.clock.now += 3 * 24 * 60 * MIN;
  await passes();
  assert.deepEqual([s.rings(), s.tr().state], [6, 'awaiting_user']);
});

test('after the last possible time there is no try, however many were made', async (t) => {
  const s = await setup(t, { moves: [waiting(0, { retry: { attempts: 1 } })], at: T0 + LIMITS.retryWindowMs });
  await until('no more tries', () => !s.tr().retry);
  await passes();
  assert.deepEqual([s.rings(), s.lines().at(-1), s.card()], [0, 'auto_continue_gave_up', true]);
});

test('a try: it rings; a conversation that is open answers by itself, for any other one the app has to open it', async (t) => {
  const open = await setup(t, { moves: [waiting(0)], at: T0 + 8 * MIN });
  open.side.onSleep = () => open.side.ends('x0', 'woke');
  await until('its end', () => open.tr().state === 'done');
  assert.deepEqual(open.side.events, ['ring x0'], 'no link');
  assert.deepEqual([open.tr().detail, open.tr().retry, open.tr().notStarted, open.card()], ['transfer.auto_continued', undefined, undefined, false]);
  assert.deepEqual([open.toasts(), open.lines()], [['auto_continued'], ['transfer_auto_continued']]);

  const closed = await setup(t, { moves: [waiting(0)], at: T0 + 8 * MIN });
  await until('the link', () => closed.side.events.length === 3);
  assert.deepEqual(closed.side.events, ['ring x0', 'away', 'open x0']);
  await passes();
  assert.deepEqual([closed.tr().state, closed.card()], ['awaiting_user', true], 'the card stays until it goes on');
  closed.side.ends('x0', 'woke');
  await until('its end', () => closed.tr().state === 'done');
  assert.equal(closed.card(), false);

  const noApp = await setup(t, { moves: [waiting(0)], at: T0 + 8 * MIN });
  noApp.side.app = false;
  await until('its end', () => noApp.tr().retry?.attempts === 1);
  assert.deepEqual(noApp.side.events, ['ring x0', 'away', 'drop x0'], 'the request is taken back');
});

test('no try while something speaks against it, and one line in the log for each reason', async (t) => {
  const copyIn = (id: string, on: boolean) => (s: Running) => {
    s.P.list = s.P.list.map((a) => (a.id === id ? { ...a, tasks: [task('x0', id, { status: on ? 'running' : 'idle', lastActivityAt: T0 })] } : a));
    s.P.ctx!.onChange();
  };
  const patch = (p: object) => (s: Running) => s.does({ type: 'settings.patch', patch: p });
  const cases: Array<[why: string, on: (s: Running) => unknown, off: (s: Running) => unknown]> = [
    ['the user is here', (s) => { s.pres.idleSec = RETRY_IDLE_SEC - 1; }, (s) => { s.pres.idleSec = RETRY_IDLE_SEC; }],
    ['the user is here', (s) => { Object.assign(s.pres, { idleSec: 7200, fullscreen: true }); }, (s) => { s.pres.fullscreen = false; }],
    ['not now', (s) => { s.side.shown.paused = 'user'; }, (s) => { s.side.shown.paused = null; }],
    ['not now', (s) => { s.side.shown.problem = 'repair'; }, (s) => { s.side.shown.problem = null; }],
    ['a copy works', copyIn(A, true), copyIn(A, false)],
    ['a copy works', (s) => { s.P.turns.open = true; }, (s) => { s.P.turns.open = false; }],
    ['a copy works', (s) => { s.P.writes = true; }, (s) => { s.P.writes = false; }],
    ['moves are switched off', patch({ transfer: { enabled: false } }), patch({ transfer: { enabled: true } })],
    ['the account', patch({ accounts: { [B]: { enabled: false } } }), patch({ accounts: { [B]: { enabled: true } } })],
    ['the account', patch({ accounts: { [B]: { target: false } } }), patch({ accounts: { [B]: { target: true } } })],
    ['the account is at a limit', (s) => { s.P.list = s.P.list.map((a) => (a.id === B ? { ...a, ...exhausted } : a)); s.P.ctx!.onChange(); }, (s) => { s.P.list = s.P.list.map((a) => (a.id === B ? { ...a, usage: { ...a.usage, windows: [win('seven_day', 20)] } } : a)); s.P.ctx!.onChange(); }],
  ];
  for (const [why, on, off] of cases) {
    const s = await setup(t, { moves: [waiting(0)] });
    const reasons = () => s.logs.filter((l) => l.m === 'automatic continue: next try').map((l) => (JSON.parse(scrub(l.d)) as { reason: string | null }).reason); // as the log file has it
    await on(s);
    await passes();
    assert.deepEqual(reasons(), [], 'nothing is due yet');
    s.clock.now = T0 + 8 * MIN;
    await until(why, () => reasons().length === 1);
    await passes();
    assert.deepEqual([reasons(), s.side.events, s.tr().retry?.attempts], [[why], [], 0], why);
    await off(s);
    await until('the try', () => s.rings() === 1);
    assert.deepEqual(reasons(), [why, null]);
  }
  const blind = await setup(t, { moves: [waiting(0)], at: T0 + 8 * MIN, presence: null });
  await passes();
  assert.equal(blind.rings(), 0, 'nothing says whether the user is there: then the user is there');
});

test('no try into an account where a draft waits to be sent: its link would replace the draft; an old draft does not count', async (t) => {
  const s = await setup(t, { moves: [waiting(0), draft(T0)], at: T0 + 8 * MIN });
  await passes();
  assert.equal(s.rings(), 0);
  assert.deepEqual(s.logs.find((l) => l.m === 'automatic continue: next try')?.d, { transfer: 'tr_0', task: 'x0', reason: 'a draft waits there' });
  await s.does({ type: 'transfer.sent', transferId: 'tr_9' });
  await until('the try', () => s.rings() === 1);

  const old = await setup(t, { moves: [waiting(0), draft(T0 + 7 * MIN - CLAUDE_DRAFT_GATE_MS)], at: T0 + 8 * MIN });
  await until('the try', () => old.rings() === 1);
});

test('the user comes back in the middle of a try: the request is taken back, nothing opens, and it was no try', async (t) => {
  for (const [when, events] of [['ring x0', ['ring x0', 'drop x0']], ['away', ['ring x0', 'away', 'drop x0']]] as const) {
    const s = await setup(t, { moves: [waiting(0)], at: T0 + 8 * MIN });
    s.side.onSleep = () => { if (s.side.events.at(-1) === when) s.pres.idleSec = 1; };
    await until('its end', () => s.side.events.includes('drop x0'));
    await passes();
    assert.deepEqual(s.side.events, events);
    assert.deepEqual([s.tr().state, s.tr().retry?.attempts, s.tr().retry?.nextAt], ['awaiting_user', 0, T0 + 8 * MIN]);
    s.side.onSleep = () => {};
    s.pres.idleSec = 900;
    await until('the next one', () => s.side.events.includes('open x0'));
  }
});

test('the card was closed, or the feature switched off, during a try: nothing starts later', async (t) => {
  const closed = await setup(t, { moves: [waiting(0)], at: T0 + 8 * MIN });
  await until('the try', () => closed.side.events.includes('open x0'));
  await closed.does({ type: 'notice.dismiss', id: 'awaiting:tr_0' });
  await until('taken back', () => closed.side.events.includes('drop x0'));
  assert.deepEqual([closed.tr().state, closed.tr().detail, closed.tr().retry, closed.lines()], ['done', 'transfer.opened_app', undefined, ['transfer_done']]);

  const late = await setup(t, { moves: [waiting(0)], at: T0 + 8 * MIN });
  await until('the try', () => late.side.events.includes('open x0'));
  late.side.ends('x0', 'started');
  await late.does({ type: 'notice.dismiss', id: 'awaiting:tr_0' });
  await until('taken back', () => late.side.events.includes('drop x0'));
  await passes();
  assert.deepEqual(late.lines(), ['transfer_done', 'transfer_auto_continue'], 'Claude already had it: the list has every start');

  const off = await setup(t, { moves: [waiting(0)], at: T0 + 8 * MIN });
  await until('the try', () => off.side.events.includes('open x0'));
  off.side.shown.on = false;
  off.side.ends('x0', 'off');
  await until('its end', () => !off.tr().retry);
  assert.deepEqual([off.tr().state, off.tr().notStarted, off.tr().canStart, off.card()], ['awaiting_user', 'off', undefined, true]);

  const before = await setup(t, { moves: [waiting(0)] });
  before.side.shown.on = false;
  await until('no more tries', () => !before.tr().retry);
  assert.deepEqual([before.side.events, before.lines()], [[], []], 'none was made, so there is nothing to say');
});

test('two that wait never overlap: the next one begins when the one before has its end', async (t) => {
  const s = await setup(t, { moves: [waiting(0), waiting(1, { retry: { nextAt: T0 + 9 * MIN } })], at: T0 + 10 * MIN });
  await until('the first', () => s.side.events.includes('open x0'));
  await passes();
  assert.equal(s.rings(), 1);
  s.side.ends('x0', 'silent');
  await until('the second', () => s.side.events.includes('open x1'));
  assert.deepEqual(s.side.events, ['ring x0', 'away', 'open x0', 'ring x1', 'away', 'open x1']);
});

test('the user went on with it: the card goes and there is no try; before that no half hour ends it', async (t) => {
  for (const retry of [undefined, null]) {
    const s = await setup(t, { moves: [waiting(0, { retry })], presence: null, at: T0 + 2 * AWAITING_DONE_MS });
    await passes();
    assert.deepEqual([s.tr().state, s.card()], ['awaiting_user', true]);
    s.P.turns = { open: false, lastTurnAt: T0 + 3000 };
    await passes();
    assert.equal(s.tr().state, 'awaiting_user', 'a stamp of the move itself');
    s.P.turns = { open: false, lastTurnAt: T0 + 20 * MIN };
    await until('its end', () => s.tr().state === 'done');
    assert.deepEqual([s.tr().detail, s.tr().notStarted, s.tr().retry, s.card(), s.rings()], ['transfer.taken_over', undefined, undefined, false, 0]);
  }
});

test('it was not started, and the app only opened it: the list shows it as running, and the card with the reason stays', async (t) => {
  const accounts = [account(A), account(B, { tasks: [task('x0', B, { status: 'running', lastActivityAt: T0 })] })];
  const s = await setup(t, { moves: [waiting(0)], accounts });
  await passes();
  assert.deepEqual([s.tr().state, s.tr().notStarted, s.card()], ['awaiting_user', 'silent', true]);
  s.P.turns = { open: true, lastTurnAt: T0 + 10_000 };
  await until('its end', () => s.tr().state === 'done');
  assert.deepEqual([s.tr().detail, s.card()], ['transfer.taken_over', false]);

  // the same for a move that nobody was to start: a turn that is newer than the move ends it, not the list
  const other = await setup(t, { moves: [waiting(0, { retry: null, info: { notStarted: undefined } })], accounts });
  await passes();
  assert.deepEqual([other.tr().state, other.card()], ['awaiting_user', true]);
  other.P.turns = { open: true, lastTurnAt: T0 + 3000 };
  await passes();
  assert.equal(other.tr().state, 'awaiting_user', 'a stamp of the move itself');
  other.P.turns = { open: true, lastTurnAt: T0 + 10_000 };
  await until('its end', () => other.tr().state === 'done');
  assert.deepEqual([other.tr().detail, other.card()], ['transfer.taken_over', false]);
});

test('it paused itself: one toast and one line, and none for a pause by the user or one from before the start', async (t) => {
  const s = await setup(t);
  const said = () => [s.toasts().filter((x) => x === 'continue_paused').length, s.lines().filter((x) => x === 'continue_paused').length];
  await passes();
  s.side.shown.paused = 'user';
  await passes();
  assert.deepEqual(said(), [0, 0]);
  s.side.shown.paused = null;
  await passes();
  s.side.shown.paused = 'silent';
  await until('the line', () => said()[1] === 1);
  await passes();
  assert.deepEqual(said(), [1, 1]);
  assert.equal(s.engine.getState().activity[0].params?.detail, 'continue.paused.silent');

  const old = await setup(t, { paused: 'no_turn' });
  await passes();
  assert.deepEqual([old.toasts().includes('continue_paused'), old.lines().includes('continue_paused')], [false, false]);
});

test('the marked ones: every one that waits here after a limit, one after the other, and each waits for its answer', async (t) => {
  let now = 0;
  const s = await setup(t, {
    moves: [
      waiting(0), waiting(1, { retry: null, info: { notStarted: 'mode' } }), waiting(2, { retry: null, info: { notStarted: undefined } }),
      waiting(3, { limitAt: null }), waiting(4, { info: { state: 'done' } }), waiting(5, { info: { method: 'claude_cli' } }), waiting(6, { info: { toAccountId: A, fromAccountId: B } }),
    ],
    presence: null,
    sleep: async () => { now += 1; await sleep(1); },
  });
  const offered = () => ['x0', 'x1', 'x2', 'x3', 'x4', 'x5', 'x6'].map((id) => s.tr(id)?.canStart ?? false);
  assert.deepEqual(offered(), [true, false, true, false, false, false, true]);
  await s.does({ type: 'tasks.continue', accountId: B, taskIds: ['x1'] });
  assert.deepEqual([s.errors(), s.tr('x1').state], [['continue.nothing'], 'awaiting_user'], 'it works without asking, and the option for those is off');
  await s.does({ type: 'continue.bypass', allow: true });
  await until('the option', () => offered()[1]);
  assert.deepEqual(offered(), [true, true, true, false, false, false, true]);
  await s.does({ type: 'tasks.continue', accountId: B, taskIds: ['x2', 'x0', 'x0', 'x3', 'x4', 'x5', 'x6', 'gone', 'x1'] });
  assert.equal(s.errors().length, 1, 'none for these');
  assert.deepEqual(['x0', 'x1', 'x2'].map((id) => [s.tr(id).state, s.tr(id).detail, s.tr(id).notStarted, s.tr(id).retry, s.card(id)]), Array(3).fill(['running', 'transfer.auto_continue', undefined, undefined, false]));
  assert.equal(s.engine.getState().activity.find((a) => a.text === 'activity.continue_marked')?.params?.n, 3);

  await until('the first', () => s.side.events.includes('open x2'));
  const before = now;
  await until('the next', () => s.side.events.includes('ring x0'));
  assert.ok(now - before >= 30, `it waits while the first has no answer (${now - before} steps)`);
  s.side.ends('x0', 'woke');
  await until('the last', () => s.side.events.includes('ring x1'));
  assert.ok(!s.side.events.includes('open x0'), 'answered by itself');
  s.side.ends('x2', 'woke');
  s.side.ends('x1', 'mode');
  await until('all ends', () => ['x0', 'x1', 'x2'].every((id) => s.tr(id).state !== 'running'));
  assert.deepEqual(['x0', 'x1', 'x2'].map((id) => [s.tr(id).state, s.tr(id).notStarted]), [['done', undefined], ['awaiting_user', 'mode'], ['done', undefined]]);
  assert.deepEqual([s.tr('x3').state, s.tr('x6').state, s.side.events.filter((e) => /x[3-6]/.test(e))], ['awaiting_user', 'awaiting_user', []]);
});

test('the marked ones: a click starts them also in an account that gets no moves, because they stay where they are', async (t) => {
  const s = await setup(t, { moves: [waiting(0)], settings: { accounts: { [B]: { target: false } } }, at: T0 + 8 * MIN });
  await passes();
  assert.deepEqual([s.tr().canStart, s.rings()], [true, 0], 'by itself it does not go on there');
  await s.does({ type: 'tasks.continue', accountId: B, taskIds: ['x0'] });
  await until('the link', () => s.side.events.includes('open x0'));
  assert.deepEqual([s.errors(), s.rings(), s.tr().detail], [[], 1, 'transfer.auto_continue']);
});

test('the marked ones: what cannot be started is refused, and nothing rings', async (t) => {
  const moves = [waiting(0)];
  const cases: Array<[why: string, account: string, ids: string[], o?: Options, before?: (s: Running) => unknown]> = [
    ['continue.unknown_account', 'claude:nope', ['x0']],
    ['continue.not_supported', 'codex:main', ['x0'], { accounts: [account(A), account('codex:main')] }],
    ['continue.not_supported', B, ['x0'], { offered: false }],
    ['continue.off', B, ['x0'], {}, (s) => { s.side.shown.on = false; }],
    ['continue.account_unavailable', B, ['x0'], { settings: { accounts: { [B]: { hidden: true } } } }],
    ['continue.account_unavailable', 'claude:new-AIShift3', ['x0'], { accounts: [account(A), account('claude:new-AIShift3', { pending: true })] }],
    ['continue.account_blocked', B, ['x0'], { accounts: [account(A), account(B, exhausted)] }],
    ['continue.draft_waits', B, ['x0'], { moves: [waiting(0), draft(T0)] }],
    ['continue.nothing', B, ['gone']],
    ['continue.nothing', A, ['x0']],
  ];
  for (const [why, accountId, taskIds, o, before] of cases) {
    const s = await setup(t, { moves, ...o });
    await before?.(s);
    await s.does({ type: 'tasks.continue', accountId, taskIds });
    assert.deepEqual([s.errors(), s.side.events, s.tr().state], [[why], [], 'awaiting_user']);
  }
});

test('which moves can be started is not a matter of the interface: an action with other ids is no action', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
  const valid = (taskIds: unknown, accountId: unknown = B) => validAction({ type: 'tasks.continue', accountId, taskIds });
  assert.deepEqual([valid(['a', 'b']), valid(ids(50))], [true, true]);
  assert.deepEqual([valid([]), valid('a'), valid(['a'], ''), valid(ids(51)), valid(['a', 5])], [false, false, false, false, false]);
});

test('the actions of the card, the row and the tray reach the provider; without the feature each one is refused', async (t) => {
  const s = await setup(t);
  const actions: UiAction[] = [
    { type: 'continue.disable' }, { type: 'continue.enable' }, { type: 'continue.check' }, { type: 'continue.repair' },
    { type: 'continue.pause', paused: true }, { type: 'continue.bypass', allow: true },
  ];
  for (const a of actions) await s.does(a);
  assert.deepEqual(s.side.events, ['disable', 'enable', 'check', 'repair']);
  const { on, paused, allowBypass } = s.engine.getState().autoContinue!;
  assert.deepEqual([on, paused, allowBypass], [true, 'user', true]);

  const none = await setup(t, { offered: false });
  for (const a of actions) await none.does(a);
  assert.deepEqual(none.errors(), actions.map(() => 'continue.not_supported'));
});

test('test channel: any conversation can be tried, without a move; how it ends is the answer', async (t) => {
  const ends: Array<[how: 'woke' | ContinueRefusal, errors: unknown[]]> = [['woke', []], ['silent', ['continue.why.silent']], ['mode', ['continue.why.mode']]];
  for (const [how, errors] of ends) {
    const s = await setup(t, { sleep: () => sleep(1) });
    s.side.onSleep = () => s.side.ends('idle', how);
    await s.does({ type: 'continue.test', accountId: A, taskId: 'idle' });
    assert.deepEqual([s.side.events, s.errors()], [['ring idle'], errors]);
    assert.equal(s.lines().includes('continue_tried'), how === 'woke');
  }
  const refused = await setup(t);
  refused.side.refuse = 'gap';
  await refused.does({ type: 'continue.test', accountId: A, taskId: 'idle' });
  assert.deepEqual([refused.side.events, refused.errors()], [[], ['continue.why.gap']]);
});
