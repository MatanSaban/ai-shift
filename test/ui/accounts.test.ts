// More accounts, renaming, hidden / pending accounts, compact bar.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountConf, barFit, BAR_EDGE, moveTargets, peekWidth, renameValue, suggestAccountName, usageMode, visibleAccounts } from '../../src/renderer/format.ts';
import { dictionaries } from '../../src/renderer/i18n.ts';
import { createMockEngine } from '../../src/mock/mockEngine.ts';
import { validAction } from '../../src/main/actions.ts';
import { ACC_A, ACC_B, ACC_C, ACC_PENDING_CLAUDE, ACC_PENDING_CODEX, buildScenario, FROZEN_NOW } from '../../src/mock/scenarios.ts';

const now = FROZEN_NOW;

test('name suggestion: number follows the provider count, skips names in use', () => {
  const s = buildScenario('normal', now);
  assert.equal(suggestAccountName(s, 'claude'), 'Claude 3');
  assert.equal(suggestAccountName(s, 'codex'), 'Codex 2');
  const p = buildScenario('pending', now); // has "Claude 3" and "Codex 2" already
  assert.equal(suggestAccountName(p, 'claude'), 'Claude 4');
  assert.equal(suggestAccountName(p, 'codex'), 'Codex 3');
  // a user's name counts as taken too
  s.settings.accounts[ACC_A] = { label: 'Claude 3', enabled: true, hidden: false };
  assert.equal(suggestAccountName(s, 'claude'), 'Claude 4');
  assert.equal(suggestAccountName(buildScenario('empty', now), 'claude'), 'Claude 1');
});

test('rename value: trimmed, max 40, empty or automatic name -> null', () => {
  assert.equal(renameValue('  Side project  ', 'Claude 3'), 'Side project');
  assert.equal(renameValue('   ', 'Claude 3'), null);
  assert.equal(renameValue('Claude 3', 'Claude 3'), null);
  assert.equal(renameValue('x'.repeat(60), 'Claude 3')!.length, 40);
});

test('account settings entry: defaults for a missing entry and for entries of older versions', () => {
  const s = buildScenario('normal', now);
  s.settings.accounts = {};
  assert.deepEqual(accountConf(s.settings, ACC_A), { label: null, enabled: true, hidden: false, target: false });
  (s.settings.accounts as Record<string, unknown>)[ACC_B] = { label: 'B', enabled: false };
  assert.deepEqual(accountConf(s.settings, ACC_B), { label: 'B', enabled: false, hidden: false, target: false });
});

test('hidden accounts leave the bar / peek and the move menu, stay in the state', () => {
  const s = buildScenario('normal', now);
  s.settings.accounts[ACC_C] = { label: null, enabled: true, hidden: true };
  assert.deepEqual(visibleAccounts(s).map((a) => a.id), [ACC_A, ACC_B]);
  assert.equal(s.accounts.length, 3);
  const task = s.accounts.find((a) => a.id === ACC_A)!.tasks[0];
  assert.deepEqual(moveTargets(s, task).map((m) => m.account.id), [ACC_B]);
});

test('pending accounts show in the bar but are never a move target', () => {
  const s = buildScenario('pending', now);
  const ids = visibleAccounts(s).map((a) => a.id);
  assert.ok(ids.includes(ACC_PENDING_CLAUDE) && ids.includes(ACC_PENDING_CODEX));
  const pend = s.accounts.find((a) => a.id === ACC_PENDING_CLAUDE)!;
  assert.equal(usageMode(pend), 'pending');
  const task = s.accounts.find((a) => a.id === ACC_A)!.tasks[0];
  const targets = moveTargets(s, task).map((m) => m.account.id);
  assert.deepEqual(targets, [ACC_B, ACC_C]);
});

test('bar fit: full, then compact, then scrolling, with 24 DIP free on each side', () => {
  assert.equal(BAR_EDGE, 24);
  assert.equal(barFit(2048, 1400, 900), 'full');
  assert.equal(barFit(2048, 2000, 1200), 'full'); // exactly 2048 - 48
  assert.equal(barFit(2048, 2001, 1200), 'compact');
  assert.equal(barFit(1366, 1400, 1300), 'compact');
  assert.equal(barFit(1366, 1400, 1319), 'scroll');
  assert.equal(barFit(900, 1400, 1000), 'scroll');
});

test('peek grows moderately with the account count', () => {
  assert.equal(peekWidth(3), 180);
  assert.equal(peekWidth(5), 180);
  assert.equal(peekWidth(6), 200);
  assert.equal(peekWidth(20), 300);
});

test('the texts of adding, removing and naming accounts exist in both languages', () => {
  const d = dictionaries();
  const keys = ['activity.account_added', 'activity.account_removed', 'account.pending_claude', 'account.pending_codex', 'account.claude_app_missing', 'account.duplicate', 'account.not_removable', 'account.remove_busy', 'account.add_failed'];
  for (const k of keys) {
    assert.ok(d.he[k], `he ${k}`);
    assert.ok(d.en[k], `en ${k}`);
  }
});

test('mock engine: add -> pending at once, then connected (replaces), remove', async () => {
  const e = createMockEngine('normal', { connectAfterMs: 20 });
  await e.dispatch({ type: 'account.add', provider: 'codex', label: 'Codex · עבודה' });
  let s = e.getState();
  const added = s.accounts.find((a) => a.pending)!;
  assert.ok(added, 'pending account listed at once');
  assert.equal(added.provider, 'codex');
  assert.equal(added.origin, 'added');
  assert.equal(added.removable, true);
  assert.equal(added.defaultLabel, 'Codex 2');
  assert.equal(added.label, 'Codex · עבודה'); // the user's name, applied like the engine does
  assert.equal(added.seat.detail, 'account.pending_codex');
  assert.equal(s.activity[0].text, 'account_added');

  await new Promise((r) => setTimeout(r, 60));
  s = e.getState();
  assert.ok(!s.accounts.some((a) => a.id === added.id), 'placeholder replaced');
  const live = s.accounts.find((a) => a.replaces === added.id)!;
  assert.ok(live && !live.pending);
  assert.equal(live.label, 'Codex · עבודה', 'the settings entry moved to the new id');

  await e.dispatch({ type: 'account.remove', accountId: live.id });
  s = e.getState();
  assert.ok(!s.accounts.some((a) => a.id === live.id));
  assert.equal(s.settings.accounts[live.id], undefined);
  assert.equal(s.activity[0].text, 'account_removed');

  // a detected account cannot be removed: error notice, nothing removed
  await e.dispatch({ type: 'account.remove', accountId: ACC_A });
  s = e.getState();
  assert.ok(s.accounts.some((a) => a.id === ACC_A));
  assert.equal(s.notices[0].text, 'account.not_removable');
  await e.stop();
});

test('IPC whitelist: account.add / account.remove allowed with a sane shape', () => {
  assert.ok(validAction({ type: 'account.add', provider: 'claude', label: null }));
  assert.ok(validAction({ type: 'account.add', provider: 'codex', label: 'Codex 2' }));
  assert.ok(!validAction({ type: 'account.add', provider: 'gemini', label: null }));
  assert.ok(!validAction({ type: 'account.add', provider: 'claude', label: 'x'.repeat(61) }));
  assert.ok(validAction({ type: 'account.remove', accountId: 'codex:added-0001' }));
  assert.ok(!validAction({ type: 'account.remove', accountId: '' }));
  assert.ok(!validAction({ type: 'shell.run' }));
  assert.ok(!validAction(null));
  assert.ok(validAction({ type: 'refresh' }));
});

test('mock engine: frozen add stays pending; rename and hide go through settings.patch', async () => {
  const e = createMockEngine('normal', { frozen: true });
  await e.dispatch({ type: 'account.add', provider: 'claude', label: null });
  const added = e.getState().accounts.find((a) => a.pending)!;
  assert.equal(added.label, 'Claude 3');
  await e.dispatch({ type: 'settings.patch', patch: { accounts: { [ACC_B]: { label: 'Side project', enabled: true, hidden: true } } } });
  const s = e.getState();
  assert.equal(s.accounts.find((a) => a.id === ACC_B)!.label, 'Side project');
  assert.equal(s.settings.accounts[ACC_B].hidden, true);
  assert.ok(!visibleAccounts(s).some((a) => a.id === ACC_B));
  await e.dispatch({ type: 'settings.patch', patch: { accounts: { [ACC_B]: { label: null, enabled: true, hidden: false } } } });
  assert.equal(e.getState().accounts.find((a) => a.id === ACC_B)!.label, 'Claude · עבודה');
  await e.stop();
});
