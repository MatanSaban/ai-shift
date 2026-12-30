// A moved conversation whose folder is gone: what the card, the shared card, the row and the activity list say, and what
// their button copies. How it looks: scripts/shots.mjs (folder-).
import test from 'node:test';
import assert from 'node:assert/strict';
import { openPage, type Page } from './page.ts';
import type { AppState, TransferInfo } from '../../src/shared/contract.ts';
import { ACC_A, buildScenario, FROZEN_NOW, type ScenarioName } from '../../src/mock/scenarios.ts';
import { deriveToasts } from '../../src/renderer/toastList.ts';
import { makeT } from '../../src/renderer/i18n.ts';

const LANGS = ['he', 'en'] as const;
const FOLDER = 'D:\\פרויקטים\\demo-shop';
const PARTS = /^folder-/;
const nothing = (): void => {};

/** The state with other moves; the rows of the panel show the same ones. */
function changed(name: ScenarioName, change: (tr: TransferInfo) => TransferInfo): AppState {
  const s = buildScenario(name, FROZEN_NOW);
  const transfers = s.transfers.map((tr) => (tr.state === 'awaiting_user' ? change(tr) : tr));
  return { ...s, transfers, accounts: s.accounts.map((a) => ({ ...a, tasks: a.tasks.map((x) => ({ ...x, transfer: transfers.find((tr) => tr.id === x.transfer?.id) ?? x.transfer })) })) };
}
const parts = (p: Page): string[] => p.acts().filter((x) => PARTS.test(x));
const card = (state: AppState, kind: string): object => ({ toast: deriveToasts(state, new Set()).find((x) => x.kind === kind), onHide: nothing });

test('the card, the row and the activity line: what the app asks for, the path left to right, and the button copies exactly it', async () => {
  const state = buildScenario('foldergone', FROZEN_NOW);
  for (const [component, file, props, key] of [
    ['ToastCard', 'components/Toasts.tsx', card(state, 'awaiting'), 'transfer.folder_gone'],
    ['AccountPanel', 'components/AccountPanel.tsx', { account: state.accounts.find((a) => a.id === ACC_A), phase: 'in', onClose: nothing, onAdd: nothing, onEditing: nothing }, 'transfer.folder_gone'],
    ['ActivityPanel', 'components/ActivityPanel.tsx', { phase: 'in', onClose: nothing }, null],
  ] as const) {
    const p = await openPage(component, file, props);
    for (const lang of LANGS) {
      const t = makeT(lang, true);
      p.show(state, lang);
      assert.ok(p.text().includes(t('transfer.folder_gone')), `${component}, ${lang}`);
      if (key) assert.equal(p.text(p.all('folder-gone')[0]), t(key));
      const [path, ...more] = p.all('folder-path');
      assert.deepEqual([p.text(path), path.localName, path.getAttribute('dir'), more], [FOLDER, 'bdi', 'ltr', []]);
      p.click(p.all('folder-copy')[0]);
      assert.deepEqual([p.copied.splice(0), p.sent], [[FOLDER], []]);
    }
  }
});

test('the card says the steps in their order, the folder first, and keeps its buttons', async () => {
  const state = buildScenario('foldergone', FROZEN_NOW);
  const p = await openPage('ToastCard', 'components/Toasts.tsx', card(state, 'awaiting'));
  for (const lang of LANGS) {
    const t = makeT(lang, true);
    p.show(state, lang);
    const steps = [t('transfer.folder_gone'), FOLDER, t('transfer.folder_gone_then'), t('notice.copy_prompt')].map((x) => p.text().indexOf(x));
    assert.ok(steps[0] >= 0 && steps.every((at, i) => i === 0 || at > steps[i - 1]), String(steps));
    for (const k of ['notice.dismiss', 'folder.copy'] as const) assert.ok(p.text().includes(t(k)), k);
    assert.ok(!p.text().includes(t('transfer.awaiting_takeover')), 'not the steps of a move that the app takes over at once');
  }
});

test('the project folder is not known: the same words without a path and without its button', async () => {
  const state = changed('foldergone', (tr) => ({ ...tr, originFolder: null }));
  const p = await openPage('ToastCard', 'components/Toasts.tsx', card(state, 'awaiting'));
  for (const lang of LANGS) {
    p.show(state, lang);
    assert.deepEqual([parts(p), p.text(p.all('folder-gone')[0])], [['folder-gone'], makeT(lang, true)('transfer.folder_gone_unknown')]);
    assert.ok(p.text().includes(makeT(lang, true)('transfer.folder_gone_then')));
  }
});

test('several moves in one card: only the row of that conversation says it', async () => {
  let n = 0;
  const state = changed('handoffs', (tr) => (++n === 2 ? { ...tr, detail: 'transfer.folder_gone', originFolder: FOLDER } : tr));
  const p = await openPage('ToastCard', 'components/Toasts.tsx', card(state, 'awaiting_group'));
  p.show(state, 'he');
  assert.deepEqual(parts(p), ['folder-gone', 'folder-path', 'folder-copy']);
  p.click(p.all('folder-copy')[0]);
  assert.deepEqual(p.copied, [FOLDER]);
});

test('every other move, and this one when it is over: nothing of it', async () => {
  const p = await openPage('ToastCard', 'components/Toasts.tsx');
  for (const [state, kind] of [[buildScenario('awaiting', FROZEN_NOW), 'awaiting'], [buildScenario('handoffs', FROZEN_NOW), 'awaiting_group'], [buildScenario('drafts', FROZEN_NOW), 'awaiting']] as const) {
    p.show(state, 'en', card(state, kind));
    assert.deepEqual([parts(p), p.text().includes(makeT('en', true)('transfer.folder_gone_then'))], [[], false]);
  }
  const over = changed('foldergone', (tr) => ({ ...tr, state: 'done', detail: 'transfer.opened_app' }));
  const row = await openPage('AccountPanel', 'components/AccountPanel.tsx', { account: over.accounts.find((a) => a.id === ACC_A), phase: 'in', onClose: nothing, onAdd: nothing, onEditing: nothing });
  row.show(over);
  assert.deepEqual(parts(row), []);
});
