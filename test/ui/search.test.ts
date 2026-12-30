// Searching conversations by title: what matches, the list of one account, the panel of all accounts, what Escape does
// first, when the window has the keyboard, and that nothing of what is typed leaves the page. How it looks:
// scripts/shots.mjs (s6-).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openPage, type Page, type PageNode } from './page.ts';
import type { AppState } from '../../src/shared/contract.ts';
import { NO_UPDATES, type LayoutRequest } from '../../src/shared/ui-bridge.ts';
import { validAction } from '../../src/main/actions.ts';
import { createMockEngine } from '../../src/mock/mockEngine.ts';
import { ACC_A, ACC_B, ACC_C, buildScenario, FROZEN_NOW, SCENARIOS, type ScenarioName } from '../../src/mock/scenarios.ts';
import { accountLabel } from '../../src/renderer/format.ts';
import { dictionaries } from '../../src/renderer/i18n.ts';
import { searchWords, titleMatches, titleParts } from '../../src/renderer/search.ts';

const LANGS = ['he', 'en'] as const;
const stateOf = (name: ScenarioName): AppState => buildScenario(name, FROZEN_NOW);
const accountOf = (s: AppState, id: string) => s.accounts.find((a) => a.id === id)!;
const within = (part: PageNode): PageNode[] => [part, ...part.childNodes.flatMap(within)];
const matches = (title: string, query: string): boolean => titleMatches(title, searchWords(query));

// ---- what matches ---------------------------------------------------------------------------------------------

test('a title matches when every word is somewhere in it: any order, any capitals, any spaces, both languages', () => {
  const he = 'מדריך טיולים: מפה אינטראקטיבית';
  const en = 'Weather widget: add a dark theme';
  const mixed = 'Work: תכנון מסלול אופניים';
  for (const [title, query] of [
    [he, 'טיולים'], [he, 'מפה מדריך'], [he, 'אינטרא'], [he, '  מפה \t  טיולים '],
    [en, 'weather'], [en, 'DARK add'], [en, 'theme   wid'], [en, en],
    [mixed, 'work'], [mixed, 'אופניים WORK'], [mixed, 'מסלול'],
  ]) assert.ok(matches(title, query), `${query} in ${title}`);
  for (const [title, query] of [
    [he, 'צפרדע'], [he, 'מפה צפרדע'], [he, 'מפהאינטראקטיבית'], [en, 'dark blue'], [en, 'addadark'], [mixed, 'work חשבון'],
  ]) assert.ok(!matches(title, query), `${query} not in ${title}`);
});

test('what nobody sees or can type does not keep a title from matching', () => {
  // marks that turn the direction, a word joiner, a soft hyphen, on either side
  assert.ok(matches('\u202BAI \u2068כלי\u2069 \u200Fעזר\u202C', 'כלי עזר'));
  assert.ok(matches('כלי עזר', '\u200Fכלי\u200E עזר\u202C'));
  assert.ok(matches('a well\u00ADknown wo\u2060rd', 'wellknown word'));
  assert.ok(matches('two\u00A0words', 'two words'), 'a space that does not break');
  // vowel points and accents; the signs of Hebrew typesetting, where the keyboard has ' " and -
  assert.ok(matches('שָׁלוֹם עולם', 'שלום'));
  assert.ok(matches('Café menu', 'cafe') && matches('Cafe menu', 'café'));
  assert.ok(matches('דו\u05F4ח צ\u05F3ק בית\u05BEספר', 'דו"ח צ\'ק בית-ספר'));
  assert.ok(matches('İstanbul GUIDE', 'istanbul guide'), 'a capital that gets longer in small');
});

test('nothing typed, or only spaces and invisible marks, is no search', () => {
  for (const query of ['', '   ', '\t\n', '\u200F \u202B']) assert.deepEqual(searchWords(query), [], JSON.stringify(query));
  assert.ok(titleMatches('anything', []));
});

test('the found words are marked, and the pieces are always the whole title', () => {
  const parts = (title: string, query: string) => titleParts(title, searchWords(query));
  const marked = (title: string, query: string): string => parts(title, query).map((p) => (p.hit ? `[${p.text}]` : p.text)).join('');
  assert.equal(marked('Weather widget: add a dark theme', 'THE'), 'Wea[the]r widget: add a dark [the]me');
  assert.equal(marked('Work: תכנון מסלול אופניים', 'מסלול work'), '[Work]: תכנון [מסלול] אופניים');
  assert.equal(marked('banana', 'ana'), 'b[anana]', 'found places that overlap');
  assert.equal(marked('widget', 'wid get'), '[widget]', 'found places that touch');
  assert.equal(marked('plain', ''), 'plain');
  // titles that are longer than what is compared: a letter keeps its points and accents, an emoji its parts
  assert.equal(marked('❤\uFE0F Health log', 'health'), '❤\uFE0F [Health] log');
  assert.equal(marked('\u200Fכלי\u200E עזר \u202Blist\u202C', 'עזר LIST'), '\u200Fכלי\u200E [עזר] \u202B[list]\u202C');
  assert.equal(marked('שָׁלוֹם עולם', 'עולם'), 'שָׁלוֹם [עולם]');
  assert.equal(marked('שָׁלוֹם עולם', 'שלום'), '[שָׁלוֹם] עולם');
  assert.equal(marked('Cafe\u0301 menu', 'cafe menu'), '[Cafe\u0301] [menu]');
  assert.equal(marked('Cafe\u0301 menu', 'caf'), '[Caf]e\u0301 menu');
  assert.equal(marked('Café menu', 'cafe\u0301'), '[Café] menu');
  assert.equal(marked('to the 👨\u200D👩\u200D👧 trip', '👩 trip'), 'to the [👨\u200D👩\u200D👧] [trip]');
  for (const s of SCENARIOS.map(stateOf)) for (const { title } of s.accounts.flatMap((a) => a.tasks)) {
    for (const query of ['', 'a', 'ה', 'the ל', title]) assert.equal(parts(title, query).map((p) => p.text).join(''), title);
  }
});

// ---- the list of one account ----------------------------------------------------------------------------------

const accountPanel = async (s: AppState, id: string, more: object = {}): Promise<Page> =>
  openPage('AccountPanel', 'components/AccountPanel.tsx', { account: accountOf(s, id), phase: 'in', onClose() {}, onAdd() {}, onEditing() {}, ...more });
/** The titles of the rows that are there (in this part of the page), as the page shows them. */
const titles = (p: Page, part?: PageNode): string[] => (part ? within(part) : p.all('task__title', 'class')).filter((n) => n.getAttribute('class') === 'task__title').map((n) => p.text(n));
const field = (p: Page): PageNode | undefined => p.all('search-field')[0];
const without = (list: string[]): string[] => list.map((x) => x.replaceAll(' ', ''));

test('one account: what is typed narrows its list, clearing brings all of it back', async () => {
  for (const lang of LANGS) {
    const say = dictionaries()[lang];
    const s = stateOf('normal');
    const all = accountOf(s, ACC_A).tasks.map((x) => x.title);
    const p = await accountPanel(s, ACC_A);
    p.show(s, lang);
    assert.deepEqual(titles(p), all);
    assert.deepEqual([field(p)!.getAttribute('placeholder'), field(p)!.getAttribute('aria-label')], [say['search.placeholder'], say['search.label.account']]);
    assert.equal(p.all('search-clear').length, 0, 'nothing to clear yet');

    p.type(field(p), ' GUIDE  museum');
    // the stand-in page puts a space between the pieces of a title
    assert.deepEqual(without(titles(p)), without(['Translate the museum guide to Spanish']));
    assert.equal(p.text(p.all('num eyebrow__count', 'class')[0]), '1');
    p.type(field(p), 'סינון מפה');
    assert.deepEqual(without(titles(p)), without([all[3]]));

    p.type(field(p), 'צפרדע');
    assert.deepEqual([titles(p), p.text(p.all('search-none')[0])], [[], say['search.none']]);
    assert.ok(!p.text().includes(say['panel.no_tasks']), 'the account has conversations');

    assert.equal(p.all('search-clear')[0].getAttribute('aria-label'), say['search.clear']);
    p.click(p.all('search-clear')[0]);
    assert.deepEqual([titles(p), p.all('search-none').length, p.all('search-clear').length], [all, 0, 0]);
    p.type(field(p), '   ');
    assert.deepEqual(titles(p), all, 'only spaces are no search');
    assert.deepEqual(p.sent, [], 'a search asks the engine for nothing');
  }
});

test('one account: every conversation is found by what its row shows, also one without a name of its own', async () => {
  const s = stateOf('skipsent');
  // what the engine puts there when a conversation has no title: the folder, the start of the id, the program
  accountOf(s, ACC_A).tasks.forEach((x, i) => { x.title = ['weather-widget', '22222222', 'מפה', 'Trail map'][i]; });
  accountOf(s, ACC_C).tasks[0].title = 'Codex';
  for (const id of [ACC_A, ACC_B, ACC_C]) {
    const p = await accountPanel(s, id);
    p.show(s);
    const shown = titles(p);
    assert.equal(shown.length, accountOf(s, id).tasks.length);
    for (const title of shown) {
      p.type(field(p), title);
      assert.ok(without(titles(p)).includes(title.replaceAll(' ', '')), title);
    }
  }
});

test('one account: without conversations there is nothing to search, and no field', async () => {
  const s = stateOf('normal');
  assert.equal(accountOf(s, ACC_C).tasks.length, 0);
  const p = await accountPanel(s, ACC_C);
  p.show(s);
  assert.equal(p.all('search-field').length, 0);
  assert.ok(p.text().includes(dictionaries().en['panel.no_tasks']));
});

test('one account: a search keeps the marks, and "mark all" marks only what it shows', async () => {
  const s = createMockEngine('handoffs', { frozen: true, continueRoute: 'P' }).getState();
  const [first, second] = accountOf(s, ACC_A).tasks.filter((x) => s.transfers.some((tr) => tr.toAccountId === ACC_A && tr.taskId === x.id && tr.canStart));
  const p = await accountPanel(s, ACC_A);
  p.show(s);
  p.type(field(p), first.title);
  p.click(p.all('mark-waiting')[0]);
  p.type(field(p), second.title);
  assert.equal(p.all('markbar').length, 1);
  p.click(p.all('continue-marked')[0]);
  assert.deepEqual(p.sent, [{ type: 'tasks.continue', accountId: ACC_A, taskIds: [first.id] }]);
});

// ---- all accounts ---------------------------------------------------------------------------------------------

const searchPanel = async (): Promise<Page> => openPage('SearchPanel', 'components/SearchPanel.tsx', { phase: 'in', onClose() {}, onAdd() {} });
/** The accounts with something found: the id, and the titles under its name. */
const groups = (p: Page): Array<[string, string[]]> => [ACC_A, ACC_B, ACC_C].flatMap((id) => p.all(id, 'data-account').map((g): [string, string[]] => [id, without(titles(p, g))]));

test('all accounts: a hint first, then what matches under the name of each account, or one line', async () => {
  for (const lang of LANGS) {
    const say = dictionaries()[lang];
    const s = stateOf('skipsent');
    s.settings.accounts[ACC_B] = { label: 'Side project', enabled: true, hidden: false };
    const p = await searchPanel();
    p.show(s, lang);
    assert.ok(p.text().includes(say['search.title']));
    assert.equal(field(p)!.getAttribute('aria-label'), say['search.label.all']);
    assert.deepEqual([p.text(p.all('search-hint')[0]), groups(p), p.all('search-none').length], [say['search.hint'], [], 0]);

    p.type(field(p), 'מסלול');
    const [ofClaude, ofCodex] = [accountOf(s, ACC_A).tasks[3].title, accountOf(s, ACC_C).tasks[1].title];
    assert.deepEqual(groups(p), [[ACC_A, without([ofClaude])], [ACC_C, without([ofCodex])]], 'Claude and Codex');
    assert.equal(p.all('search-hint').length, 0);
    for (const id of [ACC_A, ACC_C]) assert.ok(p.text(p.all(id, 'data-account')[0]).includes(accountLabel(s, id)));

    p.type(field(p), 'playback PODCAST');
    assert.deepEqual(groups(p), [[ACC_B, without([accountOf(s, ACC_B).tasks[2].title])]]);
    assert.ok(p.text(p.all(ACC_B, 'data-account')[0]).includes('Side project'), 'the name the user gave');

    p.type(field(p), 'penguin');
    assert.deepEqual([groups(p), p.text(p.all('search-none')[0])], [[], say['search.none']]);
    p.click(p.all('search-clear')[0]);
    assert.deepEqual([groups(p), p.all('search-none').length, p.all('search-hint').length], [[], 0, 1]);
    assert.deepEqual(p.sent, []);
  }
});

test('all accounts: a found row has the buttons of the account panel, and acts in its own account', async () => {
  const s = stateOf('normal');
  // after a move the same conversation is under two accounts
  const id = accountOf(s, ACC_A).tasks[2].id;
  accountOf(s, ACC_B).tasks.push({ ...accountOf(s, ACC_A).tasks[2], accountId: ACC_B });
  const p = await searchPanel();
  p.show(s);
  p.type(field(p), 'museum');
  assert.deepEqual(groups(p).map(([account]) => account), [ACC_A, ACC_B]);

  const account = await accountPanel(s, ACC_A);
  account.show(s);
  const row = (where: Page, part?: PageNode): string[] => (part ? within(part) : within(where.all('tasks', 'class')[0].childNodes[2])).flatMap((n) => n.getAttribute('data-act') ?? []);
  const inB = p.all(ACC_B, 'data-account')[0];
  assert.deepEqual(row(p, inB), row(account));

  const button = (act: string): PageNode => within(inB).find((n) => n.getAttribute('data-act') === act)!;
  p.click(within(inB).find((n) => n.getAttribute('aria-label') === dictionaries().en['task.open']));
  p.click(button('task-move'));
  p.click(button('move-target'));
  assert.deepEqual(p.sent, [{ type: 'task.open', taskId: id, accountId: ACC_B }, { type: 'transfer.request', taskId: id, toAccountId: ACC_A, fromAccountId: ACC_B }]);
  for (const a of p.sent) assert.ok(validAction(a));
});

test('all accounts: an account that the user hid is not searched, as it has no panel either', async () => {
  const s = stateOf('normal');
  s.settings.accounts[ACC_B] = { label: null, enabled: true, hidden: true };
  const p = await searchPanel();
  p.show(s);
  p.type(field(p), 'the');
  assert.deepEqual(groups(p).map(([id]) => id), [ACC_A]);
});

test('the bar always has the button of the search, also without an account', async () => {
  for (const name of ['normal', 'single', 'empty', 'many'] as const) {
    const opened: unknown[] = [];
    const p = await openPage('Bar', 'components/Bar.tsx', { phase: 'in', panel: null, onPanel: (x: unknown) => void opened.push(x) });
    p.show(stateOf(name), 'he');
    assert.equal(p.all('search')[0].getAttribute('title'), dictionaries().he['bar.search']);
    p.click(p.all('search')[0]);
    assert.deepEqual(opened, [{ kind: 'search' }], name);
  }
});

test('all accounts: other words can take an account out of the list, its marks are there when it comes back', async () => {
  const s = createMockEngine('handoffs', { frozen: true, continueRoute: 'P' }).getState();
  const waiting = accountOf(s, ACC_A).tasks.find((x) => s.transfers.some((tr) => tr.toAccountId === ACC_A && tr.taskId === x.id && tr.canStart))!;
  const p = await searchPanel();
  p.show(s);
  p.type(field(p), waiting.title);
  p.click(p.all('mark-waiting')[0]);
  p.type(field(p), 'penguin');
  assert.deepEqual([groups(p), p.all('markbar').length], [[], 0]);
  p.type(field(p), waiting.title);
  p.click(p.all('continue-marked')[0]);
  assert.deepEqual(p.sent, [{ type: 'tasks.continue', accountId: ACC_A, taskIds: [waiting.id] }]);
  assert.equal(p.all('markbar').length, 0);
});

// ---- in the browser, with a stand-in for the app behind the page: it keeps everything the page hands over -----

const ROOT = resolve(import.meta.dirname, '..', '..');
const CHROME = [
  process.env.SHIFT_CHROME,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && existsSync(p));

test('in the browser: Escape, the keyboard, a mouse that leaves, and nothing typed leaves the page', { skip: !CHROME ? 'no Chrome / Edge' : false, timeout: 240_000 }, async (t) => {
  const { createServer } = await import('vite');
  const { chromium } = await import('playwright-core');
  const cacheDir = mkdtempSync(join(tmpdir(), 'shift-search-vite-'));
  const server = await createServer({ configFile: join(ROOT, 'vite.config.ts'), cacheDir, logLevel: 'silent', clearScreen: false, server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null } });
  await server.listen();
  const addr = server.httpServer!.address();
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(async () => { await browser.close(); await server.close(); rmSync(cacheDir, { recursive: true, force: true }); });

  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  const outside: string[] = []; // addresses the page asked for, and what it wrote to its console
  page.on('request', (r) => outside.push(r.url()));
  page.on('console', (m) => outside.push(m.text()));
  const state = stateOf('normal');
  state.settings.display = { ...state.settings.display, revealDelayMs: 0, hideDelayMs: 100 };
  await page.addInitScript(({ state, update }) => {
    const calls: Array<[string, any]> = [];
    const host: Array<(e: object) => void> = [];
    const pages: Array<(s: object) => void> = [];
    const keep = (name: string) => async (what: any) => void calls.push([name, what]);
    Object.assign(window, {
      calls,
      tell: (e: object) => host.forEach((f) => f(e)),
      show: (s: object) => pages.forEach((f) => f(s)),
      shift: {
        getState: async () => state, subscribe: (f: (s: object) => void) => { pages.push(f); return () => {}; }, info: async () => ({ host: 'browser', mock: null, frozen: false, welcome: false }), displays: async () => [],
        dispatch: keep('dispatch'), layout: keep('layout'), copyText: keep('copy'), open: keep('open'),
        onHostEvent: (f: (e: object) => void) => { host.push(f); return () => {}; },
        update: async () => update, onUpdate: () => () => {},
      },
    });
  }, { state, update: NO_UPDATES });
  await page.goto(`http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/index.html`);
  await page.waitForSelector('html[data-ready="1"]', { timeout: 30_000 });

  type Call = [string, any];
  const calls = (): Promise<Call[]> => page.evaluate(() => (window as unknown as { calls: Call[] }).calls);
  const tell = (e: object): Promise<void> => page.evaluate((e) => (window as unknown as { tell(e: object): void }).tell(e), e);
  const show = (s: AppState): Promise<void> => page.evaluate((s) => (window as unknown as { show(s: object): void }).show(s), s);
  const act = (name: string) => page.locator(`[data-act="${name}"]`);
  const input = act('search-field');
  const keyboard = async (): Promise<boolean[]> => (await calls()).filter(([name]) => name === 'layout').map(([, x]) => (x as LayoutRequest).focusable);
  /** Until the page has told the app that the window needs the keyboard, or no longer. */
  const waitKeyboard = async (on: boolean, why: string): Promise<void> => {
    for (let i = 0; i < 150; i++) {
      if ((await keyboard()).at(-1) === on) return;
      await page.waitForTimeout(20);
    }
    assert.fail(`the keyboard is ${on ? 'not taken' : 'kept'}: ${why}`);
  };
  const focused = (): Promise<string | null> => page.evaluate(() => document.activeElement?.getAttribute('data-act') ?? null);
  /** The mouse on the widget, or far from it. */
  const mouse = async (on: boolean): Promise<void> => {
    await page.mouse.move(on ? 640 : 5, on ? 2 : 880);
    await tell({ type: 'hover', inside: on });
  };
  const closed = (): Promise<void> => page.locator('.panel').waitFor({ state: 'detached' });

  await mouse(true);
  await act('search').click();
  await input.waitFor();
  await waitKeyboard(true, 'the search opens ready to type in');
  assert.equal(await focused(), 'search-field');

  // the mouse leaves while the field is in use: everything stays
  await page.keyboard.type('MUSEUM');
  await mouse(false);
  await page.waitForTimeout(700);
  assert.deepEqual([await input.inputValue(), await page.locator('.found .task').count()], ['MUSEUM', 1]);
  assert.equal(await page.locator('.found mark').textContent(), 'museum');
  await mouse(true);

  // Escape: the text first, then the panel
  await page.keyboard.press('Escape');
  await act('search-hint').waitFor();
  assert.deepEqual([await input.inputValue(), await focused()], ['', 'search-field']);
  await page.keyboard.press('Escape');
  await closed();
  await waitKeyboard(false, 'the panel is closed');

  // Tab goes on to the results and their buttons, with the keyboard
  await act('search').click();
  await input.waitFor();
  assert.equal(await input.inputValue(), '', 'closing the panel forgets the search');
  await page.keyboard.type('museum');
  await act('task-move').waitFor();
  await page.keyboard.press('Tab');
  assert.equal(await focused(), 'search-clear');
  await page.keyboard.press('Tab');
  assert.equal(await focused(), 'task-move');
  await page.keyboard.press('Enter');
  await page.locator('.movemenu').waitFor();
  await waitKeyboard(true, 'after a button that was pressed with the keyboard');

  // a click on a result gives the keyboard back, so the app it opens does not close the panel; Escape then comes from outside
  const before = (await calls()).filter(([name]) => name === 'dispatch').length;
  await page.locator('.found .task .ibtn--sm').click();
  await waitKeyboard(false, 'after a click on a button of a result');
  const sent = (await calls()).filter(([name]) => name === 'dispatch').slice(before).map(([, x]) => x);
  assert.deepEqual(sent, [{ type: 'task.open', taskId: accountOf(state, ACC_A).tasks[2].id, accountId: ACC_A, ui: { origin: 'panel' } }]);
  assert.ok(validAction(sent[0]));
  assert.equal(await input.inputValue(), 'museum');
  await tell({ type: 'escape' });
  await act('search-hint').waitFor();
  await input.click();
  await waitKeyboard(true, 'a click into the field');
  await page.keyboard.type('museum');
  await tell({ type: 'outside-click' });
  await closed();

  // one account: opened without the keyboard as before; the field takes it; the name editor and the field hand it over
  await mouse(true); // it was on the field: without the panel the bar would hide before a slow computer clicks
  await page.locator(`.bar [data-account="${ACC_A}"]`).click();
  await input.waitFor();
  await waitKeyboard(false, 'the panel of an account');
  await input.click();
  await waitKeyboard(true, 'the field of an account');
  const from = (await keyboard()).length;
  await page.keyboard.type('museum');
  await page.waitForFunction(() => document.querySelectorAll('.task').length === 1);
  await act('rename').click();
  await act('rename-input').waitFor();
  await page.waitForTimeout(400);
  await input.click();
  await act('rename-input').waitFor({ state: 'detached' });
  await page.waitForTimeout(400);
  assert.ok(!(await keyboard()).slice(from).includes(false), 'the keyboard stayed all the time');
  await act('rename').click();
  await act('rename-input').press('Enter');
  await waitKeyboard(false, 'the name is done, and the field is not in use');
  await input.click();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelectorAll('.task').length === 4);
  assert.equal(await input.inputValue(), '');
  await page.keyboard.press('Escape');
  await closed();

  // a selection that is dragged out of the field leaves it the keyboard
  await mouse(true);
  await act('search').click();
  await input.waitFor();
  await page.keyboard.type('museum');
  await page.locator('.found .task').waitFor();
  const at = (await input.boundingBox())!;
  const dragged = (await keyboard()).length;
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  await page.mouse.down();
  await page.mouse.move(at.x + at.width / 2, at.y + at.height + 40, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  assert.deepEqual([(await keyboard()).slice(dragged).includes(false), await focused()], [false, 'search-field']);

  // a press on the glass, or on the edge of the field, is a press on the field
  for (const press of [() => page.locator('.search svg').first().click(), () => page.locator('.search').click({ position: { x: 3, y: 5 } })]) {
    await page.locator('.panel--search h2').click();
    await waitKeyboard(false, 'a click beside the field');
    await press();
    await waitKeyboard(true, 'a press on the glass or the edge');
    assert.equal(await focused(), 'search-field');
  }

  // Escape that is held down empties the field, and does not close the panel too
  assert.equal(await input.inputValue(), 'museum');
  for (let i = 0; i < 3; i++) await page.keyboard.down('Escape');
  await page.keyboard.up('Escape');
  await page.waitForTimeout(400);
  assert.deepEqual([await input.count(), await input.inputValue()], [1, '']);

  // the field goes with the last conversation of the account, and gives the keyboard back; the search takes it from a field in use
  await page.locator(`.bar [data-account="${ACC_A}"]`).click();
  await waitKeyboard(false, 'from the search to an account');
  await input.click();
  await waitKeyboard(true, 'the field of an account, again');
  const none = structuredClone(state);
  accountOf(none, ACC_A).tasks = [];
  await show(none);
  await input.waitFor({ state: 'detached' });
  await waitKeyboard(false, 'the field is gone');
  await show(state);
  await input.waitFor();
  await page.waitForTimeout(400);
  assert.equal((await keyboard()).at(-1), false, 'a field that comes back is not in use');
  await input.click();
  await waitKeyboard(true, 'the field that came back');
  await act('search').click();
  await act('search-hint').waitFor();
  await page.waitForTimeout(400);
  assert.deepEqual([(await keyboard()).at(-1), await focused()], [true, 'search-field']);
  await page.keyboard.press('Escape');
  await closed();

  // what was typed is in nothing that left the page, and in nothing that a page can keep
  const kept = await page.evaluate(async () => [location.href, document.cookie, { ...localStorage }, { ...sessionStorage }, (await indexedDB.databases()).map((x) => x.name), (await caches.keys())]);
  assert.deepEqual(kept.slice(1), ['', {}, {}, [], []]);
  assert.doesNotMatch(JSON.stringify([await calls(), outside, kept]), /museum/i);
});
