// What the user sees and can answer about the safety of a move: the question before the first move to another company,
// the sentence about what goes over, a move that waits until its conversation has stopped, the settings of one account,
// deleting the stored summaries. The parts are rendered for real, in a small stand-in for a page (page.ts); how they
// look: scripts/shots.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openPage, type Page, type PageNode } from './page.ts';
import type { AppState, TaskState } from '../../src/shared/contract.ts';
import { createMockEngine } from '../../src/mock/mockEngine.ts';
import { ACC_A, ACC_B, ACC_C, ACC_G, buildScenario, FROZEN_NOW, SCENARIOS, type ScenarioName } from '../../src/mock/scenarios.ts';
import { deriveToasts, type Toast } from '../../src/renderer/toastList.ts';
import { dictionaries, makeT } from '../../src/renderer/i18n.ts';
import { validAction } from '../../src/main/actions.ts';

const LANGS = ['he', 'en'] as const;
const stateOf = (name: ScenarioName): AppState => buildScenario(name, FROZEN_NOW);
const cards = (s: AppState): Toast[] => deriveToasts(s, new Set());
const card = async (toast: Toast, hidden: string[] = []): Promise<Page> => openPage('ToastCard', 'components/Toasts.tsx', { toast, onHide: (key: string) => void hidden.push(key) });
const within = (part: PageNode): PageNode[] => [part, ...part.childNodes.flatMap(within)];
const panel = async (s: AppState, id: string, menu: string | null = null): Promise<Page> =>
  openPage('AccountPanel', 'components/AccountPanel.tsx', { account: s.accounts.find((a) => a.id === id), phase: 'in', onClose() {}, onEditing() {}, initialMenu: menu });

test('the first move to another company: the card names the company, what goes over and the file; only its own button says yes', async () => {
  const s = stateOf('newcompany');
  const toast = cards(s).find((x) => x.key === 'consent-1:tr-consent')!;
  for (const lang of LANGS) {
    const hidden: string[] = [];
    const p = await card(toast, hidden);
    p.show(s, lang);
    const t = makeT(lang, true);
    for (const text of [t('consent.what', { company: 'OpenAI' }), t('consent.once', { company: 'OpenAI' })]) assert.ok(p.text().includes(text), text);
    assert.match(p.text(), /OpenAI/);
    assert.ok(p.text().includes(s.accounts[0].tasks[1].title), 'which conversation');
    assert.doesNotMatch(p.text(), /[{}]/);
    p.click(p.all('consent-yes')[0]);
    assert.deepEqual(p.sent, [{ type: 'transfer.confirm', transferId: 'tr-consent', consent: 'codex' }]);
    assert.deepEqual(hidden, [toast.key]);
    p.click(p.all('consent-no')[0]);
    assert.deepEqual(p.sent[1], { type: 'notice.dismiss', id: toast.key });
    for (const a of p.sent) assert.equal(validAction(a), true);
  }
});

test('the sentence about what goes over: in the menu of a move and on the card of a limit, by the companies on both sides', async () => {
  const t = makeT('en', true);
  const shown = (p: Page): string[] => p.all('move-what').map((x) => p.text(x));
  const same = t('move.what.same');
  const company = (name: string): string => t('move.what.company', { company: name });

  const s = stateOf('normal');
  const from = async (id: string, of = s): Promise<string[]> => {
    const state = structuredClone(of);
    const task: TaskState = { ...state.accounts[0].tasks[1], id: 'one-more', accountId: id, status: 'idle', transfer: null, limit: null };
    state.accounts.find((a) => a.id === id)!.tasks.push(task);
    const p = await panel(state, id, task.id);
    p.show(state);
    return shown(p);
  };
  assert.deepEqual(await from(ACC_A), [same, company('OpenAI')]);
  assert.deepEqual(await from(ACC_C), [company('Anthropic')]);

  const added = stateOf('moving'); // with a Codex account that was added in the app
  assert.ok(added.accounts.some((a) => a.id === ACC_G && a.origin === 'added'));
  assert.deepEqual(await from(ACC_A, added), [same, company('OpenAI'), t('move.what.codex_added')]);
  assert.ok((await from(ACC_C, added)).includes(t('move.what.codex')));

  const off = structuredClone(s); // an account that cannot take it now is no reason for a sentence
  off.accounts.find((a) => a.id === ACC_C)!.receiveMethod = null;
  assert.deepEqual(await from(ACC_A, off), [same]);

  // on the card of a limit: before a move, and before moves to the account are allowed at all
  for (const [scenario, line] of [['exhausted', same], ['notallowed', company('OpenAI')]] as const) {
    const limit = stateOf(scenario);
    const p = await card(cards(limit).find((x) => x.kind === 'limit')!);
    p.show(limit);
    assert.deepEqual(shown(p), [line], scenario);
  }
});

test('a move that waits until its conversation has stopped says so, without a running clock', async () => {
  const s = stateOf('newcompany');
  const toast = cards(s).find((x) => x.kind === 'countdown')!;
  for (const lang of LANGS) {
    const words = dictionaries()[lang]['transfer.task_finishing'];
    const p = await card(toast);
    p.show(s, lang);
    assert.ok(p.text().includes(words));
    assert.equal(p.all('ring', 'class').length, 0);
    const a = await panel(s, ACC_A);
    a.show(s, lang);
    assert.ok(a.text().includes(words));
  }
  const counting = stateOf('countdown');
  const p = await card(cards(counting).find((x) => x.kind === 'countdown')!);
  p.show(counting);
  assert.equal(p.all('ring', 'class').length, 1);
});

test('a conversation that still works: the warning says how it can move after all, and nothing in it moves it now', async () => {
  const s = stateOf('normal');
  const [account, task] = [s.accounts[0], s.accounts[0].tasks[0]];
  assert.equal(task.status, 'running');
  for (const lang of LANGS) {
    const t = makeT(lang, true);
    const p = await panel(s, account.id, task.id);
    p.show(s, lang);
    p.click(p.all('move-target')[0]);
    const warning = p.all('running-warning')[0];
    assert.ok(p.text(warning).includes(t('move.running.body')));
    const buttons = within(warning).filter((n) => n.localName === 'button');
    assert.deepEqual(buttons.map((b) => b.getAttribute('data-act')), ['running-cancel']);
    p.click(buttons[0]);
    assert.deepEqual([p.sent, p.all('running-warning').length], [[], 0]);
    // finish it, stop it, or start its app, which ends a turn that a power cut cut off
    // (src/engine/claude/openTurns.ts): the message of a refused move says the same
    const ways = lang === 'he'
      ? ['כשתסיים', 'אחרי שעוצרים אותה', 'אחרי הפסקת חשמל, צריך לפתוח פעם אחת את האפליקציה שבה היא נמצאת']
      : ['once it has finished', 'after you stop it', 'after a power cut, open the app it is in once'];
    for (const key of ['move.running.body', 'transfer.task_running'] as const) for (const way of ways) assert.ok(t(key).includes(way), `${key}: ${way}`);
  }
});

test('the permission mode of a terminal: asking first is on, each choice says what it means, a click stores it', async () => {
  const s = stateOf('normal');
  for (const lang of LANGS) {
    const t = makeT(lang, true);
    const p = await openPage('SettingsPanel', 'components/SettingsPanel.tsx', { phase: 'in', onClose() {}, onAdd() {} });
    p.show(s, lang);
    p.click(p.all('advanced')[0]);
    const choices = p.all('cli-mode');
    assert.deepEqual(choices.map((x) => x.getAttribute('aria-checked')), ['true', 'false', 'false', 'false', 'false']);
    assert.ok(p.text(choices[0]).includes(t('settings.cli_mode.default.hint')));
    assert.ok(p.text(choices[1]).includes(t('settings.cli_mode.inherit.hint')));
    p.click(choices[1]);
    const sent = p.sent.at(-1)!;
    assert.deepEqual(sent, { type: 'settings.patch', patch: { transfer: { ...s.settings.transfer, cliPermissionMode: 'inherit' } } });
    assert.equal(validAction(sent), true);
  }
});

test('the settings of an account: the card and the panel name the files and offer both; the choice can be taken back', async () => {
  const s = stateOf('ownsettings');
  const ask = (of: AppState): Toast => cards(of).find((x) => x.key.startsWith('seat-settings:'))!;
  const toast = ask(s);
  const onlyRules = structuredClone(s);
  onlyRules.notices.find((n) => n.id === toast.key)!.params!.files = 'CLAUDE.md';
  for (const lang of LANGS) {
    const t = makeT(lang, true);
    const hidden: string[] = [];
    const p = await card(toast, hidden);
    p.show(s, lang);
    assert.match(p.text(), /settings\.json, CLAUDE\.md/);
    assert.ok(p.text().includes(t('seat.settings.title')) && !p.text().includes(t('notice.kind.error')), 'it is a question, not an error');
    assert.ok(p.text().includes(t('seat.settings.keep')), 'settings.json also says when old conversations are deleted');
    const other = await card(ask(onlyRules));
    other.show(onlyRules, lang);
    assert.ok(other.text().includes(t('seat.settings.hint')) && !other.text().includes(t('seat.settings.keep')), 'CLAUDE.md does not');
    p.click(p.all('settings-main')[0]);
    p.click(p.all('settings-own')[0]);
    assert.deepEqual(p.sent, [{ type: 'seat.settings', accountId: ACC_B, use: 'main' }, { type: 'seat.settings', accountId: ACC_B, use: 'own' }]);
    assert.deepEqual(hidden, [toast.key, toast.key]);
    for (const a of p.sent) assert.equal(validAction(a), true);

    // the card can be closed: the panel of the account still asks
    const asks = await panel(s, ACC_B);
    asks.show(s, lang);
    assert.ok(asks.text().includes(t('surface.cli_settings_choice')) && asks.text().includes(t('seat.settings.hint')));
    asks.click(asks.all('settings-own')[0]);
    assert.deepEqual(asks.sent, [{ type: 'seat.settings', accountId: ACC_B, use: 'own' }]);

    const own = await panel(s, ACC_A);
    own.show(s, lang);
    assert.ok(own.text().includes(t('seat.settings.own_now', { files: 'settings.json' })) && own.text().includes(t('seat.settings.keep')));
    assert.equal(own.all('settings-own').length, 0);
    own.click(own.all('settings-back')[0]);
    assert.deepEqual(own.sent, [{ type: 'seat.settings', accountId: ACC_A, use: 'main' }]);
  }
  const plain = await panel(stateOf('normal'), ACC_A);
  plain.show(stateOf('normal'));
  assert.equal(plain.all('seat-settings').length, 0, 'nothing to say about an account that works with the main ones');

  // a mistake in the file: the panel says why nothing goes there; there is nothing to choose
  const broken = stateOf('normal');
  const cli = broken.accounts.find((a) => a.id === ACC_A)!.surfaces.find((x) => x.kind === 'claude_cli')!;
  Object.assign(cli, { ready: false, detail: 'surface.cli_settings_broken' });
  for (const lang of LANGS) {
    const why = await panel(broken, ACC_A);
    why.show(broken, lang);
    assert.ok(why.text().includes(makeT(lang, true)('surface.cli_settings_broken')) && !why.all('seat-settings').length, lang);
  }
});

test('deleting the stored summaries: a second step, and nothing is sent before it', async () => {
  for (const lang of LANGS) {
    const t = makeT(lang, true);
    const p = await openPage('SettingsPanel', 'components/SettingsPanel.tsx', { phase: 'in', onClose() {}, onAdd() {} });
    p.show(stateOf('normal'), lang);
    const sent = (): string[] => p.sent.splice(0).map((a) => a.type);
    p.click(p.all('advanced')[0]);
    assert.ok(p.text().includes(t('briefs.hint')));
    p.click(p.all('briefs-delete')[0]);
    assert.ok(p.text().includes(t('briefs.sure')));
    p.click(p.all('briefs-delete-cancel')[0]);
    assert.deepEqual([sent(), p.all('briefs-delete-confirm').length], [[], 0]);
    p.click(p.all('briefs-delete')[0]);
    p.click(p.all('briefs-delete-confirm')[0]);
    assert.deepEqual([sent(), p.all('briefs-delete-confirm').length], [['briefs.delete'], 0]);
  }
});

test('what is left to do after a move into the Claude app: README.md names every step, with the words of the card', () => {
  const t = makeT('en', true);
  const readme = fs.readFileSync(path.join(import.meta.dirname, '../../README.md'), 'utf8').replace(/\s+/g, ' ');
  const after = readme.slice(readme.indexOf('**After a move**')).split(/ - \*\*| ## /)[0];
  for (const step of [/approve the move/i, /paste/, /send it/]) {
    assert.match(t('transfer.awaiting_takeover'), step);
    assert.match(after, step);
  }
  assert.ok(after.includes(`"${t('notice.copy_prompt')}"`), 'the button');
});

test('the mock answers the new questions like the engine', async () => {
  const consent = createMockEngine('newcompany', { frozen: true });
  await consent.dispatch({ type: 'notice.dismiss', id: 'consent-1:tr-consent' });
  assert.equal(consent.getState().transfers.find((x) => x.id === 'tr-consent')?.state, 'cancelled');
  const own = createMockEngine('ownsettings', { frozen: true });
  await own.dispatch({ type: 'seat.settings', accountId: ACC_B, use: 'own' });
  assert.equal(own.getState().accounts.find((a) => a.id === ACC_B)?.seatSettings?.state, 'own');
  assert.equal(own.getState().notices.length, 0);
  await own.dispatch({ type: 'seat.settings', accountId: ACC_B, use: 'main' });
  assert.equal(own.getState().accounts.find((a) => a.id === ACC_B)?.seatSettings, undefined);
  await own.dispatch({ type: 'briefs.delete' });
  assert.equal(own.getState().notices[0].text, 'notice.briefs_none');
});

test('no card of any state shows a raw key or an open placeholder', async () => {
  for (const name of SCENARIOS) {
    const s = stateOf(name);
    for (const toast of cards(s)) {
      const p = await card(toast);
      for (const lang of LANGS) {
        p.show(s, lang);
        assert.doesNotMatch(p.text(), /[{}]|\b(?:notice|consent|move|transfer|seat|briefs|surface)\.[a-z_]+\b/, `${name}: ${toast.key}`);
      }
    }
  }
});
