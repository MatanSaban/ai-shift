// Marking conversations, the awaiting card, a toast stack that fits the screen.
// What can be marked, and what the marks do: test/ui/auto-continue.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AppState, TransferInfo } from '../../src/shared/contract.ts';
import { accountBlocked, groupAwaiting, toastsMaxHeight, toggleMarked } from '../../src/renderer/format.ts';
import { deriveToasts, groupKey } from '../../src/renderer/toastList.ts';
import { createMockEngine } from '../../src/mock/mockEngine.ts';
import { ACC_A, buildScenario, FROZEN_NOW } from '../../src/mock/scenarios.ts';

const handoffs = (): AppState => buildScenario('handoffs', FROZEN_NOW);

test('selection: toggle keeps order and no duplicates', () => {
  let m = toggleMarked([], 'one', true);
  m = toggleMarked(m, 'two', true);
  m = toggleMarked(m, 'two', true);
  assert.deepEqual(m, ['one', 'two']);
  assert.deepEqual(toggleMarked(m, 'one', false), ['two']);
});

test('accountBlocked: exhausted, or blockedUntil still ahead', () => {
  const s = buildScenario('normal', FROZEN_NOW);
  const a = { ...s.accounts.find((x) => x.id === ACC_A)! };
  assert.equal(accountBlocked(a, FROZEN_NOW), false);
  assert.equal(accountBlocked({ ...a, health: 'exhausted' }, FROZEN_NOW), true);
  assert.equal(accountBlocked({ ...a, blockedUntil: FROZEN_NOW + 1000 }, FROZEN_NOW), true);
  assert.equal(accountBlocked({ ...a, blockedUntil: FROZEN_NOW - 1000 }, FROZEN_NOW), false);
});

test('awaiting hand-overs: two or more to one account become ONE card; a single one stays a toast', () => {
  const s = handoffs();
  const groups = groupAwaiting(s.transfers);
  assert.deepEqual(groups.map((g) => [g.to, g.transfers.length]), [[ACC_A, 6]]);
  const toasts = deriveToasts(s, new Set());
  const card = toasts.filter((x) => x.kind === 'awaiting_group');
  assert.equal(card.length, 1);
  assert.equal(toasts.filter((x) => x.kind === 'awaiting' || x.kind === 'transfer').length, 0, 'no stack of single toasts, no stray awaiting notices');
  const c = card[0] as Extract<(typeof toasts)[number], { kind: 'awaiting_group' }>;
  assert.equal(c.notices.length, 6, 'the six awaiting notices belong to the card');
  assert.equal(c.key, groupKey(ACC_A, c.transfers));
  // closed card stays closed; a new member shows it again (new key)
  assert.equal(deriveToasts(s, new Set([c.key])).filter((x) => x.kind === 'awaiting_group').length, 0);
  const extra: TransferInfo = { ...c.transfers[0], id: 'tr-new', taskId: 'zzzz' };
  const s2 = { ...s, transfers: [...s.transfers, extra] };
  assert.equal(deriveToasts(s2, new Set([c.key])).filter((x) => x.kind === 'awaiting_group').length, 1);
  // one left: a normal awaiting toast again
  const one = { ...s, transfers: s.transfers.map((t, i) => (i === 0 ? t : { ...t, state: 'done' as const })) };
  const t1 = deriveToasts(one, new Set());
  assert.equal(t1.filter((x) => x.kind === 'awaiting').length, 1);
  assert.equal(t1.filter((x) => x.kind === 'awaiting_group').length, 0);
});

test('toast stack height cap: work area minus the bar (and an open panel)', () => {
  assert.equal(toastsMaxHeight(1032, false), 1032 - 64 - 12);
  assert.equal(toastsMaxHeight(1032, true), 1032 - 64 - 468 - 12);
  assert.equal(toastsMaxHeight(400, true), 140, 'never below a usable minimum');
});

test('mock: dismissing an awaiting notice settles the hand-over', async () => {
  const e = createMockEngine('handoffs', { frozen: true });
  const aw = e.getState().notices.find((x) => x.id.startsWith('awaiting:'))!;
  await e.dispatch({ type: 'notice.dismiss', id: aw.id });
  const tr = e.getState().transfers.find((t) => t.id === aw.params?.transferId)!;
  assert.deepEqual([tr.state, tr.detail], ['done', 'transfer.opened_app']);
  await e.stop();
});
