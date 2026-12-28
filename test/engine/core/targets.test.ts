// An account gets moved conversations only after the user allowed it, and an app with one account has nothing to
// move: the real engine with fake providers, no settings but the ones the tests set.
import { test, type mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountState, Engine, HandoffRequest, Provider, ProviderId, UiAction } from '../../../src/shared/contract.ts';
import { createEngine, type ProviderSpec } from '../../../src/engine/index.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { accountIsTarget, defaultSettings } from '../../../src/engine/settings.ts';
import { dictionaries } from '../../../src/renderer/i18n.ts';
import { account, stopped } from './helpers.ts';
import { tempDir } from './tmp.ts';

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const A = 'claude:aaaa';
const B = 'claude:bbbb';
const C = 'codex:main';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
    await sleep(10);
  }
}

interface Fake extends Provider { list: AccountState[]; moved: Array<{ to: string; req: HandoffRequest }>; disconnected: string[]; kept: string | null; changed(): void }

function fake(id: ProviderId, list: AccountState[]): Fake {
  const p: Fake = {
    id, list, moved: [], disconnected: [], kept: null, changed() {},
    async start() {}, async stop() {}, async refresh() {},
    accounts: () => p.list,
    transcriptPath: () => null,
    async receiveHandoff(to, req) { p.moved.push({ to, req }); return { state: 'awaiting_user', detail: 'transfer.awaiting_takeover' }; },
    async connectSeat() {}, async openAccount() {}, async openTask() {},
    async addAccount() { throw new Error('account.add_failed'); },
    async removeAccount() { throw new Error('account.not_removable'); },
    async disconnectAccount(aid) { p.disconnected.push(aid); return p.kept; },
  };
  return p;
}

async function start(t: { after(fn: () => Promise<void>): void }, providers: Fake[], settings?: unknown): Promise<{ engine: Engine; dir: string }> {
  const dir = tempDir('shift-targets-');
  if (settings !== undefined) fs.writeFileSync(path.join(dir, 'settings.json'), typeof settings === 'string' ? settings : JSON.stringify(settings));
  const specs: ProviderSpec[] = providers.map((p) => ({ id: p.id, create: (ctx) => { p.changed = ctx.onChange; return p; } }));
  const engine = createEngine({ dataDir: dir, env: {}, now: () => NOW, launcher: createRecordingLauncher(), providers: specs, tickMs: 10 });
  await engine.start();
  t.after(() => engine.stop());
  return { engine, dir };
}

const stop = () => account(A, { label: 'Main', tasks: [stopped('t1', A, NOW - 2 * MIN)] });
const patch = (engine: Engine, p: Extract<UiAction, { type: 'settings.patch' }>['patch']) => engine.dispatch({ type: 'settings.patch', patch: p });
const allow = (engine: Engine, id: string) => patch(engine, { accounts: { [id]: { ...engine.getState().settings.accounts[id], label: null, enabled: true, hidden: false, target: true } } });
const limitNotices = (engine: Engine) => engine.getState().notices.filter((n) => n.kind === 'limit');

test('no account is a target by itself: not a new one, not one of an older settings file', () => {
  assert.equal(accountIsTarget(defaultSettings(), A), false);
  const old = { ...defaultSettings(), accounts: { [A]: { label: null, enabled: true, hidden: false } } };
  assert.equal(accountIsTarget(old, A), false);
  assert.equal(accountIsTarget({ ...old, accounts: { [A]: { label: null, enabled: true, hidden: false, target: true } } }, A), true);
});

test('a stop on a limit: the user is asked to allow the account first, then asked about the move', async (t) => {
  const P = fake('claude', [stop(), account(B, { label: 'Work' })]);
  const { engine } = await start(t, [P]);
  await until(() => limitNotices(engine).length === 1);
  const [n] = limitNotices(engine);
  assert.equal(n.text, 'notice.limit_not_allowed');
  assert.deepEqual([n.taskId, n.params?.to, n.params?.toId, n.params?.account], ['t1', 'Work', B, 'Main']);
  await sleep(60);
  assert.deepEqual([engine.getState().transfers.length, limitNotices(engine).length, P.moved.length], [0, 1, 0], 'nothing is planned, nothing is told twice');

  await allow(engine, B);
  await until(() => engine.getState().transfers.length === 1);
  const s = engine.getState();
  assert.deepEqual([s.transfers[0].state, s.transfers[0].toAccountId], ['pending', B]);
  assert.deepEqual(limitNotices(engine).map((x) => x.text), ['notice.limit'], 'the question replaces the first message');
  assert.equal(P.moved.length, 0, 'a move still needs its own yes');
});

test('"move by itself" does not reach an account that was not allowed either', async (t) => {
  const P = fake('claude', [stop(), account(B)]);
  const { engine } = await start(t, [P], { transfer: { onLimit: 'auto', countdownSec: 0 } });
  await until(() => limitNotices(engine).length === 1);
  await sleep(80);
  assert.deepEqual([engine.getState().transfers.length, P.moved.length], [0, 0]);
  await allow(engine, B);
  await until(() => P.moved.length === 1);
  assert.equal(P.moved[0].to, B);
});

test('a move the user asks for goes only to an allowed account', async (t) => {
  const P = fake('claude', [stop(), account(B)]);
  const X = fake('codex', [account(C)]);
  const { engine } = await start(t, [P, X]);
  await allow(engine, B);
  await engine.dispatch({ type: 'transfer.request', taskId: 't1', toAccountId: C });
  const err = engine.getState().notices.find((n) => n.kind === 'error');
  assert.equal(err?.params?.error, 'transfer.target_not_allowed');
  assert.equal(X.moved.length, 0);
  for (const d of Object.values(dictionaries())) assert.ok(d['transfer.target_not_allowed']);
});

test('one account: a stop on a limit is told, with nothing to choose; the same when the user wants to be told only', async (t) => {
  const one = fake('claude', [stop()]);
  const a = await start(t, [one]);
  await until(() => limitNotices(a.engine).length === 1);
  assert.equal(limitNotices(a.engine)[0].text, 'notice.limit_tell');
  assert.equal(a.engine.getState().transfers.length, 0);

  // a second account inside the time of the stop: from now on there is something to ask
  one.list = [...one.list, account(B)];
  one.changed();
  await until(() => limitNotices(a.engine).some((n) => n.text === 'notice.limit_not_allowed'));
  assert.equal(limitNotices(a.engine).length, 1);

  const two = fake('claude', [stop(), account(B)]);
  const b = await start(t, [two], { transfer: { onLimit: 'off' }, accounts: { [B]: { target: true } } });
  await until(() => limitNotices(b.engine).length === 1);
  await sleep(60);
  assert.deepEqual(limitNotices(b.engine).map((n) => n.text), ['notice.limit_tell']);
  assert.deepEqual([b.engine.getState().transfers.length, two.moved.length], [0, 0]);
});

test('settings that cannot be read: kept beside the new ones, told once, no account is a target until then', async (t) => {
  const broken = '{"version":1,"transfer":{"onLimit":"auto","countdownSec":0},"accounts":{"claude:bbbb":{"target":tr';
  const P = fake('claude', [stop(), account(B)]);
  const { engine, dir } = await start(t, [P], broken);
  const told = engine.getState().notices.filter((n) => n.text === 'notice.settings_reset');
  assert.deepEqual(told.map((n) => [n.kind, n.params?.file]), [['error', 'settings.json.bad']]);
  assert.equal(fs.readFileSync(path.join(dir, 'settings.json.bad'), 'utf8'), broken, 'as it was');
  assert.equal(engine.getState().settings.transfer.onLimit, 'ask');
  await until(() => limitNotices(engine).length === 1);
  await sleep(60);
  assert.deepEqual([limitNotices(engine)[0].text, engine.getState().transfers.length, P.moved.length], ['notice.limit_not_allowed', 0, 0]);
  await engine.dispatch({ type: 'notice.dismiss', id: told[0].id });
  await engine.stop();

  // the next start has a file it can read again
  const again = createEngine({ dataDir: dir, env: {}, now: () => NOW, launcher: createRecordingLauncher(), providers: [{ id: 'claude', create: () => fake('claude', []) }], tickMs: 10 });
  await again.start();
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).version);
  assert.deepEqual(again.getState().notices, [], 'not told a second time');
  assert.equal(fs.readFileSync(path.join(dir, 'settings.json.bad'), 'utf8'), broken);
  await again.stop();
});

/** Settings of the user, on disk; `readable` and `movable` say what another program lets the app do with the file. */
function heldSettings(t: { mock: typeof mock }, dir: string, text: string): { file: string; held: { read: boolean; move: boolean } } {
  const file = path.join(dir, 'settings.json');
  const held = { read: false, move: false };
  fs.writeFileSync(file, text);
  fs.writeFileSync(`${file}.bad`, 'kept from another time');
  const { readFileSync, renameSync } = fs;
  const busy = () => Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
  t.mock.method(fs, 'readFileSync', (...a: Parameters<typeof fs.readFileSync>) => { if (held.read && a[0] === file) throw busy(); return readFileSync(...a); });
  t.mock.method(fs, 'renameSync', (a: string, b: string) => { if (held.move && (a === file || b === file)) throw busy(); renameSync(a, b); });
  return { file, held };
}

test('settings that another program holds all the time: nothing is done to the file, the card says that it stays, the next start has it again', async (t) => {
  const dir = tempDir('shift-targets-');
  const good = '{"version":1,"language":"he","transfer":{"countdownSec":45},"accounts":{"claude:bbbb":{"target":true}}}';
  const { file, held } = heldSettings(t, dir, good);
  const run = async () => { const e = createEngine({ dataDir: dir, env: {}, now: () => NOW, launcher: createRecordingLauncher(), providers: [{ id: 'claude', create: () => fake('claude', [account(B)]) }], tickMs: 10 }); await e.start(); t.after(() => e.stop()); return e; };
  held.read = true;
  const engine = await run();
  assert.deepEqual(engine.getState().notices.map((n) => [n.kind, n.text, n.params?.file]), [['error', 'notice.settings_unread', 'settings.json']]);
  assert.equal(engine.getState().settings.transfer.countdownSec, defaultSettings().transfer.countdownSec);
  held.read = false; // free again: a change must still not take the place of settings that were never read
  await patch(engine, { transfer: { countdownSec: 5 } });
  assert.equal(engine.getState().settings.transfer.countdownSec, 5);
  await engine.stop();
  assert.deepEqual([fs.readFileSync(file, 'utf8'), fs.readFileSync(`${file}.bad`, 'utf8')], [good, 'kept from another time']);

  const again = await run();
  assert.deepEqual(again.getState().notices, []);
  assert.deepEqual([again.getState().settings.transfer.countdownSec, again.getState().settings.accounts[B]?.target], [45, true]);
});

test('a broken settings file that cannot be set aside: the card does not name a file that is not there', async (t) => {
  const dir = tempDir('shift-targets-');
  const { file, held } = heldSettings(t, dir, '{"version":1,');
  held.move = true;
  const engine = createEngine({ dataDir: dir, env: {}, now: () => NOW, launcher: createRecordingLauncher(), providers: [{ id: 'claude', create: () => fake('claude', []) }], tickMs: 10 });
  await engine.start();
  t.after(() => engine.stop());
  assert.deepEqual(engine.getState().notices.map((n) => [n.text, n.params?.file]), [['notice.settings_unread', 'settings.json']]);
  assert.deepEqual([fs.readFileSync(file, 'utf8'), fs.readFileSync(`${file}.bad`, 'utf8')], ['{"version":1,', 'kept from another time']);
  held.move = false; // the next change moves it aside and is kept
  await patch(engine, { transfer: { countdownSec: 5 } });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).transfer.countdownSec, 5);
  assert.equal(fs.readFileSync(`${file}.bad`, 'utf8'), '{"version":1,');
  for (const d of Object.values(dictionaries())) for (const k of ['notice.settings_reset', 'notice.settings_unread']) assert.ok(d[k].includes('{file}') && d[k].includes('{app}'), k);
});

test('disconnecting: only an account that has something to disconnect, never while a move runs, the account stays', async (t) => {
  const P = fake('claude', [account(A, { label: 'Main', disconnectable: true, tasks: [stopped('t1', A, NOW - 2 * MIN)] }), account(B)]);
  const { engine } = await start(t, [P], { accounts: { [B]: { target: true } } });
  const lastError = () => engine.getState().notices.filter((n) => n.kind === 'error').at(-1)?.params?.error;
  await engine.dispatch({ type: 'account.disconnect', accountId: B });
  assert.equal(lastError(), 'account.nothing_to_disconnect');
  await until(() => engine.getState().transfers.length === 1);
  await engine.dispatch({ type: 'account.disconnect', accountId: A });
  assert.equal(lastError(), 'account.remove_busy');
  assert.deepEqual(P.disconnected, []);

  await engine.dispatch({ type: 'transfer.cancel', transferId: engine.getState().transfers[0].id });
  P.kept = 'D:\\demo\\projects';
  await engine.dispatch({ type: 'account.disconnect', accountId: A });
  const s = engine.getState();
  assert.deepEqual(P.disconnected, [A]);
  assert.ok(s.accounts.some((a) => a.id === A));
  assert.ok(s.activity.some((e) => e.text === 'activity.account_disconnected' && e.params?.account === 'Main'));
  assert.deepEqual(s.notices.filter((n) => n.text === 'notice.disconnect_kept').map((n) => n.params?.folder), ['D:\\demo\\projects']);
});
