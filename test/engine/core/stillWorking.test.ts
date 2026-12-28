// No move while a copy of the conversation works or wraps up: two copies would write into the same files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { account, task } from './helpers.ts';
import { A, B, blocked, CX, limited, MIN, passes, setup, T0, until, type Setup } from './fake.ts';

const auto = { transfer: { onLimit: 'auto', countdownSec: 20 } };
const both = { agreed: { claude: 1, codex: 1 } };
const stoppedA = (o: object = {}) => [account(A, { usage: blocked(), tasks: [limited('one', A, T0 - MIN, o)] }), account(B)];
const goesOn = (s: Setup): void => { s.claude.written.set('one', s.clock.now); };

test('a copy that runs in ANY account stops the move: the one the user asks for, and the one that waits for a yes', async (t) => {
  const s = setup(t, { targets: [B, CX], state: both, claude: [account(A, { tasks: [task('one', A)] }), account(B, { tasks: [task('one', B, { status: 'running' })] })] });
  await s.engine.start();
  await s.move(CX);
  assert.deepEqual([s.refused(), s.state().transfers.length], [['transfer.task_running'], 0]);
  await s.move(B);
  assert.equal(s.state().transfers.length, 0);
  assert.deepEqual([s.moved(), s.briefs()], [0, []]);
});

test('an open turn counts, also when no list shows the conversation as running', async (t) => {
  const s = setup(t, { targets: [B] });
  await s.engine.start();
  s.claude.open.add('one');
  await s.move(B);
  await passes();
  assert.deepEqual([s.refused(), s.moved()], [['transfer.task_running'], 0]);
  s.claude.open.clear();
  await s.move(B);
  await until(() => s.claude.moved.length === 1, 'the move once the turn ended');
});

test('a question that waits while the conversation starts again: the yes does not move it', async (t) => {
  const s = setup(t, { targets: [B], claude: stoppedA() });
  await s.engine.start();
  await until(() => s.tr()?.state === 'pending', 'the question');
  s.claude.open.add('one');
  await s.act({ type: 'transfer.confirm', transferId: s.tr()!.id });
  assert.deepEqual([s.tr()?.state, s.tr()?.detail, s.moved()], ['cancelled', 'transfer.task_running', 0]);
  assert.deepEqual(s.refused(), ['transfer.task_running'], 'the user sees why');
  assert.equal(s.notices('notice.limit').length, 0);
});

test('a countdown towards a move of a conversation that started again ends without a move', async (t) => {
  const s = setup(t, { targets: [B], settings: auto, claude: stoppedA() });
  await s.engine.start();
  await until(() => s.tr()?.state === 'countdown', 'the countdown');
  s.claude.open.add('one');
  s.clock.now += 21_000;
  await until(() => s.tr()?.state === 'cancelled', 'the end');
  assert.deepEqual([s.tr()?.detail, s.moved()], ['transfer.task_running', 0]);
});

test('a stopped conversation that still wraps up: nothing is offered before it is quiet, then the normal way', async (t) => {
  for (const onLimit of ['ask', 'auto'] as const) {
    const s = setup(t, { targets: [B], settings: { transfer: { onLimit, countdownSec: 20 } }, claude: stoppedA() });
    goesOn(s);
    await s.engine.start();
    await passes();
    assert.deepEqual([s.state().transfers.length, s.notices().filter((n) => n.kind === 'limit' || n.kind === 'transfer').length], [0, 0], onLimit);
    s.clock.now += 95_000;
    await until(() => s.state().transfers.length === 1, `the offer (${onLimit})`);
    assert.equal(s.tr()?.state, onLimit === 'auto' ? 'countdown' : 'pending');
  }
});

test('it begins to write again during the countdown: the move waits with a reason, and goes once it is quiet', async (t) => {
  const s = setup(t, { targets: [B], settings: auto, claude: stoppedA() });
  await s.engine.start();
  await until(() => s.tr()?.state === 'countdown', 'the countdown');
  s.clock.now += 21_000;
  goesOn(s);
  await until(() => s.tr()?.detail === 'transfer.task_finishing', 'the reason');
  await passes();
  assert.deepEqual([s.tr()?.state, s.moved()], ['countdown', 0]);
  s.clock.now += 95_000;
  await until(() => s.claude.moved.length === 1, 'the move');
});

test('it waited for the end, and the conversation simply went on: an automatic move is dropped', async (t) => {
  const s = setup(t, { targets: [B], settings: auto, claude: stoppedA() });
  await s.engine.start();
  await until(() => s.tr()?.state === 'countdown', 'the countdown');
  s.clock.now += 21_000;
  goesOn(s);
  await until(() => s.tr()?.detail === 'transfer.task_finishing', 'the reason');
  Object.assign(s.task('one'), { status: 'idle', limit: null });
  s.changed();
  s.clock.now += 95_000;
  await until(() => s.tr()?.state === 'cancelled', 'the end');
  assert.equal(s.moved(), 0);
});

test('the user asks for it while it wraps up: accepted, and it goes when it is quiet', async (t) => {
  const s = setup(t, { targets: [B], claude: stoppedA() });
  await s.engine.start();
  await until(() => s.tr()?.state === 'pending', 'the question');
  await s.act({ type: 'notice.dismiss', id: s.notices('notice.limit')[0].id });
  goesOn(s);
  await s.move(B);
  await passes();
  assert.deepEqual([s.refused(), s.moved()], [[], 0]);
  assert.ok(s.state().transfers.some((x) => x.trigger === 'manual' && x.state === 'countdown' && x.detail === 'transfer.task_finishing'));
  s.clock.now += 95_000;
  await until(() => s.claude.moved.length === 1, 'the move');
});

test('writing that belongs to the stop itself is no wrap-up', async (t) => {
  const s = setup(t, { targets: [B], claude: stoppedA() });
  s.claude.written.set('one', T0 - MIN + 4_000); // the limit message and what the app adds to it
  await s.engine.start();
  await until(() => s.tr()?.state === 'pending', 'the question');
});

test('it begins to work while its messages are read for the brief: no brief, no move, and no copy of it stays', async (t) => {
  const s = setup(t, { targets: [B], state: both, codex: [account(CX, { tasks: [task('one', CX)] })], claude: [account(A), account(B)] });
  await s.engine.start();
  s.codex.whileReading = () => { s.codex.open.add('one'); };
  await s.move(B, 'one', CX);
  await until(() => s.tr()?.state === 'cancelled', 'the end');
  assert.deepEqual([s.tr()?.detail, s.moved(), s.briefs()], ['transfer.task_running', 0, []]);
  assert.equal(s.codex.released.length, 1);
});

test('cancelled while its messages are read: no brief and no move', async (t) => {
  const s = setup(t, { targets: [B], state: both, codex: [account(CX, { tasks: [task('one', CX)] })], claude: [account(A), account(B)] });
  await s.engine.start();
  s.codex.whileReading = () => s.act({ type: 'transfer.cancel', transferId: s.tr()!.id }) as Promise<void>;
  await s.move(B, 'one', CX);
  await until(() => s.codex.released.length === 1, 'the end of the reading');
  await passes();
  assert.deepEqual([s.tr()?.state, s.moved(), s.briefs()], ['cancelled', 0, []]);
});

test('a provider that cannot tell does not stop the others from telling', async (t) => {
  const s = setup(t, { targets: [B, CX], state: both, codex: [account(CX, { tasks: [task('one', CX, { status: 'running' })] })] });
  s.claude.turnActivity = () => { throw new Error('not readable'); };
  await s.engine.start();
  await s.move(B);
  assert.deepEqual([s.refused(), s.moved()], [['transfer.task_running'], 0]);
});
