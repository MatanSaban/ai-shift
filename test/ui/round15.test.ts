// A waiting draft keeps its own card, a reminder brings the card back, its actions pass the whitelist and
// work in the mock, its texts exist in both languages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AppState } from '../../src/shared/contract.ts';
import { deriveToasts } from '../../src/renderer/toastList.ts';
import { dictionaries, makeT } from '../../src/renderer/i18n.ts';
import { validAction } from '../../src/main/actions.ts';
import { createMockEngine } from '../../src/mock/mockEngine.ts';
import { buildScenario, FROZEN_NOW } from '../../src/mock/scenarios.ts';

function withDraft(): { s: AppState; draftId: string } {
  const s = buildScenario('handoffs', FROZEN_NOW);
  const waiting = s.transfers.filter((x) => x.state === 'awaiting_user');
  assert.ok(waiting.length >= 3, 'the scenario has several hand-overs waiting for one account');
  waiting[0].draft = { behind: 2, auto: true };
  return { s, draftId: waiting[0].id };
}

test('a waiting draft is never folded into the group card; the other hand-overs still are', () => {
  const { s, draftId } = withDraft();
  const toasts = deriveToasts(s, new Set());
  const own = toasts.filter((x) => x.kind === 'awaiting' && x.transfer.id === draftId);
  assert.equal(own.length, 1);
  const group = toasts.find((x) => x.kind === 'awaiting_group');
  assert.ok(group && group.kind === 'awaiting_group');
  assert.ok(!group.transfers.some((x) => x.id === draftId));
});

test('a reminder gives the draft card a new key (it comes back even after it was hidden) and is not a toast of its own', () => {
  const { s, draftId } = withDraft();
  const tr = s.transfers.find((x) => x.id === draftId)!;
  const card = () => deriveToasts(s, hidden).find((x) => x.kind === 'awaiting' && x.transfer.id === draftId);
  const hidden = new Set<string>();
  const before = card()!.key;
  hidden.add(before);
  assert.equal(card(), undefined, 'hidden by the user');
  s.notices.push({ id: `remind:${draftId}`, kind: 'transfer', text: 'notice.draft_reminder', taskId: tr.taskId, at: FROZEN_NOW, params: { task: 'x', accountId: tr.fromAccountId, to: 'B', transferId: draftId, n: 2 } });
  const back = card();
  assert.ok(back && back.kind === 'awaiting');
  assert.notEqual(back.key, before);
  assert.equal(back.reminder?.id, `remind:${draftId}`);
  assert.notEqual(back.notice?.id, `remind:${draftId}`, 'the awaiting notice stays the card notice');
  assert.equal(deriveToasts(s, hidden).filter((x) => 'notice' in x && x.notice?.id === `remind:${draftId}` && x.kind !== 'awaiting').length, 0);
});

test('the new actions pass the IPC whitelist; the mock settles (sent) or cancels (skip) a waiting hand-over', async () => {
  assert.ok(validAction({ type: 'transfer.sent', transferId: 'tr_1' }));
  assert.ok(validAction({ type: 'transfer.skip', transferId: 'tr_1' }));
  const e = createMockEngine('handoffs', { frozen: true });
  const [a, b] = e.getState().transfers.filter((x) => x.state === 'awaiting_user');
  await e.dispatch({ type: 'transfer.sent', transferId: a.id });
  await e.dispatch({ type: 'transfer.skip', transferId: b.id });
  const st = e.getState();
  assert.deepEqual([st.transfers.find((x) => x.id === a.id)?.state, st.transfers.find((x) => x.id === b.id)?.state], ['done', 'cancelled']);
  assert.ok(!st.notices.some((n) => n.params?.transferId === a.id || n.params?.transferId === b.id));
  await e.stop();
});

test('the texts of a waiting draft in both languages, plain hyphens only; the primary draft button says "שלחתי"', () => {
  const d = dictionaries();
  const keys = Object.keys(d.he).filter((k) => /^draft\./.test(k) || ['handoff.draft_sent', 'notice.draft_reminder', 'transfer.queue_stale', 'transfer.draft_skipped', 'activity.draft_sent', 'activity.draft_skipped', 'activity.queue_stale'].includes(k));
  assert.ok(keys.length >= 14, String(keys.length));
  for (const k of keys) {
    for (const lang of ['he', 'en'] as const) {
      assert.ok(d[lang][k], `${lang} ${k}`);
      assert.ok(!/[–—]/.test(d[lang][k]), `${lang} ${k}`);
    }
  }
  assert.equal(makeT('he')('handoff.draft_sent'), 'שלחתי');
  assert.equal(makeT('he')('draft.skip'), 'דילוג');
});

test('a queued move has no card of its own (the head card counts it), and its countdown notice is not shown loose', () => {
  const s = buildScenario('handoffs', FROZEN_NOW);
  const head = s.transfers.find((x) => x.state === 'awaiting_user')!;
  head.draft = { behind: 1, auto: true };
  const queued = { ...head, id: 'tr_queued', taskId: 'queued-task', state: 'countdown' as const, startsAt: FROZEN_NOW - 1000, detail: 'transfer.codex_queued', draft: null };
  s.transfers.push(queued);
  s.notices.push({ id: 'transfer:tr_queued', kind: 'transfer', text: 'notice.transfer_countdown', taskId: 'queued-task', at: FROZEN_NOW, params: { transferId: 'tr_queued', accountId: queued.fromAccountId } });
  const toasts = deriveToasts(s, new Set());
  assert.ok(!toasts.some((x) => ('transfer' in x && x.transfer.id === 'tr_queued') || ('notice' in x && x.notice?.id === 'transfer:tr_queued')));
  assert.ok(toasts.some((x) => x.kind === 'awaiting' && x.transfer.id === head.id));
});
