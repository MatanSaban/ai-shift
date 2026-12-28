// Nothing that belongs to a move happens by itself before the user switched it on. Every way in
// which a move can start, against the settings of a fresh install (no settings.json at all) and against a change of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { defaultSettings } from '../../../src/engine/settings.ts';
import { fakeClaude } from './continueSide.ts';
import { account, claudeSurfaces, task, win } from './helpers.ts';
import { A, B, blocked, CX, DAY, HOUR, limited, MIN, passes, setup, T0, until, type Setup } from './fake.ts';

const stoppedA = () => [account(A, { usage: blocked(), tasks: [limited('one', A, T0 - MIN), task('two', A)] }), account(B)];
const nothing = (s: Setup, what: string): void => assert.deepEqual([s.moved(), s.briefs(), s.launcher.calls], [0, [], []], `${what}: nothing written, moved or started`);
/** a record as the engine stores it */
const record = (o: object, info: object) => ({ createdAt: T0 - HOUR, limitAt: null, taskTitle: 'Task one', briefPath: null, ...o,
  info: { id: 'tr_stored', taskId: 'one', fromAccountId: A, toAccountId: B, method: 'claude_desktop', state: 'countdown', trigger: 'limit', startsAt: T0 - MIN, updatedAt: T0 - HOUR, detail: 'transfer.countdown', ...info } });

test('the settings of a fresh install: ask, no automatic continue, no start with Windows, no account to move to', () => {
  const d = defaultSettings();
  assert.equal(d.transfer.onLimit, 'ask');
  assert.equal('autoContinue' in d.transfer, false, 'that is no setting: a card of its own asks for it');
  assert.equal(d.startWithWindows, false);
  assert.equal(d.transfer.claudeMethod, 'claude_desktop');
  assert.deepEqual(Object.values(d.accounts).filter((x) => x.target), []);
});

test('a stop on a limit, no account allowed: nothing is planned, for hours', async (t) => {
  const s = setup(t, { claude: stoppedA() });
  await s.engine.start();
  for (let i = 0; i < 4; i++) { await passes(); s.clock.now += 5 * MIN; }
  assert.equal(s.state().transfers.length, 0);
  nothing(s, 'no account allowed');
});

test('a stop on a limit with an allowed account: a question that time does not answer', async (t) => {
  const s = setup(t, { targets: [B], claude: stoppedA() });
  await s.engine.start();
  await until(() => s.tr()?.state === 'pending', 'the question');
  for (const wait of [30_000, HOUR, DAY]) { s.clock.now += wait; await passes(); }
  assert.equal(s.tr()?.state, 'pending');
  nothing(s, 'only asked');
});

test('close to the limit: told, never moved', async (t) => {
  const s = setup(t, { targets: [B, CX], claude: [account(A, { usage: { ...blocked(), windows: [win('five_hour', 97, { resetsAt: T0 + HOUR })] }, tasks: [task('one', A)] }), account(B)] });
  await s.engine.start();
  await until(() => s.notices('notice.threshold').length === 1, 'the notice');
  s.clock.now += 5 * MIN;
  await passes();
  assert.equal(s.state().transfers.length, 0);
  nothing(s, 'threshold');
});

test('a request carries no automatic continue', async (t) => {
  const s = setup(t, { targets: [B], claude: stoppedA() });
  const side = fakeClaude([]).autoContinue!;
  side.shown.on = false;
  Object.assign(s.claude, { autoContinue: side });
  await s.engine.start();
  await until(() => s.tr()?.state === 'pending', 'the question');
  await s.act({ type: 'transfer.confirm', transferId: s.tr()!.id });
  assert.equal(s.claude.moved[0].req.wake, undefined);
  s.clock.now += 6 * MIN;
  await passes();
  assert.deepEqual([side.events, s.logs.filter((l) => /automatic continue/.test(l.m))], [[], []]);
});

test('an account that is added gets no conversations before the user allows it', async (t) => {
  const s = setup(t);
  await s.engine.start();
  await s.act({ type: 'account.add', provider: 'claude', label: null });
  assert.equal(s.state().settings.accounts['claude:added'].target, false);
});

test('a move to an account that is not allowed is refused, and there is no way in the action to insist', async (t) => {
  const s = setup(t, { targets: [CX], state: { agreed: { codex: 1 } } });
  await s.engine.start();
  await s.act({ type: 'transfer.request', taskId: 'one', toAccountId: B, fromAccountId: A, allowRunning: true, force: true } as never);
  assert.deepEqual([s.refused(), s.state().transfers.length], [['transfer.target_not_allowed'], 0]);
  nothing(s, 'not allowed');
});

test('what came due while the app was closed is not done at the next start: a limit move asks, the user\'s own is cancelled', async (t) => {
  const s = setup(t, { targets: [B], settings: { transfer: { onLimit: 'auto', countdownSec: 20 } }, claude: stoppedA(), state: { version: 1, transfers: [record({ limitAt: T0 - HOUR }, {})] } });
  await s.engine.start();
  await passes();
  assert.equal(s.state().transfers.find((x) => x.id === 'tr_stored')?.state, 'pending');
  nothing(s, 'after the start');

  const m = setup(t, { targets: [B], state: { version: 1, transfers: [record({}, { trigger: 'manual', detail: 'transfer.starting' })] } });
  await m.engine.start();
  await passes();
  assert.deepEqual([m.tr()?.state, m.tr()?.detail], ['cancelled', 'transfer.restarted']);
  nothing(m, 'a manual move after the start');
});

test('an open question stays a question over a restart', async (t) => {
  const s = setup(t, { targets: [B], claude: stoppedA() });
  await s.engine.start();
  await until(() => s.tr()?.state === 'pending', 'the question');
  await s.engine.stop();
  const again = setup(t, { dir: s.dir, now: T0 + DAY, claude: stoppedA() });
  await again.engine.start();
  await passes();
  assert.equal(again.tr()?.state, 'pending');
  nothing(again, 'after a day');
});

test('the settings count until the last moment of a countdown', async (t) => {
  const begin = async (): Promise<Setup> => {
    const s = setup(t, { targets: [B], settings: { transfer: { onLimit: 'auto', countdownSec: 20 } }, claude: stoppedA() });
    await s.engine.start();
    await until(() => s.tr()?.state === 'countdown', 'the countdown');
    return s;
  };
  const after = async (s: Setup): Promise<void> => { s.clock.now += 21_000; await passes(); nothing(s, 'after the change'); };

  const ask = await begin();
  await ask.patch({ onLimit: 'ask' });
  await after(ask);
  assert.deepEqual([ask.tr()?.state, ask.notices().map((n) => n.text)], ['pending', ['notice.limit']]);

  for (const change of [{ onLimit: 'off' }, { enabled: false }]) {
    const s = await begin();
    await s.patch(change);
    await after(s);
    assert.deepEqual([s.tr()?.state, s.tr()?.detail, s.notices().filter((n) => n.kind === 'transfer').length], ['cancelled', 'transfer.auto_off', 0], JSON.stringify(change));
  }

  const target = await begin(); // the account it was going to is not allowed any more, and there is no other one
  await target.patch({}, { [B]: { label: null, enabled: true, hidden: false, target: false } });
  await after(target);
  assert.equal(target.tr()?.state, 'failed');
});

test('a change of the settings while the messages of a conversation are read: the move is decided anew', async (t) => {
  const s = setup(t, { targets: [B], state: { agreed: { claude: 1 } }, claude: [account(A), account(B)], codex: [account(CX, { tasks: [task('one', CX)] })] });
  await s.engine.start();
  s.codex.whileReading = () => { s.codex.whileReading = null; return s.patch({}, { [B]: { label: null, enabled: true, hidden: false, target: false } }) as Promise<void>; };
  await s.move(B, 'one', CX);
  await until(() => s.tr()?.state === 'failed', 'the end');
  assert.equal(s.tr()?.detail, 'transfer.target_unavailable');
  nothing(s, 'switched off meanwhile');
});

test('automatic, but the app is not there and only a terminal window could take it: asked, not opened', async (t) => {
  const s = setup(t, { targets: [B], settings: { transfer: { onLimit: 'auto', countdownSec: 0 } }, claude: [stoppedA()[0], account(B, { surfaces: claudeSurfaces(false, true) })] });
  await s.engine.start();
  await until(() => s.tr() !== undefined, 'the move');
  await passes();
  assert.deepEqual([s.tr()?.state, s.tr()?.method], ['pending', 'claude_cli']);
  nothing(s, 'a terminal in place of the app');
  await s.act({ type: 'transfer.confirm', transferId: s.tr()!.id });
  assert.equal(s.claude.moved.length, 1, 'after a yes it goes');
  // chosen like this by the user
  const cli = setup(t, { targets: [B], settings: { transfer: { onLimit: 'auto', countdownSec: 0, claudeMethod: 'claude_cli' } }, claude: stoppedA() });
  await cli.engine.start();
  await until(() => cli.claude.moved.length === 1, 'the move in a terminal');
});

test('the app went away during the countdown: the terminal does not open in its place, it is asked', async (t) => {
  const s = setup(t, { targets: [B], settings: { transfer: { onLimit: 'auto', countdownSec: 20 } }, claude: stoppedA() });
  await s.engine.start();
  await until(() => s.tr()?.state === 'countdown', 'the countdown');
  assert.equal(s.tr()?.method, 'claude_desktop');
  s.claude.list[1].surfaces = claudeSurfaces(false, true);
  s.changed();
  s.clock.now += 21_000;
  await passes();
  assert.deepEqual([s.tr()?.state, s.tr()?.method, s.notices().map((n) => n.text)], ['pending', 'claude_cli', ['notice.limit']]);
  nothing(s, 'a terminal in place of the app');
});

test('a fresh data folder holds nothing about companies, and a stored yes is read strictly', async (t) => {
  const s = setup(t);
  await s.engine.start();
  await s.engine.stop();
  assert.deepEqual(s.stored().agreed, {});
  fs.writeFileSync(path.join(s.dir, 'engine-state.json'), JSON.stringify({ version: 1, agreed: { codex: true, claude: 'yes', other: 1 } }));
  const again = setup(t, { dir: s.dir, targets: [CX] });
  await again.engine.start();
  await again.move(CX);
  await passes();
  assert.equal(again.notices('notice.consent').length, 1, 'only a time that the app itself wrote counts');
});
