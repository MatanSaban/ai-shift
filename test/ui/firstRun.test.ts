// The first start and the simple cases: the language of Windows, the first-run card, no account at all, one account,
// allowing an account to get conversations, disconnecting, the settings with their Advanced and About parts, and what
// the texts may say. The browser part is the real renderer over the Vite dev server with the mock engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AppState } from '../../src/shared/contract.ts';
import { validAction } from '../../src/main/actions.ts';
import { displayLanguage, languageOf } from '../../src/main/displayLanguage.ts';
import { isPrivateCopy, isPrivatePath } from '../../src/main/privateCopy.ts';
import { cannotAdd, emptyBar, hasSecondAccount, limitChoicePatch, moveTargets, movesByItself, needsConnect, noSignIn, targetName } from '../../src/renderer/format.ts';
import { dictionaries, makeT } from '../../src/renderer/i18n.ts';
import { ACC_A, ACC_B, ACC_C, buildScenario, FROZEN_NOW } from '../../src/mock/scenarios.ts';
import { tempDir } from '../engine/core/tmp.ts';

const TEXT = dictionaries();
const ROOT = resolve(import.meta.dirname, '..', '..');
const CHROME = [
  process.env.SHIFT_CHROME,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && existsSync(p));

test('the language of Windows: Hebrew is Hebrew, every other one English', () => {
  assert.equal(languageOf(0x040d), 'he');
  for (const id of [0x0409, 0x0809, 0x0419, 0x040c, 0x0401, 0x040b, 0]) assert.equal(languageOf(id), 'en', id.toString(16));
  assert.ok(['he', 'en'].includes(displayLanguage()));
});

test('a private copy of the data is known by the real path of a file in it', () => {
  const inside = 'D:\\Home\\demo\\AppData\\Local\\Packages\\Demo.App_abc123\\LocalCache\\Local\\AI-Shift';
  assert.equal(isPrivatePath(inside), true);
  assert.equal(isPrivatePath(inside.toLowerCase()), true);
  for (const p of [
    'D:\\Home\\demo\\AppData\\Local\\AI-Shift',
    'D:\\Home\\demo\\AppData\\Local\\Packages\\AI-Shift',
    'D:\\Home\\demo\\AppData\\Local\\Packages\\Demo.App_abc123\\LocalCache\\Roaming\\AI-Shift',
    `${inside}\\seats`,
  ]) assert.equal(isPrivatePath(p), false, p);
  // a normal folder, and one that is not there: no, and nothing stays behind
  const dir = tempDir('shift-private-');
  assert.equal(isPrivateCopy(dir), false);
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(isPrivateCopy(join(dir, 'none')), false);
});

test('no account: the bar says which of the reasons it is', () => {
  const state = (o: Partial<AppState>): AppState => ({ ...buildScenario('empty', FROZEN_NOW), ...o });
  const title = (o: Partial<AppState>) => emptyBar(state(o)).title;
  assert.equal(title({ found: { claude: 'missing', codex: 'missing' } }), 'bar.empty.title');
  assert.equal(title({ found: { claude: 'looking', codex: 'missing' } }), 'bar.empty.looking');
  assert.equal(title({ found: { claude: 'no_code', codex: 'looking' } }), 'bar.empty.no_code', 'what the user can do now comes first');
  assert.equal(title({ found: { claude: 'refused', codex: 'missing' } }), 'bar.empty.refused');
  assert.equal(title({ found: { claude: 'unreadable', codex: 'missing' } }), 'bar.empty.unreadable', 'not "refused": it is tried again by itself');
  assert.equal(title({ found: { claude: 'unreadable', codex: 'refused' } }), 'bar.empty.refused', 'what does not solve itself comes first');
  assert.equal(title({ found: undefined }), 'bar.empty.failed');
  assert.equal(title({ accounts: buildScenario('normal', FROZEN_NOW).accounts }), 'bar.empty.hidden');
});

test('an account of a program that is not there cannot be added or connected', () => {
  const s = buildScenario('nocodex', FROZEN_NOW);
  assert.deepEqual([cannotAdd(s, 'claude'), cannotAdd(s, 'codex')], [null, 'codex.not_installed']);
  assert.equal(cannotAdd(buildScenario('refused', FROZEN_NOW), 'claude'), 'bar.empty.refused.body');
  const busy: AppState = { ...s, found: { claude: 'unreadable', codex: 'unreadable' } };
  assert.deepEqual([cannotAdd(busy, 'claude'), cannotAdd(busy, 'codex')], ['surface.desktop_unreadable', 'codex.refused_unreadable']);
  assert.equal(cannotAdd(buildScenario('nocode', FROZEN_NOW), 'claude'), null, 'the app is there: a window of its own can open');
  const a = structuredClone(buildScenario('noseat', FROZEN_NOW).accounts.find((x) => x.id === ACC_A)!);
  assert.deepEqual([needsConnect(a), noSignIn(a)], [true, null]);
  a.surfaces = a.surfaces.map((x) => (x.kind === 'claude_cli' ? { ...x, ready: false, detail: 'surface.no_cli' } : x));
  assert.deepEqual([needsConnect(a), noSignIn(a)], [false, 'surface.no_cli'], 'no button that can only fail');
});

test('one account has nothing to move to; a pending one is not a second account yet', () => {
  const one = buildScenario('single', FROZEN_NOW);
  assert.equal(hasSecondAccount(one), false);
  one.settings.transfer.onLimit = 'auto';
  assert.equal(movesByItself(one), false, 'nothing to pause');
  one.accounts.push(...buildScenario('pending', FROZEN_NOW).accounts.filter((a) => a.pending));
  assert.equal(hasSecondAccount(one), false);
  assert.equal(hasSecondAccount(buildScenario('normal', FROZEN_NOW)), true);
});

test('the move menu: an account that was not allowed says so, and the company is named when it is another one', () => {
  const s = buildScenario('notallowed', FROZEN_NOW);
  assert.deepEqual(moveTargets(s, s.accounts.find((a) => a.id === ACC_A)!.tasks[0]).map((x) => [x.account.id, x.available, x.reason]), [[ACC_C, false, 'not_allowed']]);
  const n = buildScenario('normal', FROZEN_NOW);
  const [b, c] = [ACC_B, ACC_C].map((id) => n.accounts.find((a) => a.id === id)!);
  assert.equal(targetName(n, b, 'claude'), b.label);
  assert.equal(targetName(n, c, 'claude'), `${c.label} (OpenAI)`);
  assert.equal(targetName(n, b, 'codex'), `${b.label} (Anthropic)`);
});

test('one choice for a limit: every answer also ends a pause and leaves the rest as it was', () => {
  const { settings } = buildScenario('normal', FROZEN_NOW);
  settings.transfer = { ...settings.transfer, enabled: false, countdownSec: 33 };
  for (const c of ['off', 'ask', 'auto'] as const) assert.deepEqual(limitChoicePatch(settings, c).transfer, { ...settings.transfer, enabled: true, onLimit: c });
});

// ---- the texts ----------------------------------------------------------------------------------------------

const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
});

test('every reason the engine can give has a text in both languages', () => {
  // the two details of a finished move, which nothing shows
  const silent = new Set(['transfer.draft_sent', 'transfer.draft_marked_sent']);
  // action types and file names look the same
  const other = new Set(['codex.exe', 'codex.db', 'activity.json']);
  const missing: string[] = [];
  for (const file of files(join(ROOT, 'src', 'engine'))) {
    const text = readFileSync(file, 'utf8');
    for (const [, k] of text.matchAll(/'((?:account|transfer|codex|surface|usage|copy|seat|notice|provider)\.[a-z0-9_.]+)'/g)) {
      if (silent.has(k) || other.has(k) || k in TEXT.he) continue;
      if (text.includes(`case '${k}'`) || text.includes(`=== '${k}'`)) continue;
      missing.push(`${k} (${file.slice(ROOT.length + 1)})`);
    }
  }
  assert.deepEqual(missing, []);
});

test('no internal word, no typographic symbol, no order in the masculine form in the texts', () => {
  for (const [lang, d] of Object.entries(TEXT)) for (const [k, v] of Object.entries(d)) {
    assert.doesNotMatch(v, /\bseats?\b|מושב|\bJSON\b|\btoken|jailbreak|bypass/i, `${lang}:${k}`);
    // the font of the page: Hebrew, basic Latin, the middle dot
    assert.doesNotMatch(v, /[^\u0020-\u007E\u05D0-\u05EA\u05F3\u05F4\u00B7\n]/, `${lang}:${k}: ${v}`);
    if (k !== 'app.name') assert.doesNotMatch(v, /AI-Shift/, `${lang}:${k}: the name is {app}`);
  }
  const orders = /(^|[\s"(])(לחץ|בחר|התחבר|הזן|פתח|סגור|אשר|בטל|נסה|דלג|שלח|הוסף|הסר|העבר|הפעל|התקן|בדוק)(?=$|[\s.,!")])/;
  for (const [k, v] of Object.entries(TEXT.he)) assert.doesNotMatch(v, orders, k);
});

test('a Hebrew text never puts two Latin names side by side with only a sign between them: the page would turn them round', () => {
  for (const [k, v] of Object.entries(TEXT.he)) assert.doesNotMatch(v, /[A-Za-z][.,:;?!)]+ (\{app\}|Claude|Codex|Windows)/, k);
});

// ---- in the browser -----------------------------------------------------------------------------------------

test('in the browser: the first-run card, one account, allowing, disconnecting, settings', { skip: !CHROME ? 'no Chrome / Edge' : false, timeout: 120_000 }, async (t) => {
  const { createServer } = await import('vite');
  const { chromium } = await import('playwright-core');
  const cacheDir = mkdtempSync(join(tmpdir(), 'shift-first-vite-'));
  const server = await createServer({ configFile: join(ROOT, 'vite.config.ts'), cacheDir, logLevel: 'silent', clearScreen: false, server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null } });
  await server.listen();
  const addr = server.httpServer!.address();
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(async () => { await browser.close(); await server.close(); rmSync(cacheDir, { recursive: true, force: true }); });
  const open = async (query: string) => {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    const sent: Array<Record<string, any>> = [];
    page.on('console', async (m) => { if (m.text().startsWith('[ai-shift mock] dispatch')) sent.push(await m.args()[1].jsonValue()); });
    await page.goto(`http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/index.html?${query}&freeze=1`);
    await page.waitForSelector('html[data-ready="1"]', { timeout: 30_000 });
    const act = (name: string) => page.locator(`[data-act="${name}"]`);
    const next = async (type: string) => {
      for (let i = 0; i < 100; i++) {
        const a = sent.find((x) => x.type === type);
        if (a) return a;
        await page.waitForTimeout(20);
      }
      throw new Error(`${type} was not sent`);
    };
    return { page, sent, act, next, text: async (sel: string) => ((await page.locator(sel).first().textContent()) ?? '').replaceAll('\u2060', '').trim() };
  };

  for (const lang of ['he', 'en'] as const) {
    const say = makeT(lang);

    // the card of the first start opens by itself and waits for an answer
    const first = await open(`mock=nocode&welcome=1&lang=${lang}`);
    await first.act('welcome').waitFor();
    assert.equal(await first.text('.bar__empty-title'), say('bar.empty.no_code'));
    await first.page.mouse.click(5, 890);
    await first.page.keyboard.press('Escape');
    await first.page.waitForTimeout(300);
    assert.equal(await first.act('welcome').count(), 1, `${lang}: a click somewhere else does not take it away unread`);
    for (const k of ['data.read', 'data.local', 'data.vendors'] as const) assert.ok((await first.text('.welcome')).includes(say(k)), k);
    await first.act('welcome-ok').click();
    await first.act('welcome').waitFor({ state: 'detached' });
    await first.page.context().close();
    const later = await open(`mock=normal&lang=${lang}`);
    assert.equal(await later.act('welcome').count(), 0, 'not at every start');
    await later.page.context().close();

    // one account: no switch and no account to move to, a way to add one
    const one = await open(`mock=single&view=account&account=${ACC_A}&menu=first&toasts=0&lang=${lang}`);
    assert.deepEqual([await one.act('target').count(), await one.act('move-target').count(), await one.act('auto').count()], [0, 0, 0]);
    assert.ok((await one.text('.movemenu')).includes(say('task.one_account')));
    await one.act('menu-add').click();
    await one.page.waitForSelector('.panel--add');
    await one.page.context().close();
    const oneSet = await open(`mock=single&view=settings&toasts=0&lang=${lang}`);
    assert.equal(await oneSet.page.locator('[data-act="on-limit"] .seg__opt:not(:disabled)').count(), 0);
    assert.ok((await oneSet.text('[data-act="one-account"]')).includes(say('settings.one_account')));
    await oneSet.page.context().close();

    // an account that was not allowed yet: one click allows it, from the menu and from the message
    const ask = await open(`mock=notallowed&view=account&account=${ACC_A}&menu=first&toasts=0&lang=${lang}`);
    assert.equal(await ask.act('move-target').count(), 0);
    assert.ok((await ask.text('[data-act="target-allow"]')).includes('Codex (OpenAI)'));
    await ask.act('target-allow').click();
    const allowed = await ask.next('settings.patch');
    assert.equal(allowed.patch.accounts[ACC_C].target, true);
    assert.ok(validAction(allowed));
    await ask.act('move-target').waitFor(); // the same place is now the move
    assert.equal(ask.sent.some((x) => x.type === 'transfer.request'), false);
    await ask.page.context().close();
    const toast = await open(`mock=notallowed&view=bar&toasts=1&lang=${lang}`);
    await toast.act('limit-allow').click();
    assert.equal((await toast.next('settings.patch')).patch.accounts[ACC_C].target, true);
    await toast.act('limit-allow').waitFor({ state: 'detached' });
    await toast.page.context().close();

    // disconnecting asks first and says what goes
    const off = await open(`mock=normal&view=account&account=${ACC_B}&toasts=0&lang=${lang}`);
    await off.act('disconnect').click();
    assert.equal(await off.text('.confirm__text'), say('account.disconnect_confirm_claude'));
    await off.act('disconnect-cancel').click();
    assert.equal(off.sent.length, 0);
    await off.act('disconnect').click();
    await off.act('disconnect-confirm').click();
    const gone = await off.next('account.disconnect');
    assert.equal(gone.accountId, ACC_B);
    assert.ok(validAction(gone));
    await off.act('disconnect').waitFor({ state: 'detached' });
    await off.page.context().close();

    // settings: four rows in front, the rest after a click, About with the introduction
    const set = await open(`mock=normal&view=settings&toasts=0&lang=${lang}`);
    assert.deepEqual([await set.page.locator('#set-prompt').count(), await set.page.locator('.acc').count()], [0, 0]);
    assert.equal(await set.page.locator('.settings > .group').first().locator('.row__label').count(), 4);
    assert.equal(await set.page.locator('[data-act="on-limit"] [aria-checked="true"], [data-act="on-limit"] .is-on').first().textContent(), say('settings.on_limit.ask'));
    await set.page.locator('[data-act="on-limit"] .seg__opt').nth(2).click();
    const choice = await set.next('settings.patch');
    assert.deepEqual([choice.patch.transfer.onLimit, choice.patch.transfer.enabled], ['auto', true]);
    await set.act('auto').waitFor(); // now there is something to pause
    await set.act('advanced').click();
    assert.deepEqual([await set.page.locator('#set-prompt').count(), await set.page.locator('.acc').count(), await set.act('acc-target').count()], [1, 3, 3]);
    assert.ok((await set.text('.about')).includes(say('about.independent')));
    assert.deepEqual([await set.act('open-homepage').count(), await set.act('open-repository').count()], [0, 1], 'a link only for an address that was decided');
    assert.equal(await set.text('[data-act="about-source"]'), say('about.repository.hint'));
    await set.act('show-welcome').click();
    await set.act('welcome').waitFor();
    await set.page.context().close();

    // nothing to add an account with
    const add = await open(`mock=nocodex&view=add&provider=codex&toasts=0&lang=${lang}`);
    assert.equal(await add.text('[data-act="add-problem"]'), say('codex.not_installed'));
    assert.equal(await add.page.locator('.addform__actions .btn--primary').isDisabled(), true);
    await add.page.context().close();
    const busy = await open(`mock=unreadable&view=add&provider=claude&toasts=0&lang=${lang}`);
    assert.deepEqual([await busy.text('.bar__empty-title'), await busy.text('.bar__empty-body')], [say('bar.empty.unreadable'), say('bar.empty.unreadable.body')]);
    assert.equal(await busy.text('[data-act="add-problem"]'), say('surface.desktop_unreadable'));
    await busy.page.context().close();

    // the check of the sign-in takes too long: said beside an account that stays connected
    const slow = await open(`mock=warn&view=account&account=${ACC_A}&toasts=0&lang=${lang}`);
    assert.deepEqual([await slow.page.locator('.notes__row').count(), await slow.text('.notes__row'), await slow.act('connect').count()], [1, say('seat.auth_status_timeout'), 0]);
    await slow.page.context().close();
  }
});
