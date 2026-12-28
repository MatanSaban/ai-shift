import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountState, HandoffRequest, Provider, ProviderId } from '../../../src/shared/contract.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { account, createEngine, task } from './helpers.ts';
import { tempDir } from './tmp.ts';
import { needsConnect, moveTargets } from '../../../src/renderer/format.ts';

const pause = () => new Promise(r => setTimeout(r, 15));
async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) { if (Date.now() > deadline) throw new Error('condition timed out'); await pause(); }
}
function fake(id: ProviderId, accounts: AccountState[]) {
  const received: HandoffRequest[] = [];
  const p: Provider = {
    id, async start() {}, async stop() {}, accounts: () => accounts, async refresh() {}, transcriptPath: () => null,
    async receiveHandoff(_to, req) { received.push(req); return { state: 'awaiting_user', detail: 'handoff.codex_prefilled', prompt: req.continuePrompt }; },
    async openAccount() {}, async openTask() {}, async connectSeat() {},
    async addAccount() { throw new Error('disabled'); }, async removeAccount() {},
  };
  return { p, received };
}
function setup() {
  const dir = tempDir('shift-codex-integration-');
  const source = account('claude:a', { tasks: ['one', 'two', 'three'].map(id => task(id, 'claude:a')) });
  const claude = fake('claude', [source, account('claude:b')]);
  const codex = fake('codex', [account('codex:main')]);
  let now = Date.parse('2026-12-07T12:00:00Z');
  const make = () => createEngine({ dataDir: dir, env: {}, now: () => now, launcher: createRecordingLauncher(), tickMs: 10,
    providers: [{ id: 'claude', create: () => claude.p }, { id: 'codex', create: () => codex.p }] });
  return { dir, claude, codex, make, advance: (ms: number) => { now += ms; } };
}

test('Codex drafts serialize, survive restart without timeout, and release only after acknowledgement', async (t) => {
  const s = setup(); let engine = s.make(); t.after(() => engine.stop());
  await engine.start();
  await engine.dispatch({ type: 'transfer.request', taskId: 'one', toAccountId: 'codex:main' });
  await until(() => engine.getState().transfers.some(tr => tr.state === 'awaiting_user'));
  await engine.dispatch({ type: 'transfer.request', taskId: 'two', toAccountId: 'codex:main' });
  await until(() => engine.getState().transfers.some(tr => tr.detail === 'transfer.codex_queued'));
  assert.equal(s.codex.received.length, 1);
  await engine.stop(); s.advance(40 * 60_000); engine = s.make(); await engine.start();
  for (let n = 0; n < 6; n++) await pause();
  assert.equal(s.codex.received.length, 1, 'an unsubmitted draft remains protected after 40 min and restart');
  const first = engine.getState().transfers.find(tr => tr.taskId === 'one')!;
  await engine.dispatch({ type: 'notice.dismiss', id: `awaiting:${first.id}` });
  await until(() => s.codex.received.length === 2);
  assert.equal(s.codex.received[1].task.id, 'two');
  await engine.dispatch({ type: 'transfer.request', taskId: 'three', toAccountId: 'claude:b' });
  await until(() => s.claude.received.length === 1);
  assert.equal(s.codex.received.length, 2, 'another destination remains usable');
});

test('a queued handoff can be cancelled without launching it', async (t) => {
  const s = setup(), e = s.make(); t.after(() => e.stop()); await e.start();
  await e.dispatch({ type: 'transfer.request', taskId: 'one', toAccountId: 'codex:main' });
  await until(() => s.codex.received.length === 1);
  await e.dispatch({ type: 'transfer.request', taskId: 'two', toAccountId: 'codex:main' });
  const second = e.getState().transfers.find(tr => tr.taskId === 'two')!;
  await e.dispatch({ type: 'transfer.cancel', transferId: second.id });
  const first = e.getState().transfers.find(tr => tr.taskId === 'one')!;
  await e.dispatch({ type: 'notice.dismiss', id: `awaiting:${first.id}` });
  for (let n = 0; n < 5; n++) await pause();
  assert.equal(s.codex.received.length, 1);
});

test('Codex to Claude uses a normalized brief and unavailable Work histories cannot be transferred', async (t) => {
  const s = setup(), local = task('local', 'codex:main'), work = task('work', 'codex:main', { transferable: false, note: 'codex.work_open_only' });
  s.codex.p.accounts = () => [account('codex:main', { tasks: [local, work] })];
  const transcript = path.join(s.dir, 'normalized.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', timestamp: '2026-12-07T11:00:00Z', message: { content: 'Finish the pending database migration' } }) + '\n');
  s.codex.p.prepareTranscript = async () => transcript;
  const e = s.make(); t.after(() => e.stop()); await e.start();
  await e.dispatch({ type: 'transfer.request', taskId: 'work', fromAccountId: 'codex:main', toAccountId: 'claude:b' });
  assert.equal(s.claude.received.length, 0);
  assert.deepEqual(moveTargets(e.getState(), work), []);
  await e.dispatch({ type: 'transfer.request', taskId: 'local', fromAccountId: 'codex:main', toAccountId: 'claude:b' });
  await until(() => s.claude.received.length === 1);
  const req = s.claude.received[0];
  assert.ok(req.briefPath); assert.ok(req.continuePrompt.includes(req.briefPath!));
  const brief = fs.readFileSync(req.briefPath!, 'utf8');
  assert.match(brief, /from Codex/); assert.match(brief, /pending database migration/);
  assert.equal(req.wake, undefined, 'a new cross-provider draft must not use the Claude resume hook');
});

test('Codex connect button stays available alongside old rollout usage', () => {
  const a = account('codex:main', { seat: { connected: false, detail: 'usage.needs_seat' }, usage: { windows: [], source: 'rollout', stale: true, note: 'usage.last_known', dataAt: 123 } });
  assert.equal(needsConnect(a), true);
  a.seat.connected = true; assert.equal(needsConnect(a), false);
});
