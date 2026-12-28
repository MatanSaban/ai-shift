// Adding and removing accounts in the engine: account.add / account.remove, replaces migration, hidden and
// pending accounts in the rules, the user's names everywhere. Fake providers, fresh temp dirs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AccountState, HandoffRequest, Provider, ProviderContext, ProviderId } from '../../../src/shared/contract.ts';
import { createEngine as createRealEngine, type ProviderSpec } from '../../../src/engine/index.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { account, createEngine, stopped, win } from './helpers.ts';

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
    await sleep(10);
  }
}

function tmp(t: { after(fn: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-r4core-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Fake extends Provider {
  list: AccountState[];
  handoffs: Array<{ to: string; req: HandoffRequest }>;
  ctx: ProviderContext | null;
  addImpl: () => Promise<string>;
  removed: string[];
  labels: Record<string, string>;
}

function fake(id: ProviderId, list: AccountState[]): Fake {
  const p: Fake = {
    id,
    list,
    handoffs: [],
    ctx: null,
    removed: [],
    labels: {},
    addImpl: async () => { throw new Error('account.add_failed'); },
    async start() {},
    async stop() {},
    accounts() { return p.list; },
    async refresh() {},
    transcriptPath() { return null; },
    async receiveHandoff(to, req) { p.handoffs.push({ to, req }); return { state: 'awaiting_user', detail: 'transfer.awaiting_takeover' }; },
    async connectSeat() {},
    async openAccount() {},
    async openTask() {},
    addAccount() { return p.addImpl(); },
    async removeAccount(aid) {
      const a = p.list.find((x) => x.id === aid);
      if (!a || !a.removable) throw new Error('account.not_removable');
      p.removed.push(aid);
      p.list = p.list.filter((x) => x.id !== aid);
    },
  };
  (p as unknown as { setAccountLabels(l: Record<string, string>): void }).setAccountLabels = (l) => { p.labels = l; };
  return p;
}

const spec = (p: Fake): ProviderSpec => ({ id: p.id, create: (ctx) => { p.ctx = ctx; return p; } });

function pendingAcc(id: string, label: string): AccountState {
  return account(id, { label, origin: 'added', pending: true, removable: true, health: 'unknown', usage: { windows: [], source: 'none', dataAt: null, stale: false, note: 'account.pending_claude' }, seat: { connected: false, detail: 'account.pending_claude' }, surfaces: [] });
}

test('account.add: provider record, trimmed name, order, activity, saved', async (t) => {
  const dir = tmp(t);
  const P = fake('claude', [account('claude:aaaa', { label: 'Claude' })]);
  P.addImpl = async () => { P.list = [...P.list, pendingAcc('claude:new-AIShift3', 'Claude · AIShift3')]; return 'claude:new-AIShift3'; };
  const X = fake('codex', [account('codex:main', { label: 'Codex' })]);
  const engine = createRealEngine({ dataDir: dir, env: {}, now: () => NOW, launcher: createRecordingLauncher(), providers: [spec(P), spec(X)], tickMs: 10 });
  await engine.start();
  await engine.dispatch({ type: 'settings.patch', patch: { transfer: { order: ['codex:main'] } } });
  await engine.dispatch({ type: 'account.add', provider: 'claude', label: '   Home   PC ' });
  const s = engine.getState();
  const a = s.accounts.find((x) => x.id === 'claude:new-AIShift3')!;
  assert.deepEqual([a.label, a.defaultLabel, a.pending, a.origin, a.removable, a.health, a.tasks.length], ['Home PC', 'Claude · AIShift3', true, 'added', true, 'unknown', 0]);
  assert.deepEqual(s.settings.accounts['claude:new-AIShift3'], { label: 'Home PC', enabled: true, hidden: false, target: false });
  assert.deepEqual(s.settings.transfer.order, ['codex:main', 'claude:new-AIShift3']);
  assert.ok(s.activity.some((e) => e.text === 'activity.account_added' && e.params?.account === 'Home PC' && e.accountId === 'claude:new-AIShift3'));
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.equal(onDisk.accounts['claude:new-AIShift3'].label, 'Home PC');
  // no name given: the entry exists with label null and the default name shows
  P.addImpl = async () => { P.list = [...P.list, pendingAcc('claude:new-AIShift4', 'Claude · AIShift4')]; return 'claude:new-AIShift4'; };
  await engine.dispatch({ type: 'account.add', provider: 'claude', label: null });
  const s2 = engine.getState();
  assert.equal(s2.accounts.find((x) => x.id === 'claude:new-AIShift4')!.label, 'Claude · AIShift4');
  assert.deepEqual(s2.settings.accounts['claude:new-AIShift4'], { label: null, enabled: true, hidden: false, target: false });
  assert.ok(s2.activity.some((e) => e.text === 'activity.account_added' && e.params?.account === 'Claude · AIShift4'));
  await engine.stop();
});

test('account.add failures reach the UI as an error notice whose error is a key', async (t) => {
  const dir = tmp(t);
  const P = fake('claude', [account('claude:aaaa')]);
  const engine = createRealEngine({ dataDir: dir, env: {}, now: () => NOW, launcher: createRecordingLauncher(), providers: [spec(P), { id: 'codex', create: () => { throw new Error('codex broken'); } }], tickMs: 10 });
  await engine.start();
  P.addImpl = async () => { throw new Error('account.claude_app_missing'); };
  await engine.dispatch({ type: 'account.add', provider: 'claude', label: 'x' });
  P.addImpl = async () => { throw new Error('EPERM: something raw C:\\path'); };
  await engine.dispatch({ type: 'account.add', provider: 'claude', label: 'x' });
  await engine.dispatch({ type: 'account.add', provider: 'codex', label: null }); // provider failed to start
  const errs = engine.getState().notices.filter((n) => n.kind === 'error');
  assert.deepEqual(errs.map((n) => [n.text, n.params?.action, n.params?.error]), [
    ['notice.action_failed', 'account.add', 'account.claude_app_missing'],
    ['notice.action_failed', 'account.add', 'account.add_failed'],
    ['notice.action_failed', 'account.add', 'account.add_failed'],
  ]);
  assert.deepEqual(Object.keys(engine.getState().settings.accounts), [], 'nothing stored on failure');
  await engine.stop();
});

test('account.remove: not removable, busy while a transfer runs, then removed from settings and order', async (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
    accounts: { 'claude:new-AIShift3': { label: 'Spare', enabled: true, target: true } },
    transfer: { order: ['claude:new-AIShift3', 'claude:bbbb'] },
  }));
  const P = fake('claude', [
    account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', NOW - 2 * MIN)] }),
    account('claude:bbbb'),
    { ...account('claude:new-AIShift3', { label: 'Claude · AIShift3' }), removable: true },
  ]);
  const engine = createEngine({ dataDir: dir, env: {}, now: () => NOW, launcher: createRecordingLauncher(), providers: [spec(P)], tickMs: 10 });
  await engine.start();
  await engine.dispatch({ type: 'account.remove', accountId: 'claude:aaaa' });
  // the limit stop of t1 created a pending ask transfer to the first account in order (AIShift3)
  await until(() => engine.getState().transfers.length === 1);
  assert.equal(engine.getState().transfers[0].toAccountId, 'claude:new-AIShift3');
  await engine.dispatch({ type: 'account.remove', accountId: 'claude:new-AIShift3' });
  let errs = engine.getState().notices.filter((n) => n.kind === 'error').map((n) => n.params?.error);
  assert.deepEqual(errs, ['account.not_removable', 'account.remove_busy']);
  assert.deepEqual(P.removed, []);
  await engine.dispatch({ type: 'transfer.cancel', transferId: engine.getState().transfers[0].id });
  await engine.dispatch({ type: 'account.remove', accountId: 'claude:new-AIShift3' });
  const s = engine.getState();
  assert.deepEqual(P.removed, ['claude:new-AIShift3']);
  assert.equal(s.settings.accounts['claude:new-AIShift3'], undefined);
  assert.deepEqual(s.settings.transfer.order, ['claude:bbbb']);
  assert.ok(s.activity.some((e) => e.text === 'activity.account_removed' && e.params?.account === 'Spare'));
  assert.equal(s.accounts.some((a) => a.id === 'claude:new-AIShift3'), false);
  errs = s.notices.filter((n) => n.kind === 'error').map((n) => n.params?.error);
  assert.equal(errs.length, 2, 'the successful removal raised no error');
  await engine.stop();
});

test('replaces: the placeholder\'s settings entry and order slot move to the real id, idempotent across restarts', async (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
    accounts: { 'claude:new-AIShift3': { label: 'Laptop', enabled: false, hidden: true }, 'claude:new-AIShift4': { label: 'Old', enabled: true } , 'claude:dddd': { label: 'Mine', enabled: true } },
    transfer: { order: ['codex:main', 'claude:new-AIShift3', 'claude:aaaa', 'claude:new-AIShift4', 'claude:dddd'] },
  }));
  const real = (id: string, replaces: string) => ({ ...account(id, { label: 'Claude · AIShiftX' }), origin: 'added' as const, replaces });
  const mk = () => fake('claude', [account('claude:aaaa'), real('claude:cccc', 'claude:new-AIShift3'), real('claude:dddd', 'claude:new-AIShift4')]);
  const e1 = createRealEngine({ dataDir: dir, env: {}, now: () => NOW, launcher: createRecordingLauncher(), providers: [spec(mk())], tickMs: 10 });
  await e1.start();
  const s = e1.getState();
  assert.deepEqual(s.settings.accounts['claude:cccc'], { label: 'Laptop', enabled: false, hidden: true, target: false });
  assert.equal(s.accounts.find((a) => a.id === 'claude:cccc')!.label, 'Laptop');
  assert.deepEqual(s.settings.accounts['claude:dddd'], { label: 'Mine', enabled: true, hidden: false, target: false }, 'an existing entry of the new id wins');
  assert.equal(s.settings.accounts['claude:new-AIShift3'], undefined);
  assert.equal(s.settings.accounts['claude:new-AIShift4'], undefined);
  assert.deepEqual(s.settings.transfer.order, ['codex:main', 'claude:cccc', 'claude:aaaa', 'claude:dddd']);
  await e1.stop();
  const disk1 = fs.readFileSync(path.join(dir, 'settings.json'), 'utf8');
  const e2 = createRealEngine({ dataDir: dir, env: {}, now: () => NOW, launcher: createRecordingLauncher(), providers: [spec(mk())], tickMs: 10 });
  await e2.start();
  assert.deepEqual(e2.getState().settings.transfer.order, ['codex:main', 'claude:cccc', 'claude:aaaa', 'claude:dddd']);
  await e2.stop();
  assert.equal(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), disk1, 'nothing changes the second time');
});

test('hidden source: no limit move, no notices, no threshold; still in state.accounts', async (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ accounts: { 'claude:aaaa': { hidden: true } }, transfer: { onLimit: 'auto', countdownSec: 0 } }));
  const P = fake('claude', [
    account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', NOW - MIN)], usage: { windows: [win('five_hour', 95, { kind: 'session', resetsAt: NOW + 3600_000 })], source: 'cli_usage', dataAt: NOW, stale: false, note: null } }),
    account('claude:bbbb'),
  ]);
  const engine = createEngine({ dataDir: dir, env: {}, now: () => NOW, launcher: createRecordingLauncher(), providers: [spec(P)], tickMs: 10 });
  await engine.start();
  await sleep(80);
  const s = engine.getState();
  assert.equal(s.transfers.length, 0);
  assert.equal(P.handoffs.length, 0);
  assert.deepEqual(s.notices, []);
  assert.ok(!s.activity.some((e) => e.text === 'activity.limit'));
  assert.ok(s.accounts.some((a) => a.id === 'claude:aaaa'), 'Settings can still list it');
  // un-hiding brings the rules back
  await engine.dispatch({ type: 'settings.patch', patch: { accounts: { 'claude:aaaa': { hidden: false } } } });
  await until(() => P.handoffs.length === 1);
  await engine.stop();
});

test('hidden and pending accounts are never a target; transfer.request to them fails with transfer.target_unavailable', async (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ accounts: { 'claude:bbbb': { hidden: true } }, transfer: { order: ['claude:new-AIShift3', 'claude:bbbb', 'claude:cccc'] } }));
  const P = fake('claude', [
    account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', NOW - MIN), stopped('t2', 'claude:aaaa', NOW - 2 * 3600_000)] }),
    account('claude:bbbb'),
    { ...pendingAcc('claude:new-AIShift3', 'Claude · AIShift3'), surfaces: [{ kind: 'claude_desktop', ready: true, detail: null }] },
    account('claude:cccc'),
  ]);
  const engine = createEngine({ dataDir: dir, env: {}, now: () => NOW, launcher: createRecordingLauncher(), providers: [spec(P)], tickMs: 10 });
  await engine.start();
  await until(() => engine.getState().transfers.length === 1);
  assert.equal(engine.getState().transfers[0].toAccountId, 'claude:cccc', 'pending AIShift3 and hidden bbbb skipped');
  await engine.dispatch({ type: 'transfer.request', taskId: 't2', toAccountId: 'claude:bbbb' });
  await engine.dispatch({ type: 'transfer.request', taskId: 't2', toAccountId: 'claude:new-AIShift3' });
  const errs = engine.getState().notices.filter((n) => n.kind === 'error');
  assert.deepEqual(errs.map((n) => [n.params?.action, n.params?.error]), [['transfer.request', 'transfer.target_unavailable'], ['transfer.request', 'transfer.target_unavailable']]);
  assert.equal(engine.getState().transfers.length, 1);
  assert.equal(P.handoffs.length, 0);
  await engine.stop();
});

test('a planned limit target that became hidden is chosen again at run time, and the user is asked about the new one', async (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ transfer: { order: ['claude:bbbb', 'claude:cccc'] } }));
  const P = fake('claude', [account('claude:aaaa', { tasks: [stopped('t1', 'claude:aaaa', NOW - MIN)] }), account('claude:bbbb'), account('claude:cccc')]);
  const engine = createEngine({ dataDir: dir, env: {}, now: () => NOW, launcher: createRecordingLauncher(), providers: [spec(P)], tickMs: 10 });
  await engine.start();
  await until(() => engine.getState().transfers.length === 1);
  assert.equal(engine.getState().transfers[0].toAccountId, 'claude:bbbb');
  await engine.dispatch({ type: 'settings.patch', patch: { accounts: { 'claude:bbbb': { hidden: true } } } });
  const first = engine.getState().notices.find((n) => n.text === 'notice.limit')!;
  await engine.dispatch({ type: 'transfer.confirm', transferId: engine.getState().transfers[0].id });
  assert.equal(P.handoffs.length, 0, 'the yes was for the other account');
  const tr = engine.getState().transfers[0];
  assert.deepEqual([tr.state, tr.toAccountId, tr.startsAt], ['pending', 'claude:cccc', null]);
  const again = engine.getState().notices.filter((n) => n.text === 'notice.limit');
  assert.deepEqual(again.map((n) => [n.params?.to, n.params?.transferId]), [['claude:cccc', tr.id]]);
  assert.notEqual(again[0].id, first.id, 'the page keeps an answered card hidden by its id');
  await engine.dispatch({ type: 'transfer.confirm', transferId: tr.id });
  assert.deepEqual(P.handoffs.map((h) => h.to), ['claude:cccc']);
  await engine.stop();
});

test('the user\'s names reach notices, activity, the brief and the provider', async (t) => {
  const dir = tmp(t);
  const transcript = path.join(dir, 't.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', timestamp: '2026-12-05T10:00:00Z', message: { content: 'Please build the thing.' } }) + '\n');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ accounts: { 'claude:aaaa': { label: 'Work' }, 'claude:bbbb': { label: 'Home' } } }));
  const P = fake('claude', [account('claude:aaaa', { label: 'Claude', tasks: [stopped('t1', 'claude:aaaa', NOW - MIN), stopped('t2', 'claude:aaaa', NOW - 3 * 3600_000)] }), account('claude:bbbb', { label: 'Claude · Second' })]);
  P.transcriptPath = () => transcript;
  const X = fake('codex', [account('codex:main', { label: 'Codex' })]);
  const engine = createEngine({ dataDir: dir, env: {}, now: () => NOW, launcher: createRecordingLauncher(), providers: [spec(P), spec(X)], tickMs: 10 });
  await engine.start();
  await until(() => engine.getState().notices.some((n) => n.text === 'notice.limit'));
  const ask = engine.getState().notices.find((n) => n.text === 'notice.limit')!;
  assert.deepEqual([ask.params?.account, ask.params?.to], ['Work', 'Home']);
  assert.ok(engine.getState().activity.some((e) => e.text === 'activity.limit' && e.params?.account === 'Work'));
  assert.deepEqual(P.labels, { 'claude:aaaa': 'Work', 'claude:bbbb': 'Home' });
  await engine.dispatch({ type: 'transfer.request', taskId: 't2', toAccountId: 'codex:main' });
  await until(() => X.handoffs.length === 1);
  assert.match(fs.readFileSync(X.handoffs[0].req.briefPath!, 'utf8'), /Work/);
  assert.ok(engine.getState().activity.some((e) => e.text === 'activity.transfer_manual' && e.params?.to === 'Codex'));
  await engine.stop();
});
