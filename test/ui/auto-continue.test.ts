// What the user sees of the automatic continue: nothing at all in a build that does not offer it; else a row whose
// switch only opens the consent card, the card, and what the moved conversations say. The parts are rendered for real,
// in a small stand-in for a page (page.ts). How they look: scripts/shots.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fakeElectron } from './fakeElectron.ts';
import { openPage, type Page } from './page.ts';
import { CONTINUE_LIMITS, CONTINUE_ROUTE, continueSentence, type ContinueRoute } from '../../src/shared/autoContinue.ts';
import type { AppState, ContinuePause, ContinueProblem, ContinueRefusal, ContinueView } from '../../src/shared/contract.ts';
import { createMockEngine } from '../../src/mock/mockEngine.ts';
import { ACC_A, ACC_B, ACC_C, SCENARIOS, type ScenarioName } from '../../src/mock/scenarios.ts';
import { hasSecondAccount, waitingHere } from '../../src/renderer/format.ts';
import { deriveToasts } from '../../src/renderer/toastList.ts';
import { dictionaries, makeT } from '../../src/renderer/i18n.ts';
import { validAction } from '../../src/main/actions.ts';

const LANGS = ['he', 'en'] as const;
const stateOf = (name: ScenarioName, route?: ContinueRoute | null): AppState => createMockEngine(name, { frozen: true, ...(route === undefined ? {} : { continueRoute: route }) }).getState();
/** The settings, with the part "Advanced" open. */
const settings = async (): Promise<Page> => {
  const p = await openPage('SettingsPanel', 'components/SettingsPanel.tsx', { phase: 'open', onClose() {}, onAdd() {}, onWelcome() {} });
  p.show(stateOf('normal'));
  p.click(p.all('advanced')[0]);
  p.sent.length = 0;
  return p;
};
/** The state with another view of the automatic continue. */
const viewed = (change: Partial<ContinueView>, route: ContinueRoute = 'P'): AppState => {
  const s = stateOf('normal', route);
  return { ...s, autoContinue: { ...s.autoContinue!, ...change } };
};
const theSwitch = (p: Page) => p.all('switch', 'role').find((x) => (x.parentNode as { getAttribute(n: string): string | null }).getAttribute('data-act') === 'auto-continue');

/** A control of the automatic continue, a mark for it, or a line about it (`data-act`). */
const CONTROL = /^(auto-continue|continue-.+|not-started|retry-note|task-mark|mark-waiting|markbar|clear-marked|group-mark|group-continue|awaiting-continue)$/;
/** Its texts, each without what is filled in. The note about the original conversation is none of them: every build shows it. */
const sentences = (lang: 'he' | 'en'): string[] => Object.entries(dictionaries()[lang])
  .filter(([k]) => /^(continue|mark|tray\.continue_|awaiting\.continue)|auto_?continue|\.continue_(marked|tried|paused)$|hint\.auto$/.test(k) && k !== 'continue.original')
  .map(([, text]) => text.split(/\{\w+\}/).sort((a, b) => b.length - a.length)[0].trim())
  .filter((part) => part.length > 12);

/** Looks at every part of the interface in this state, and says what of the automatic continue is there. */
async function lookedAt(states: AppState[]): Promise<{ controls: string[]; texts: string[]; sent: string[]; tray: string[] }> {
  const { ShiftTray } = await import('../../src/main/tray.ts');
  const { Menu } = await fakeElectron();
  const tray = new ShiftTray({ show() {}, settings() {}, setAuto() {}, pauseContinue() {}, quit() {} });
  const nothing = (): void => {};
  const [panel, account, card, activity, bar] = [
    await settings(), await openPage('AccountPanel', 'components/AccountPanel.tsx'), await openPage('ToastCard', 'components/Toasts.tsx'),
    await openPage('ActivityPanel', 'components/ActivityPanel.tsx', { phase: 'in', onClose: nothing }), await openPage('Bar', 'components/Bar.tsx', { phase: 'in', panel: null, onPanel: nothing }),
  ];
  const found = { controls: new Set<string>(), texts: new Set<string>(), tray: new Set<string>() };
  for (const state of states) {
    for (const lang of LANGS) {
      const texts = sentences(lang);
      const look = (p: Page): void => {
        const all = p.text();
        for (const x of texts) if (all.includes(x)) found.texts.add(x);
        for (const x of p.acts()) if (CONTROL.test(x)) found.controls.add(x);
      };
      for (const p of [panel, activity, bar]) {
        p.show(state, lang);
        look(p);
      }
      if (hasSecondAccount(state)) assert.ok(panel.text().includes(dictionaries()[lang]['settings.continue_prompt']), 'the advanced part is open');
      for (const a of state.accounts) for (const menu of [null, ...a.tasks.map((x) => x.id)]) {
        account.show(state, lang, { account: a, phase: 'in', onClose: nothing, onAdd: nothing, onEditing: nothing, initialMenu: menu, initialMark: 'all' });
        look(account);
      }
      for (const toast of deriveToasts(state, new Set())) {
        card.show(state, lang, { toast, onHide: nothing });
        look(card);
      }
      tray.update({ ...state, settings: { ...state.settings, language: lang } });
      for (const x of Menu.last) if (x.label === makeT(lang)('tray.continue_pause') || x.label === makeT(lang)('tray.continue_resume')) found.tray.add(x.label!);
    }
  }
  return { controls: [...found.controls].sort(), texts: [...found.texts], tray: [...found.tray], sent: [panel, account, card, activity, bar].flatMap((p) => p.sent.map((a) => a.type)) };
}

test('this build does not offer it: nothing of it shows anywhere, in every state of the app and both languages, and nothing is sent', async () => {
  assert.equal(CONTINUE_ROUTE, null, 'which route works is not decided yet');
  const states = SCENARIOS.map((name) => stateOf(name));
  for (const s of states) {
    assert.equal(s.autoContinue, undefined);
    assert.ok(s.transfers.every((tr) => !tr.canStart && !tr.notStarted && !tr.retry));
  }
  assert.deepEqual(await lookedAt(states), { controls: [], texts: [], sent: [], tray: [] });

  // the same look does find it where it is offered
  const offered = await lookedAt([stateOf('handoffs', 'P'), stateOf('awaiting', 'P'), viewed({ on: true, paused: 'silent' })]);
  assert.deepEqual(offered.controls, ['auto-continue', 'awaiting-continue', 'clear-marked', 'continue-bypass', 'continue-marked', 'continue-pause', 'continue-paused', 'continue-try', 'group-continue', 'group-mark', 'markbar', 'not-started', 'retry-note', 'task-mark']);
  assert.ok(offered.texts.length > 10 && offered.tray.length === 4, JSON.stringify(offered));
  assert.deepEqual([...new Set(offered.sent)], ['continue.check']);
});

test('the switch only opens the card; nothing is asked of the engine before the button of the card', async () => {
  for (const route of ['P', 'S'] as const) {
    for (const lang of LANGS) {
      const p = await settings();
      const sent = (): string[] => p.sent.splice(0).map((a) => a.type);
      p.show(viewed({ on: false }, route), lang);
      assert.deepEqual([sent(), p.all('continue-card').length], [['continue.check'], 0]);
      p.click(theSwitch(p));
      assert.deepEqual([sent(), p.all('continue-card').length], [[], 1]);
      p.click(p.all('continue-no')[0]);
      assert.deepEqual([sent(), p.all('continue-card').length], [[], 0]);
      p.click(theSwitch(p));
      p.click(p.all('continue-yes')[0]);
      assert.deepEqual([sent(), p.all('continue-card').length], [['continue.enable'], 0]);

      p.show(viewed({ on: true }, route), lang);
      p.click(theSwitch(p));
      assert.deepEqual([sent(), p.all('continue-card').length], [['continue.disable'], 0], 'off needs no question');
    }
  }
});

test('the card says all of it: the one sentence word for word, the numbers, the place, and the other switch in the Claude app', async () => {
  for (const route of ['P', 'S'] as const) {
    for (const lang of LANGS) {
      const p = await settings();
      const view = viewed({ on: false }, route);
      p.show(view, lang);
      p.click(theSwitch(p));
      const text = p.text(p.all('continue-card')[0]);
      for (const part of [continueSentence(), view.autoContinue!.place, 'Auto-continue when limits reset', ` ${CONTINUE_LIMITS.perConversation} `, 'AI-Shift']) assert.ok(text.includes(part), `${route} ${lang}: ${part}`);
      assert.match(text, new RegExp(`(^|\\D)${CONTINUE_LIMITS.total}\\D`));
      assert.equal(text.includes('hooks'), route === 'S', 'the settings file is changed by route S only');
    }
  }
});

test('the row: paused, a problem with its way out, what could not be taken away, and the separate permission', async () => {
  const p = await settings();
  const en = makeT('en', true);
  const show = (change: Partial<ContinueView>): void => {
    p.show(viewed(change));
    p.sent.length = 0;
  };
  show({ today: 4 });
  assert.ok(p.text(p.all('auto-continue')[0]).includes('4 of 10'));
  p.click(p.all('continue-pause')[0]);
  assert.deepEqual(p.sent, [{ type: 'continue.pause', paused: true }]);
  for (const allowBypass of [false, true]) {
    show({ allowBypass });
    p.click(p.all('continue-bypass')[0]);
    assert.deepEqual(p.sent, [{ type: 'continue.bypass', allow: !allowBypass }]);
  }
  for (const why of ['user', 'silent', 'no_turn'] as const) {
    show({ paused: why });
    assert.equal(p.text(p.all('continue-paused')[0]), en(`continue.paused.${why}`));
    p.click(p.all('continue-pause')[0]);
    assert.deepEqual(p.sent, [{ type: 'continue.pause', paused: false }]);
  }
  for (const [problem, does] of [['repair', 'continue.repair'], ['taken', 'continue.repair'], ['hooks_off', 'continue.check'], ['too_old', 'continue.check']] as const) {
    show({ problem, claudeVersion: '2.1.300' });
    p.click(p.all('continue-fix')[0]);
    assert.deepEqual(p.sent, [{ type: does }], problem);
  }
  show({ problem: 'too_old', claudeVersion: '2.1.300' });
  assert.match(p.text(p.all('continue-problem')[0]), /2\.1\.337.*2\.1\.300/);

  show({ on: false, problem: 'policy' });
  assert.equal(theSwitch(p)?.getAttribute('disabled'), 'true', 'it cannot be switched on now');
  show({ on: false, failed: 'self_test' });
  assert.ok(p.text(p.all('continue-problem')[0]).includes(en('continue.problem.self_test')));
  show({ on: false, left: ['D:\\Home\\demo\\.claude\\settings.json'] });
  assert.ok(p.text(p.all('continue-left')[0]).includes('D:\\Home\\demo\\.claude\\settings.json'));
});

test('why a moved conversation was not started by itself, and the word about the original', async () => {
  for (const lang of LANGS) {
    const d = dictionaries()[lang];
    const s = stateOf('awaiting', 'P');
    const toast = deriveToasts(s, new Set()).find((x) => x.kind === 'awaiting')!;
    const p = await openPage('ToastCard', 'components/Toasts.tsx', { toast, onHide() {} });
    p.show(s, lang);
    const line = (act: string): string[] => p.all(act).map((n) => p.text(n));
    assert.deepEqual(line('not-started'), [d['continue.why.silent']]);
    assert.deepEqual(line('retry-note'), [makeT(lang, true)('continue.retry')]);
    assert.equal(line('original-note').length, 1);
    assert.ok(line('original-note')[0].includes('Auto-continue when limits reset'));
  }
  // not offered: no reason and no next try, but the original can start again there too
  const s = stateOf('awaiting');
  const p = await openPage('ToastCard', 'components/Toasts.tsx', { toast: deriveToasts(s, new Set()).find((x) => x.kind === 'awaiting')!, onHide() {} });
  p.show(s);
  assert.deepEqual([p.all('not-started').length, p.all('retry-note').length, p.all('original-note').length], [0, 0, 1]);
});

test('the card of several moved conversations: marks and their button only where they can be started', async () => {
  const card = async (route: ContinueRoute | null): Promise<Page> => {
    const s = stateOf('handoffs', route);
    const p = await openPage('ToastCard', 'components/Toasts.tsx', { toast: deriveToasts(s, new Set()).find((x) => x.kind === 'awaiting_group')!, onHide() {} });
    p.show(s);
    return p;
  };
  const without = await card(null);
  assert.deepEqual([without.all('group-mark').length, without.all('group-continue').length], [0, 0]);
  const p = await card('P');
  const marks = p.all('group-mark');
  assert.equal(marks.length, 6);
  assert.deepEqual(marks.map((m) => m.getAttribute('disabled') !== null), [false, false, true, false, false, false], 'the third one works without asking');
  p.click(marks[0]);
  p.click(p.all('group-continue')[0]);
  const [a] = p.sent;
  assert.ok(a.type === 'tasks.continue' && a.accountId === ACC_A && a.taskIds.length === 4, JSON.stringify(p.sent));
});

test('marks in the panel of an account: only for what waits there and can be started', () => {
  const s = stateOf('handoffs', 'P');
  const a = s.accounts.find((x) => x.id === ACC_A)!;
  const ids = waitingHere(s, a);
  assert.equal(ids.length, 4, 'five copies are listed, one of them works without asking; the sixth is not in the account yet');
  s.transfers.find((tr) => tr.taskId === ids[0])!.canStart = false;
  assert.deepEqual(waitingHere(s, a), ids.slice(1));
  assert.deepEqual(waitingHere(s, s.accounts.find((x) => x.id === ACC_B)!), []);
});

test('mock: what is marked is started, and what cannot be is refused with a reason', async () => {
  const e = createMockEngine('handoffs', { frozen: true, continueRoute: 'P' });
  const ids = waitingHere(e.getState(), e.getState().accounts.find((x) => x.id === ACC_A)!);
  await e.dispatch({ type: 'tasks.continue', accountId: ACC_A, taskIds: ids.slice(0, 2) });
  const moved = e.getState().transfers.filter((tr) => ids.slice(0, 2).includes(tr.taskId));
  assert.deepEqual(moved.map((tr) => [tr.state, tr.detail, tr.canStart]), Array(2).fill(['running', 'transfer.auto_continue', undefined]));
  const error = async (accountId: string, engine = e): Promise<unknown> => {
    await engine.dispatch({ type: 'tasks.continue', accountId, taskIds: ['x'] });
    return engine.getState().notices[0].params?.error;
  };
  assert.deepEqual([await error(ACC_C), await error(ACC_A), await error('claude:none')], ['continue.not_supported', 'continue.nothing', 'continue.unknown_account']);
  assert.equal(await error(ACC_A, createMockEngine('handoffs', { frozen: true })), 'continue.not_supported');
  for (const type of ['continue.disable', 'continue.enable'] as const) {
    await e.dispatch({ type });
    assert.equal(e.getState().autoContinue?.on, type === 'continue.enable');
  }
});

test('the tray: pausing it is one click, and only there while it is switched on', async () => {
  const { ShiftTray } = await import('../../src/main/tray.ts');
  const { Menu } = await fakeElectron();
  const asked: boolean[] = [];
  const tray = new ShiftTray({ show() {}, settings() {}, setAuto() {}, pauseContinue: (paused) => void asked.push(paused), quit() {} });
  const he = makeT('he');
  const item = (s: AppState) => {
    tray.update(s);
    return Menu.last.find((x) => x.label === he('tray.continue_pause') || x.label === he('tray.continue_resume'));
  };
  assert.equal(item(stateOf('normal')), undefined);
  assert.equal(item(viewed({ on: false })), undefined);
  assert.equal(item(viewed({ on: true }))?.label, he('tray.continue_pause'));
  item(viewed({ on: true }))?.click?.();
  assert.equal(item(viewed({ on: true, paused: 'silent' }))?.label, he('tray.continue_resume'));
  item(viewed({ on: true, paused: 'silent' }))?.click?.();
  assert.deepEqual(asked, [true, false]);
});

test('what the page may send of it', () => {
  const good = [{ type: 'continue.check' }, { type: 'continue.enable' }, { type: 'continue.disable' }, { type: 'continue.repair' }, { type: 'continue.pause', paused: true }, { type: 'continue.bypass', allow: false }, { type: 'continue.test', accountId: 'a', taskId: 'b' }];
  for (const a of good) assert.ok(validAction(a), a.type);
  for (const a of [{ type: 'continue.pause' }, { type: 'continue.pause', paused: 'no' }, { type: 'continue.bypass', allow: 1 }, { type: 'continue.test', accountId: 'a' }, { type: 'continue.wake' }]) assert.ok(!validAction(a), JSON.stringify(a));
});

const PROBLEMS = Object.keys({ not_installed: 1, no_folder: 1, no_version: 1, too_old: 1, policy: 1, hooks_off: 1, disabled_in_claude: 1, foreign: 1, unreadable: 1, repair: 1, taken: 1, write: 1, self_test: 1 } satisfies Record<ContinueProblem, 1>);
const REFUSALS = Object.keys({ off: 1, paused: 1, problem: 1, too_old: 1, mode: 1, working: 1, gap: 1, conversation_ceiling: 1, total_ceiling: 1, silent: 1, no_turn: 1, lost: 1 } satisfies Record<ContinueRefusal, 1>);
const PAUSES = Object.keys({ user: 1, silent: 1, no_turn: 1 } satisfies Record<ContinuePause, 1>);

const ENGINE = new URL('../../src/engine/', import.meta.url);
/** `continue.<...>` that the engine refuses something with. */
const ANSWERS = fs.globSync('**/*.ts', { cwd: ENGINE }).flatMap((f) => [...fs.readFileSync(new URL(f.replaceAll('\\', '/'), ENGINE), 'utf8').matchAll(/(?:new Error\(|detail: )'(continue\.\w+)'/g)].map((m) => m[1]));

test('texts: every problem, reason, pause and answer has one in both languages; the same parameters, and plain characters only', () => {
  const d = dictionaries();
  assert.ok(ANSWERS.includes('continue.prompt_too_long') && ANSWERS.includes('continue.draft_waits'), String(ANSWERS));
  for (const k of [...PROBLEMS.map((x) => `continue.problem.${x}`), ...REFUSALS.map((x) => `continue.why.${x}`), ...PAUSES.map((x) => `continue.paused.${x}`), ...ANSWERS]) for (const lang of LANGS) assert.ok(d[lang][k], `${lang} ${k}`);
  const mine = Object.keys(d.he).filter((k) => /^(continue\.|tray\.continue_|(activity|notice)\.(continue|auto_continue)|action\.(continue|tasks\.continue))/.test(k));
  assert.ok(mine.length >= 80, String(mine.length));
  const params = (s: string): string[] => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const k of mine) {
    assert.match(d.he[k], /^[\u0590-\u05ff\x20-\x7e]*$/, k);
    assert.match(d.en[k], /^[\x20-\x7e]*$/, k);
    assert.deepEqual(params(d.he[k]), params(d.en[k]), k);
    assert.ok(!/\bAI-Shift\b/.test(d.he[k] + d.en[k]), `${k}: the name goes in through {app}`);
  }
});
