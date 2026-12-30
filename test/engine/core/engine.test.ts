import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AccountState, HandoffRequest, HandoffResult, Provider, ProviderContext, ProviderId } from '../../../src/shared/contract.ts';
import { type ProviderSpec } from '../../../src/engine/index.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { account, createEngine, stopped, win } from './helpers.ts';
import { tempDir } from './tmp.ts';

const MIN = 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function tmp(): string {
  return tempDir('shift-engine-test-');
}

interface FakeProvider extends Provider {
  list: AccountState[];
  handoffs: Array<{ to: string; req: HandoffRequest }>;
  result: HandoffResult;
  ctx: ProviderContext | null;
  done: Map<string, { state: 'done' | 'failed'; detail: string | null }>;
  handoffStatus(id: string): { state: 'done' | 'failed'; detail: string | null } | null;
}

function fake(id: ProviderId, list: AccountState[]): FakeProvider {
  const p: FakeProvider = {
    id,
    list,
    handoffs: [],
    result: { state: 'awaiting_user', detail: 'transfer.awaiting_takeover' },
    ctx: null,
    done: new Map(),
    async start() {},
    async stop() {},
    accounts() { return p.list; },
    async refresh() {},
    transcriptPath() { return null; },
    async receiveHandoff(to, req) { p.handoffs.push({ to, req }); return p.result; },
    async connectSeat() {},
    async openAccount() {},
    async openTask() {},
    async addAccount() { throw new Error('account.add_failed'); },
    async removeAccount() { throw new Error('account.not_removable'); },
    handoffStatus(tid) { return p.done.get(tid) ?? null; },
  };
  return p;
}

function spec(p: FakeProvider): ProviderSpec {
  return { id: p.id, create: (ctx) => { p.ctx = ctx; return p; } };
}

async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
    await sleep(10);
  }
}

test('engine survives providers that throw on create, on start and in accounts()', async () => {
  const dir = tmp();
  const ok = fake('claude', [account('claude:aaaa')]);
  const brokenStart: ProviderSpec = { id: 'codex', create: () => ({ ...fake('codex', []), async start() { throw new Error('boom start'); }, accounts() { throw new Error('boom accounts'); } }) };
  const engine = createEngine({ dataDir: dir, env: {}, launcher: createRecordingLauncher(), providers: [spec(ok), brokenStart], tickMs: 20 });
  await engine.start();
  const s = engine.getState();
  assert.equal(s.accounts.length, 2);
  const cx = s.accounts.find((a) => a.provider === 'codex')!;
  assert.equal(cx.health, 'unknown');
  assert.equal(cx.usage.note, 'provider.failed');
  assert.equal(cx.seat.detail, 'provider.failed', 'the raw error stays in the log');
  assert.equal(s.accounts.find((a) => a.id === 'claude:aaaa')!.health, 'ok');
  await engine.stop();

  const dir2 = tmp();
  const throwsCreate: ProviderSpec = { id: 'codex', create: () => { throw new Error('module missing'); } };
  const e2 = createEngine({ dataDir: dir2, env: {}, launcher: createRecordingLauncher(), providers: [spec(fake('claude', [account('claude:aaaa')])), throwsCreate] });
  await e2.start();
  assert.equal(e2.getState().accounts.find((a) => a.provider === 'codex')?.id, 'codex:unavailable');
  assert.ok(e2.getState().activity.some((a) => a.kind === 'error'));
  await e2.stop();
});

test('stop: every provider hears whether its running checks end at once', async () => {
  for (const atOnce of [undefined, false, true]) {
    const heard: unknown[] = [];
    const providers = (['claude', 'codex'] as const).map((id) => spec(Object.assign(fake(id, []), { stop: async (now?: boolean) => void heard.push(now) })));
    const engine = createEngine({ dataDir: tmp(), env: {}, launcher: createRecordingLauncher(), providers });
    await engine.start();
    await engine.stop(atOnce);
    assert.deepEqual(heard, [atOnce === true, atOnce === true]);
  }
});

test('default providers: a missing or broken codex module never stops the engine', async () => {
  const dir = tmp();
  // empty fake machine: no profiles, no binaries; real default providers
  const env = { LOCALAPPDATA: path.join(dir, 'none'), USERPROFILE: path.join(dir, 'home'), PATH: '' };
  const engine = createEngine({ dataDir: path.join(dir, 'data'), env, launcher: createRecordingLauncher(), claude: { watch: false, verifySeats: false, cliUsage: { enabled: false }, probe: async () => ({ code: 1, stdout: '', stderr: '', timedOut: false }) }, startTimeoutMs: 20_000 });
  await engine.start();
  const s = engine.getState();
  assert.ok(Array.isArray(s.accounts));
  await engine.stop();
});

test('ask: notice, confirm runs the hand-off, source task shows moved', async () => {
  const dir = tmp();
  let now = Date.UTC(2026, 11, 5, 12, 0, 0);
  const A = fake('claude', [account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', now - 2 * MIN)] }), account('claude:bbbb')]);
  const engine = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(A)], tickMs: 10 });
  await engine.start();
  await until(() => engine.getState().transfers.length === 1);
  const s = engine.getState();
  const tr = s.transfers[0];
  assert.equal(tr.state, 'pending');
  assert.equal(tr.startsAt, null);
  assert.ok(s.notices.some((n) => n.kind === 'limit' && n.text === 'notice.limit' && n.taskId === 't1'));
  await sleep(50);
  assert.equal(A.handoffs.length, 0, 'ask never moves by itself');
  await engine.dispatch({ type: 'transfer.confirm', transferId: tr.id });
  assert.equal(A.handoffs.length, 1);
  assert.equal(A.handoffs[0].to, 'claude:bbbb');
  assert.equal(A.handoffs[0].req.method, 'claude_desktop');
  assert.equal(A.handoffs[0].req.continuePrompt.length > 10, true);
  assert.equal(A.handoffs[0].req.permissionMode, 'default', 'what it opens asks before it acts');
  await until(() => engine.getState().transfers[0].state === 'awaiting_user');
  const s2 = engine.getState();
  const t1 = s2.accounts[0].tasks[0];
  assert.equal(t1.status, 'moved');
  assert.equal(t1.transfer?.state, 'awaiting_user');
  assert.ok(s2.notices.some((n) => n.text === 'notice.transfer_awaiting' && n.params?.to === 'claude:bbbb'));
  assert.equal(s2.transfers[0].prompt, A.handoffs[0].req.continuePrompt, 'awaiting_user always carries the prompt');
  assert.ok(!s2.notices.some((n) => n.text === 'notice.limit'), 'the ask notice is gone');
  await engine.stop();
});

test('auto: countdown timing with an injected clock, then running -> done', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ transfer: { onLimit: 'auto', countdownSec: 20, claudeMethod: 'claude_cli' } }));
  let now = Date.UTC(2026, 11, 5, 12, 0, 0);
  const P = fake('claude', [account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', now - MIN)] }), account('claude:bbbb')]);
  P.result = { state: 'running', detail: null };
  const engine = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(P)], tickMs: 10 });
  await engine.start();
  await until(() => engine.getState().transfers.length === 1);
  assert.equal(engine.getState().transfers[0].startsAt, now + 20_000);
  now += 19_000;
  await sleep(60);
  assert.equal(P.handoffs.length, 0, 'not before the countdown ends');
  now += 1_000;
  await until(() => P.handoffs.length === 1);
  assert.equal(P.handoffs[0].req.method, 'claude_cli');
  await until(() => engine.getState().transfers[0].state === 'running');
  P.ctx!.onHandoffUpdate!(engine.getState().transfers[0].id, 'done', null);
  await until(() => engine.getState().transfers[0].state === 'done');
  assert.equal(engine.getState().accounts[0].tasks[0].status, 'moved');
  await engine.stop();
});

test('the page gets a state every second of a countdown, and one a minute when nothing changes', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ transfer: { onLimit: 'auto', countdownSec: 20 } }));
  let now = Date.UTC(2026, 11, 5, 12, 0, 0);
  const P = fake('claude', [account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', now - MIN)] }), account('claude:bbbb')]);
  const engine = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(P)], tickMs: 10 });
  const left: (number | null)[] = []; // what the ring on the card shows
  let last = engine.getState();
  engine.subscribe((s) => {
    last = s;
    const tr = s.transfers[0];
    const n = tr?.state === 'countdown' ? Math.ceil((tr.startsAt! - s.now) / 1000) : null;
    if (n !== left.at(-1)) left.push(n);
  });
  await engine.start();
  await until(() => left.at(-1) === 20);
  await sleep(300); // the new move itself is saved
  const saved = () => ['engine-state.json', 'activity.json', 'settings.json'].map((f) => fs.statSync(path.join(dir, f), { throwIfNoEntry: false })?.mtimeMs);
  const before = saved();
  left.length = 0;
  for (let n = 19; n > 0; n--) {
    now += 1000;
    await until(() => left.at(-1) === n);
  }
  assert.deepEqual(left, Array.from({ length: 19 }, (_, i) => 19 - i));
  await sleep(300);
  assert.deepEqual(saved(), before, 'the seconds are for the page only: no file is written');
  now += 1000;
  await until(() => last.transfers[0].state === 'awaiting_user');

  // "x min ago" on the card of the finished move
  await sleep(150);
  const quiet = last;
  now += 30_000;
  await sleep(150);
  assert.equal(last, quiet, 'half a minute: nothing to tell');
  now += 30_000;
  await until(() => last.now === now);
  await engine.stop();
});

test('every second of a countdown is shown once and in time, also with timers that are a little late', async (t) => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ transfer: { onLimit: 'auto', countdownSec: 20 } }));
  let now = Date.UTC(2026, 11, 5, 12, 0, 0);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const settle = () => new Promise((r) => setImmediate(r));
  const P = fake('claude', [account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', now - MIN)] }), account('claude:bbbb')]);
  const engine = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(P)] });
  let states = 0;
  let shown: number | null = null; // what the ring on the card shows
  const left: number[] = [];
  engine.subscribe((s) => {
    states++;
    const tr = s.transfers[0];
    if (tr?.state !== 'countdown') return;
    shown = Math.ceil((tr.startsAt! - s.now) / 1000);
    if (shown !== left.at(-1)) left.push(shown);
  });
  await engine.start();
  const startsAt = engine.getState().transfers[0].startsAt!;
  assert.equal(startsAt, now + 20_000);

  /** 100 ms go by; the timers have run for 95 of them */
  const step = async () => {
    now += 100;
    for (let i = 0; i < 19; i++) t.mock.timers.tick(5);
    await settle();
  };
  let late = 0;
  let most = 0;
  while (now + 100 < startsAt) {
    await step();
    late = shown === Math.ceil((startsAt - now) / 1000) ? 0 : late + 100;
    most = Math.max(most, late);
  }
  assert.deepEqual(left, Array.from({ length: 20 }, (_, i) => 20 - i));
  assert.ok(most <= 300, `a number stood ${most} ms too long`);

  // the move began: the page gets no more states than before
  for (let i = 0; i < 20; i++) await step();
  assert.equal(engine.getState().transfers[0].state, 'awaiting_user');
  const quiet = states;
  for (let i = 0; i < 100; i++) await step();
  assert.equal(states, quiet, '10 s without a countdown');
  await engine.stop();
});

test('auto: cancel inside the countdown means it never runs', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ transfer: { onLimit: 'auto', countdownSec: 20 } }));
  let now = Date.UTC(2026, 11, 5, 12, 0, 0);
  const P = fake('claude', [account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', now - MIN)] }), account('claude:bbbb')]);
  const engine = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(P)], tickMs: 10 });
  await engine.start();
  await until(() => engine.getState().transfers.length === 1);
  await engine.dispatch({ type: 'transfer.cancel', transferId: engine.getState().transfers[0].id });
  now += 60_000;
  await sleep(60);
  assert.equal(P.handoffs.length, 0);
  assert.equal(engine.getState().transfers[0].state, 'cancelled');
  assert.equal(engine.getState().notices.filter((n) => n.kind === 'transfer').length, 0);
  await engine.stop();
});

test('dedupe survives a restart (pending ask and finished moves)', async () => {
  const dir = tmp();
  let now = Date.UTC(2026, 11, 5, 12, 0, 0);
  const at = now - 2 * MIN;
  const mk = () => fake('claude', [account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', at)] }), account('claude:bbbb')]);
  const e1 = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(mk())], tickMs: 10 });
  await e1.start();
  await until(() => e1.getState().transfers.length === 1);
  const id = e1.getState().transfers[0].id;
  await e1.stop();

  now += MIN;
  const e2 = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(mk())], tickMs: 10 });
  await e2.start();
  await sleep(80);
  const s = e2.getState();
  assert.equal(s.transfers.length, 1, 'no second transfer after the restart');
  assert.equal(s.transfers[0].id, id);
  assert.ok(s.notices.some((n) => n.id === `ask:${id}`), 'the pending ask is still there');
  await e2.dispatch({ type: 'notice.dismiss', id: `ask:${id}` });
  assert.equal(e2.getState().transfers[0].state, 'cancelled', 'dismissing the ask cancels it');
  await e2.stop();

  const e3 = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(mk())], tickMs: 10 });
  await e3.start();
  await sleep(80);
  assert.equal(e3.getState().transfers.length, 1, 'a dismissed event is not asked again');
  await e3.stop();
  const file = JSON.parse(fs.readFileSync(path.join(dir, 'engine-state.json'), 'utf8'));
  assert.ok(file.memory.handled[`t1@${at}`]);
});

test('manual move to Codex writes a brief and points the prompt at it', async () => {
  const dir = tmp();
  const transcript = path.join(dir, 't.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', timestamp: '2026-12-05T10:00:00Z', message: { content: 'Please build the thing.' } }) + '\n');
  let now = Date.UTC(2026, 11, 5, 12, 0, 0);
  const C = fake('claude', [account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', now - 2 * 3600_000)] })]);
  C.transcriptPath = () => transcript;
  const X = fake('codex', [account('codex:cccc')]);
  const engine = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(C), spec(X)], tickMs: 10 });
  await engine.start();
  await engine.dispatch({ type: 'transfer.request', taskId: 't1', toAccountId: 'codex:cccc' });
  await until(() => X.handoffs.length === 1);
  const req = X.handoffs[0].req;
  assert.equal(req.method, 'codex_brief');
  assert.ok(req.briefPath && fs.existsSync(req.briefPath));
  assert.ok(req.briefPath!.startsWith(path.join(dir, 'handoffs')));
  assert.ok(req.continuePrompt.includes(req.briefPath!));
  assert.match(fs.readFileSync(req.briefPath!, 'utf8'), /Please build the thing\./);
  assert.equal(req.transcriptPath, transcript);
  assert.equal(engine.getState().transfers[0].trigger, 'manual');
  await engine.stop();
});

test('failed hand-off: failed state, error notice, activity entry', async () => {
  const dir = tmp();
  let now = Date.UTC(2026, 11, 5, 12, 0, 0);
  const P = fake('claude', [account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', now - MIN)] }), account('claude:bbbb')]);
  P.result = { state: 'failed', detail: 'surface.no_desktop' };
  const engine = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(P)], tickMs: 10 });
  await engine.start();
  await until(() => engine.getState().transfers.length === 1);
  await engine.dispatch({ type: 'transfer.confirm', transferId: engine.getState().transfers[0].id });
  const s = engine.getState();
  assert.equal(s.transfers[0].state, 'failed');
  assert.ok(s.notices.some((n) => n.kind === 'error'));
  assert.ok(s.activity.some((a) => a.kind === 'transfer' && a.text === 'activity.transfer_failed' && a.params?.detail === 'surface.no_desktop'));
  assert.equal(s.notices.find((n) => n.kind === 'error')!.text, 'notice.transfer_failed');
  assert.notEqual(s.accounts[0].tasks[0].status, 'moved');
  await engine.stop();
});

test('settings.patch merges and persists; threshold notice is written once', async () => {
  const dir = tmp();
  let now = Date.UTC(2026, 11, 5, 12, 0, 0);
  const P = fake('claude', [account('claude:aaaa', { usage: { windows: [win('seven_day', 93, { resetsAt: now + 3600_000 })], source: 'cli_usage', dataAt: now, stale: false, note: null } })]);
  const engine = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(P)], tickMs: 10 });
  const seen: number[] = [];
  const off = engine.subscribe((s) => seen.push(s.now));
  await engine.start();
  await until(() => engine.getState().notices.some((n) => n.kind === 'threshold'));
  const n = engine.getState().notices.find((x) => x.kind === 'threshold')!;
  assert.equal(n.text, 'notice.threshold');
  assert.equal(n.params?.percent, 93);
  assert.equal(n.params?.window, 'weekly');
  assert.equal(n.params?.resetsAt, now + 3600_000);
  assert.equal(engine.getState().accounts[0].health, 'warn');
  await engine.dispatch({ type: 'settings.patch', patch: { language: 'en', accounts: { 'claude:aaaa': { label: 'Main' } }, transfer: { countdownSec: 5 } } });
  const s = engine.getState();
  assert.equal(s.settings.transfer.countdownSec, 5);
  assert.equal(s.settings.transfer.onLimit, 'ask');
  assert.equal(s.accounts[0].label, 'Main');
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.equal(onDisk.transfer.countdownSec, 5);
  await engine.dispatch({ type: 'notice.dismiss', id: n.id });
  await sleep(60);
  assert.equal(engine.getState().notices.filter((x) => x.kind === 'threshold').length, 0, 'not re-raised after dismiss');
  await until(() => seen.length > 0);
  off();
  await engine.stop();
});

test('exhausted target is skipped; every account exhausted = no-target notice', async () => {
  const dir = tmp();
  let now = Date.UTC(2026, 11, 5, 12, 0, 0);
  const ex = { windows: [win('seven_day', 100, { exhausted: true, resetsAt: now + 3600_000 })], source: 'limit_event' as const, dataAt: now, stale: false, note: null };
  const P = fake('claude', [account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', now - MIN)] }), account('claude:bbbb', { usage: ex })]);
  const engine = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(P)], tickMs: 10 });
  await engine.start();
  await until(() => engine.getState().notices.some((n) => n.text === 'notice.limit_no_target'));
  const b = engine.getState().accounts.find((a) => a.id === 'claude:bbbb')!;
  assert.equal(b.health, 'exhausted');
  assert.equal(b.blockedUntil, now + 3600_000);
  assert.equal(engine.getState().transfers.length, 0);
  await engine.stop();
});

test('every notice / activity text and transfer detail is an i18n key; old ask files migrate to pending', async () => {
  const dir = tmp();
  let now = Date.UTC(2026, 11, 5, 12, 0, 0);
  fs.writeFileSync(path.join(dir, 'engine-state.json'), JSON.stringify({
    version: 1,
    transfers: [{ info: { id: 'old', taskId: 'tx', fromAccountId: 'claude:aaaa', toAccountId: 'claude:bbbb', method: 'claude_desktop', state: 'countdown', trigger: 'limit', startsAt: null, updatedAt: now - 1000, detail: 'transfer.awaiting_confirm' }, createdAt: now - 1000, limitAt: now - 2000, taskTitle: 'x', briefPath: null }],
    memory: { handled: {}, raised: {} },
    notices: [],
  }));
  const P = fake('claude', [account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', now - MIN)] }), account('claude:bbbb')]);
  P.result = { state: 'failed', detail: 'transfer.error' };
  const engine = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(P), { id: 'codex', create: () => { throw new Error('x'); } }], tickMs: 10 });
  await engine.start();
  await until(() => engine.getState().transfers.length === 2);
  assert.equal(engine.getState().transfers.find((t) => t.id === 'old')!.state, 'pending');
  const fresh = engine.getState().transfers.find((t) => t.id !== 'old')!;
  await engine.dispatch({ type: 'transfer.confirm', transferId: fresh.id });
  await engine.dispatch({ type: 'task.open', taskId: 'nope' });
  const s = engine.getState();
  const KEY = /^[a-z_]+(\.[a-z_]+)+$/;
  for (const n of s.notices) assert.match(n.text, KEY, `notice ${n.id}`);
  for (const a of s.activity) assert.match(a.text, KEY, `activity ${a.kind}`);
  for (const t of s.transfers) if (t.detail) assert.match(t.detail, KEY, `transfer ${t.id}`);
  assert.ok(s.notices.some((n) => n.text === 'notice.action_failed' && n.params?.action === 'task.open'));
  await engine.stop();
});
