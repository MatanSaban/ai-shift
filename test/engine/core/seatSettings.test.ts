// The user is told once when the settings of an account differ from the main ones, and the answer goes to the
// provider: the engine's side. (What happens to the files: test/engine/claude/seatSettings.test.ts.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AccountState } from '../../../src/shared/contract.ts';
import { validAction } from '../../../src/main/actions.ts';
import { dictionaries } from '../../../src/renderer/i18n.ts';
import { account, task } from './helpers.ts';
import { A, B, passes, setup, until, type Setup } from './fake.ts';

type State = NonNullable<AccountState['seatSettings']>['state'];
const cards = (s: Setup) => s.notices().filter((n) => n.id.startsWith('seat-settings:'));
const set = (s: Setup, state: State | null, files = ['settings.json']): void => {
  const b = s.claude.list.find((a) => a.id === B)!;
  if (state) b.seatSettings = { state, files };
  else delete b.seatSettings;
  s.changed();
};

test('changed inside the account: one card with the account and the files, not one per pass, and a closed one stays closed', async (t) => {
  const s = setup(t);
  await s.engine.start();
  set(s, 'changed', ['settings.json', 'CLAUDE.md']);
  await until(() => cards(s).length === 1, 'the card');
  const n = cards(s)[0];
  assert.deepEqual([n.kind, n.text, n.taskId], ['error', 'notice.seat_settings_changed', null]);
  assert.deepEqual(n.params, { accountId: B, account: B, files: 'settings.json, CLAUDE.md' });
  s.clock.now += 3600_000;
  await passes();
  assert.deepEqual(cards(s).map((x) => x.id), [n.id]);
  await s.act({ type: 'notice.dismiss', id: n.id });
  await passes();
  assert.equal(cards(s).length, 0, 'closed is closed');
  // the main settings change too: another question, under another id
  s.clock.now += 1;
  set(s, 'behind');
  await until(() => cards(s).length === 1, 'the second card');
  assert.equal(cards(s)[0].text, 'notice.seat_settings_behind');
  assert.notEqual(cards(s)[0].id, n.id);
});

test('it goes away by itself when the settings are the same again, and comes back the next time', async (t) => {
  const s = setup(t);
  await s.engine.start();
  set(s, 'changed');
  await until(() => cards(s).length === 1, 'the card');
  set(s, null);
  await until(() => cards(s).length === 0, 'no card');
  s.clock.now += 1;
  set(s, 'changed');
  await until(() => cards(s).length === 1, 'the card again');
});

test('no card for a choice that was made, for missing settings (the account row says that) and for a hidden account', async (t) => {
  const s = setup(t, { settings: { accounts: { [B]: { label: null, enabled: true, hidden: true } } } });
  await s.engine.start();
  set(s, 'changed');
  await passes();
  assert.equal(cards(s).length, 0, 'hidden');
  await s.patch({}, { [B]: { label: null, enabled: true, hidden: false } });
  await until(() => cards(s).length === 1, 'the card once it is shown again');
  for (const state of ['own', 'missing'] as const) {
    set(s, state);
    await passes();
    assert.equal(cards(s).length, 0, state);
  }
});

test('both answers go to the provider, and the card goes', async (t) => {
  for (const use of ['main', 'own'] as const) {
    const s = setup(t);
    await s.engine.start();
    set(s, 'behind');
    await until(() => cards(s).length === 1, 'the card');
    s.claude.chooseSettings = async (id, u) => { s.claude.chosen.push({ id, use: u }); set(s, u === 'own' ? 'own' : null); };
    await s.act({ type: 'seat.settings', accountId: B, use });
    assert.deepEqual(s.claude.chosen, [{ id: B, use }]);
    await passes();
    assert.equal(cards(s).length, 0);
    assert.equal(s.state().activity[0].text, `activity.seat_settings_${use}`);
  }
});

test('an answer that could not be carried out: said, and the card stays', async (t) => {
  const s = setup(t);
  await s.engine.start();
  set(s, 'changed');
  await until(() => cards(s).length === 1, 'the card');
  s.claude.chooseSettings = async () => { throw new Error('seat.settings_failed'); };
  await s.act({ type: 'seat.settings', accountId: B, use: 'main' });
  assert.deepEqual([s.refused(), cards(s).length], [['seat.settings_failed'], 1]);
  await s.act({ type: 'seat.settings', accountId: 'claude:nobody', use: 'main' });
  assert.equal(s.refused().length, 2);
});

test('an account that waits for the choice, or for a mistake to be corrected, says so when a conversation is to go there', async (t) => {
  for (const detail of ['surface.cli_settings_choice', 'surface.cli_settings_broken']) {
    const s = setup(t, { targets: [B], claude: [account(A, { tasks: [task('one', A)] }), account(B)] });
    s.claude.answer = { state: 'failed', detail };
    await s.engine.start();
    await s.move(B);
    await until(() => s.tr()?.state === 'failed', 'the refusal');
    assert.equal(s.notices('notice.transfer_failed')[0].params?.detail, detail);
  }
});

test('the action knows two answers, and every text is there in both languages', () => {
  for (const use of ['main', 'own']) assert.equal(validAction({ type: 'seat.settings', accountId: B, use }), true);
  for (const use of [undefined, 'delete', '', 1]) assert.equal(validAction({ type: 'seat.settings', accountId: B, use }), false);
  for (const accountId of [undefined, '', 1]) assert.equal(validAction({ type: 'seat.settings', accountId, use: 'main' }), false);
  for (const d of Object.values(dictionaries())) {
    for (const k of ['notice.seat_settings_changed', 'notice.seat_settings_behind']) assert.ok(d[k].includes('{account}') && d[k].includes('{files}'), k);
    for (const k of ['surface.cli_settings', 'surface.cli_settings_choice', 'surface.cli_settings_broken', 'seat.settings.title', 'seat.settings.hint', 'seat.settings.keep', 'seat.settings.main', 'seat.settings.own', 'seat.settings.own_now', 'seat.settings.back', 'seat.settings_failed', 'action.seat.settings', 'activity.seat_settings_main', 'activity.seat_settings_own']) assert.ok(d[k], k);
  }
});
