// Running guard, the continue prompt only after a limit stop, terminal hand-overs done
// once the window is open, receiveMethod. Fake providers, injected clock, temp dirs removed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountState, HandoffRequest, HandoffResult, Provider, ProviderContext, ProviderId } from '../../../src/shared/contract.ts';
import { OPENED_DONE_MS, type ProviderSpec } from '../../../src/engine/index.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { DEFAULT_CONTINUE_PROMPT } from '../../../src/engine/settings.ts';
import { isLimitMove, briefNeutralPrompt, codexHandoffPrompt } from '../../../src/engine/handoff/prompt.ts';
import { account, createEngine, stopped, task, claudeSurfaces } from './helpers.ts';
import { tempDir } from './tmp.ts';

const MIN = 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
    await sleep(10);
  }
}

interface Fake extends Provider { list: AccountState[]; handoffs: Array<{ to: string; req: HandoffRequest }>; result: HandoffResult; ctx: ProviderContext | null }
function fake(id: ProviderId, list: AccountState[]): Fake {
  const p: Fake = {
    id, list, handoffs: [], ctx: null,
    result: { state: 'awaiting_user', detail: 'transfer.awaiting_takeover' },
    async start() {}, async stop() {},
    accounts() { return p.list; },
    async refresh() {},
    transcriptPath() { return null; },
    async receiveHandoff(to, req) { p.handoffs.push({ to, req }); return p.result; },
    async connectSeat() {}, async openAccount() {}, async openTask() {},
    async addAccount() { throw new Error('account.add_failed'); },
    async removeAccount() { throw new Error('account.not_removable'); },
  };
  return p;
}
const spec = (p: Fake): ProviderSpec => ({ id: p.id, create: (ctx) => { p.ctx = ctx; return p; } });
const running = (id: string, acc: string, now: number) => task(id, acc, { status: 'running', lastActivityAt: now - 5_000 });

test('transfer.request on a running conversation is rejected with transfer.task_running; once it is idle it moves', async () => {
  const dir = tempDir('shift-r5-');
  let now = Date.UTC(2026, 11, 5, 14, 0, 0);
  const P = fake('claude', [account('claude:aaaa', { tasks: [running('t1', 'claude:aaaa', now)] }), account('claude:bbbb')]);
  const engine = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(P)], tickMs: 10 });
  await engine.start();
  await engine.dispatch({ type: 'transfer.request', taskId: 't1', toAccountId: 'claude:bbbb' });
  const s = engine.getState();
  assert.equal(s.transfers.length, 0);
  assert.equal(P.handoffs.length, 0);
  assert.ok(s.notices.some((n) => n.kind === 'error' && n.text === 'notice.action_failed' && n.params?.action === 'transfer.request' && n.params?.error === 'transfer.task_running'));
  P.list = [account('claude:aaaa', { tasks: [task('t1', 'claude:aaaa', { lastActivityAt: now })] }), account('claude:bbbb')];
  P.ctx!.onChange();
  await engine.dispatch({ type: 'transfer.request', taskId: 't1', toAccountId: 'claude:bbbb' });
  await until(() => P.handoffs.length === 1);
  assert.equal(P.handoffs[0].req.continuePrompt, '', 'a move that is not a limit stop carries no instruction');
  await until(() => engine.getState().transfers[0].state === 'awaiting_user');
  assert.equal(engine.getState().transfers[0].prompt, null, 'no copy-prompt text either');
  await engine.stop();
});

test('confirm of an ask whose task works again: cancelled with transfer.task_running, error notice, no move', async () => {
  const dir = tempDir('shift-r5-');
  let now = Date.UTC(2026, 11, 5, 14, 0, 0);
  const P = fake('claude', [account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', now - 2 * MIN)] }), account('claude:bbbb')]);
  const engine = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(P)], tickMs: 10 });
  await engine.start();
  await until(() => engine.getState().transfers.length === 1);
  P.list = [account('claude:aaaa', { tasks: [running('t1', 'claude:aaaa', now)] }), account('claude:bbbb')];
  P.ctx!.onChange();
  await engine.dispatch({ type: 'transfer.confirm', transferId: engine.getState().transfers[0].id });
  const s = engine.getState();
  assert.equal(P.handoffs.length, 0);
  assert.equal(s.transfers[0].state, 'cancelled');
  assert.equal(s.transfers[0].detail, 'transfer.task_running');
  assert.ok(s.notices.some((n) => n.kind === 'error' && n.params?.error === 'transfer.task_running'));
  assert.ok(!s.notices.some((n) => n.text === 'notice.limit'), 'the ask notice is gone');
  await engine.stop();
});

test('a countdown that comes due on a running task is cancelled with transfer.task_running', async () => {
  const dir = tempDir('shift-r5-');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ transfer: { onLimit: 'auto', countdownSec: 20 } }));
  let now = Date.UTC(2026, 11, 5, 14, 0, 0);
  const P = fake('claude', [account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', now - MIN)] }), account('claude:bbbb')]);
  const engine = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(P)], tickMs: 10 });
  await engine.start();
  await until(() => engine.getState().transfers.length === 1);
  P.list = [account('claude:aaaa', { tasks: [running('t1', 'claude:aaaa', now)] }), account('claude:bbbb')];
  P.ctx!.onChange();
  now += 21_000;
  await until(() => engine.getState().transfers[0].state === 'cancelled');
  const s = engine.getState();
  assert.equal(s.transfers[0].detail, 'transfer.task_running');
  assert.equal(P.handoffs.length, 0);
  const n = s.notices.find((x) => x.kind === 'error')!;
  assert.deepEqual([n.text, n.params?.detail], ['notice.transfer_failed', 'transfer.task_running']);
  assert.ok(!s.notices.some((x) => x.kind === 'transfer'), 'the countdown notice is gone');
  await engine.stop();
});

test('limit stop: the continue prompt; idle move: none; Codex: neutral brief prompt', async () => {
  const dir = tempDir('shift-r5-');
  const transcript = path.join(dir, 't.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', timestamp: '2026-12-05T10:00:00Z', message: { content: 'Please build the thing.' } }) + '\n');
  let now = Date.UTC(2026, 11, 5, 14, 0, 0);
  const C = fake('claude', [account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', now - 3 * 3600_000), task('t2', 'claude:aaaa', { lastActivityAt: now - 3600_000 }), task('t3', 'claude:aaaa', { lastActivityAt: now - 3600_000 })] }), account('claude:bbbb')]);
  C.transcriptPath = () => transcript;
  const X = fake('codex', [account('codex:main')]);
  const engine = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(C), spec(X)], tickMs: 10 });
  await engine.start();
  await engine.dispatch({ type: 'transfer.request', taskId: 't1', toAccountId: 'claude:bbbb' });
  await until(() => C.handoffs.length === 1);
  assert.equal(C.handoffs[0].req.continuePrompt, DEFAULT_CONTINUE_PROMPT);
  await until(() => engine.getState().transfers.some((t) => t.taskId === 't1' && t.state === 'awaiting_user'));
  assert.equal(engine.getState().transfers.find((t) => t.taskId === 't1')!.prompt, DEFAULT_CONTINUE_PROMPT);
  await engine.dispatch({ type: 'transfer.request', taskId: 't2', toAccountId: 'claude:bbbb' });
  await until(() => C.handoffs.length === 2);
  assert.equal(C.handoffs[1].req.continuePrompt, '');
  await engine.dispatch({ type: 'transfer.request', taskId: 't3', toAccountId: 'codex:main' });
  await until(() => X.handoffs.length === 1);
  const p = X.handoffs[0].req.continuePrompt;
  assert.ok(p.includes(X.handoffs[0].req.briefPath!), 'points at the brief');
  assert.ok(!p.includes(DEFAULT_CONTINUE_PROMPT) && !/המשך/.test(p), 'no continue wording');
  assert.ok(/לחכות להוראות/.test(p));
  assert.ok(!/[\u2013\u2014]/.test(p));
  await engine.stop();
});

test('a terminal hand-over is done (transfer.opened_terminal) 10 s after the window opened; later updates are ignored', async () => {
  const dir = tempDir('shift-r5-');
  let now = Date.UTC(2026, 11, 5, 14, 0, 0);
  const P = fake('claude', [account('claude:aaaa', { tasks: [task('t1', 'claude:aaaa'), task('t2', 'claude:aaaa')] }), account('claude:bbbb')]);
  P.result = { state: 'running', detail: null };
  const engine = createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), providers: [spec(P)], tickMs: 10 });
  await engine.start();
  await engine.dispatch({ type: 'transfer.request', taskId: 't1', toAccountId: 'claude:bbbb', method: 'claude_cli' });
  await until(() => engine.getState().transfers[0]?.state === 'running');
  const id1 = engine.getState().transfers[0].id;
  now += OPENED_DONE_MS - 1000;
  await sleep(50);
  assert.equal(engine.getState().transfers.find((t) => t.id === id1)!.state, 'running');
  now += 1000;
  await until(() => engine.getState().transfers.find((t) => t.id === id1)!.state === 'done');
  assert.equal(engine.getState().transfers.find((t) => t.id === id1)!.detail, 'transfer.opened_terminal');
  // the window is closed with X much later: still done, no error notice
  P.ctx!.onHandoffUpdate!(id1, 'failed', 'transfer.exit_failed');
  await sleep(30);
  assert.equal(engine.getState().transfers.find((t) => t.id === id1)!.state, 'done');
  assert.equal(engine.getState().notices.filter((n) => n.kind === 'error').length, 0);

  // a non-zero exit inside the 10 s stays failed
  await engine.dispatch({ type: 'transfer.request', taskId: 't2', toAccountId: 'claude:bbbb', method: 'claude_cli' });
  await until(() => engine.getState().transfers.some((t) => t.taskId === 't2' && t.state === 'running'));
  const id2 = engine.getState().transfers.find((t) => t.taskId === 't2')!.id;
  P.ctx!.onHandoffUpdate!(id2, 'failed', 'transfer.exit_failed');
  now += OPENED_DONE_MS * 2;
  await sleep(50);
  const t2 = engine.getState().transfers.find((t) => t.id === id2)!;
  assert.deepEqual([t2.state, t2.detail], ['failed', 'transfer.exit_failed']);
  await engine.stop();
});

test('receiveMethod: what a move would use now; null for hidden, pending and unready accounts', async () => {
  const dir = tempDir('shift-r5-');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ accounts: { 'claude:hhhh': { hidden: true } } }));
  const P = fake('claude', [
    account('claude:aaaa'),
    account('claude:bbbb', { surfaces: claudeSurfaces(false, true) }),
    account('claude:cccc', { surfaces: claudeSurfaces(false, false) }),
    account('claude:hhhh'),
    account('claude:new-AIShift3', { pending: true }),
  ]);
  const X = fake('codex', [account('codex:main')]);
  const engine = createEngine({ dataDir: dir, env: {}, launcher: createRecordingLauncher(), providers: [spec(P), spec(X), { id: 'codex', create: () => { throw new Error('x'); } }] });
  await engine.start();
  const rm = Object.fromEntries(engine.getState().accounts.map((a) => [a.id, a.receiveMethod]));
  assert.deepEqual(rm, { 'claude:aaaa': 'claude_desktop', 'claude:bbbb': 'claude_cli', 'claude:cccc': null, 'claude:hhhh': null, 'claude:new-AIShift3': null, 'codex:main': 'codex_brief', 'codex:unavailable': null });
  await engine.dispatch({ type: 'settings.patch', patch: { transfer: { claudeMethod: 'claude_cli' } } });
  assert.equal(engine.getState().accounts.find((a) => a.id === 'claude:aaaa')!.receiveMethod, 'claude_cli');
  await engine.stop();
});

test('prompt helpers: isLimitMove and the neutral variants (he / en, no dashes)', () => {
  assert.equal(isLimitMove({ status: 'limit_stopped', limit: null }), true);
  assert.equal(isLimitMove({ status: 'moved', limit: { at: 1 } }), true);
  assert.equal(isLimitMove({ status: 'moved', limit: null }), false);
  assert.equal(isLimitMove({ status: 'idle', limit: null }), false);
  assert.equal(isLimitMove({ status: 'running', limit: { at: 1 } }), false);
  for (const lang of ['he', 'en'] as const) {
    const n = briefNeutralPrompt('C:\\x\\b.md', lang, 'claude');
    assert.ok(n.includes('C:\\x\\b.md'));
    assert.ok(!/[\u2013\u2014]/.test(n));
    assert.ok(!/continue/i.test(n) && !/המשך|להמשיך/.test(n));
    const c = codexHandoffPrompt('C:\\x\\b.md', 'C:\\w', false, lang, 'claude');
    assert.ok(c.includes('C:\\w') && !/continue/i.test(c) && !/המשך|להמשיך/.test(c) && !/[\u2013\u2014]/.test(c));
    assert.ok(/continue|להמשיך/.test(codexHandoffPrompt('C:\\x\\b.md', null, true, lang, 'claude')));
  }
});
