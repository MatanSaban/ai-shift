// One conversation id under two accounts. Lookups take the account, notices name
// their source (params.accountId), the move request carries fromAccountId; texts in both languages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AppState, TransferInfo } from '../../src/shared/contract.ts';
import { aboutTransfer, findTask, noticeSource } from '../../src/renderer/format.ts';
import { dictionaries } from '../../src/renderer/i18n.ts';
import { createMockEngine } from '../../src/mock/mockEngine.ts';
import { ACC_A, ACC_B, buildScenario, FROZEN_NOW } from '../../src/mock/scenarios.ts';

type Notice = AppState['notices'][number];

/** The scenario with A's first task also listed under B (the hand-over target), under another title. */
function twoCopies(): { s: AppState; id: string } {
  const s = buildScenario('normal', FROZEN_NOW);
  const a = s.accounts.find((x) => x.id === ACC_A)!;
  const b = s.accounts.find((x) => x.id === ACC_B)!;
  const orig = a.tasks[0];
  b.tasks = [{ ...orig, accountId: ACC_B, title: 'copy in B', status: 'idle', limit: null, transfer: null }, ...b.tasks];
  return { s, id: orig.id };
}

test('findTask: the given account first, the first holder without one (older notices)', () => {
  const { s, id } = twoCopies();
  assert.equal(findTask(s, id, ACC_B)!.accountId, ACC_B);
  assert.equal(findTask(s, id, ACC_A)!.accountId, ACC_A);
  assert.equal(findTask(s, id)!.accountId, ACC_A);
  assert.equal(findTask(s, id, 'claude:nothere')!.accountId, ACC_A, 'unknown account: falls back');
  assert.equal(findTask(s, null, ACC_A), null);
});

test('notices match a transfer by transferId, else by task AND source account', () => {
  const tr = (id: string, from: string): TransferInfo => ({ id, taskId: 'x', fromAccountId: from, toAccountId: 'z', method: 'claude_desktop', state: 'awaiting_user', trigger: 'limit', startsAt: null, updatedAt: 0, detail: null });
  const n = (params: Notice['params']): Notice => ({ id: 'n', kind: 'transfer', text: 'notice.transfer_awaiting', taskId: 'x', at: 0, params });
  const fromA = tr('t1', ACC_A);
  const fromB = tr('t2', ACC_B);
  assert.equal(noticeSource(n({ accountId: ACC_B })), ACC_B);
  assert.equal(noticeSource(n({})), null);
  // named transfer
  assert.equal(aboutTransfer(n({ transferId: 't1', accountId: ACC_A }), fromA, true), true);
  assert.equal(aboutTransfer(n({ transferId: 't1', accountId: ACC_A }), fromB, true), false);
  // same task, other source: not the same thing
  assert.equal(aboutTransfer(n({ accountId: ACC_A }), fromB, false), false);
  assert.equal(aboutTransfer(n({ accountId: ACC_B }), fromB, false), true);
  // a limit notice of another (pending) transfer of the same copy still counts as the same task when not strict
  assert.equal(aboutTransfer(n({ transferId: 'other', accountId: ACC_A }), fromA, false), true);
  assert.equal(aboutTransfer(n({ transferId: 'other', accountId: ACC_B }), fromA, false), false);
  // notices of older engines (no accountId): any source, as before
  assert.equal(aboutTransfer(n({}), fromB, false), true);
});

test('mock engine: transfer.request uses fromAccountId when the same id is under two accounts', async () => {
  const e = createMockEngine('normal', { terminalDoneMs: 20, connectAfterMs: 0 });
  const s = e.getState();
  const a = s.accounts.find((x) => x.id === ACC_A)!;
  const idle = a.tasks.find((t) => t.status !== 'running')!;
  const b = s.accounts.find((x) => x.id === ACC_B)!;
  b.tasks.unshift({ ...idle, accountId: ACC_B, transfer: null });
  await e.dispatch({ type: 'transfer.request', taskId: idle.id, toAccountId: ACC_A, fromAccountId: ACC_B });
  const tr = e.getState().transfers.find((t) => t.taskId === idle.id)!;
  assert.equal(tr.fromAccountId, ACC_B);
  await e.stop();
});

test('the texts of where a moved conversation continues, in both languages, no em or en dashes', () => {
  const d = dictionaries();
  for (const k of ['transfer.opened_app', 'transfer.taken_over', 'transfer.source_ambiguous']) {
    for (const lang of ['he', 'en'] as const) {
      assert.ok(d[lang][k], `${lang} ${k}`);
      assert.ok(!/[–—]/.test(d[lang][k]), `${lang} ${k}`);
    }
  }
});
