// "sign in again" below the programs in the panel of a connected Claude account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validAction } from '../../src/main/actions.ts';
import { canSignInAgain } from '../../src/renderer/format.ts';
import { dictionaries, makeT } from '../../src/renderer/i18n.ts';
import { ACC_A, ACC_B, ACC_C, buildScenario, FROZEN_NOW, pendingAccount } from '../../src/mock/scenarios.ts';

const TEXT = dictionaries();

const CHROME = [
  process.env.SHIFT_CHROME,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && existsSync(p));

test('offered only for a connected Claude seat', () => {
  const by = (scenario: 'normal' | 'noseat', id: string) => buildScenario(scenario, FROZEN_NOW).accounts.find((a) => a.id === id)!;
  assert.equal(canSignInAgain(by('normal', ACC_A)), true);
  assert.equal(canSignInAgain(by('normal', ACC_C)), false, 'Codex: a sign-in to another account cannot be told apart there');
  assert.equal(canSignInAgain(by('noseat', ACC_A)), false, 'not connected: the connect note is shown instead');
  assert.equal(canSignInAgain(by('noseat', ACC_B)), false, 'wrong account: same');
  assert.equal(canSignInAgain(pendingAccount('claude:new-AIShift3', 'claude', 'x')), false);
});

test('texts in both languages, no em or en dashes', () => {
  for (const d of [TEXT.he, TEXT.en]) for (const k of ['seat.again', 'seat.again.tip', 'seat.explain.2']) {
    const s = d[k];
    assert.ok(s, k);
    assert.doesNotMatch(s, /[\u2013\u2014]/);
  }
});

test('in the browser: the button sends seat.connect once, the line about the browser appears, no row moves', { skip: !CHROME ? 'no Chrome / Edge' : false, timeout: 120_000 }, async (t) => {
  const { createServer } = await import('vite');
  const { chromium } = await import('playwright-core');
  const ROOT = resolve(import.meta.dirname, '..', '..');
  const cacheDir = mkdtempSync(join(tmpdir(), 'shift-r17-vite-'));
  const server = await createServer({ configFile: join(ROOT, 'vite.config.ts'), cacheDir, logLevel: 'silent', clearScreen: false, server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null } });
  await server.listen();
  const addr = server.httpServer!.address();
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(async () => { await browser.close(); await server.close(); rmSync(cacheDir, { recursive: true, force: true }); });
  const open = async (query: string) => {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    await page.goto(`http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/index.html?${query}&toasts=0&freeze=1`);
    await page.waitForSelector('html[data-ready="1"]', { timeout: 30_000 });
    return page;
  };
  for (const lang of ['he', 'en'] as const) {
    const page = await open(`mock=normal&view=account&account=${ACC_B}&lang=${lang}`);
    const sent: Array<Record<string, any>> = [];
    page.on('console', async (m) => { if (m.text().startsWith('[ai-shift mock] dispatch')) sent.push(await m.args()[1].jsonValue()); });
    const rows = () => page.evaluate(() => {
      const top = document.querySelector('.panel__col--usage')!.scrollTop; // the column may scroll to show the new line
      return [...document.querySelectorAll('.surface')].map((x) => { const r = x.getBoundingClientRect(); return [Math.round(r.top + top), Math.round(r.height)]; });
    });
    const before = await rows();
    assert.ok(Math.max(...before.map((r) => r[1])) - Math.min(...before.map((r) => r[1])) <= 4, `${lang}: the seat row is about as high as the others: ${before.map((r) => r[1])}`);
    const btn = page.locator('[data-act="connect-again"]');
    assert.equal(await btn.count(), 1);
    assert.equal((await btn.textContent())?.trim(), TEXT[lang]['seat.again']);
    assert.equal(await btn.getAttribute('title'), TEXT[lang]['seat.again.tip']);
    // inside the column, on one line
    const fit = await page.evaluate(() => {
      const b = document.querySelector('[data-act="connect-again"]')!.getBoundingClientRect();
      const c = document.querySelector('.panel__col--usage')! as HTMLElement;
      const r = c.getBoundingClientRect();
      return b.left >= r.left && b.right <= r.right && c.scrollWidth <= c.clientWidth;
    });
    assert.ok(fit, `${lang}: the button fits the column`);
    assert.equal(await page.locator('[data-act="connect-again-note"]').count(), 0);
    await btn.click();
    await page.waitForSelector('[data-act="connect-again-note"]');
    assert.equal((await page.locator('[data-act="connect-again-note"]').textContent())?.trim(), makeT(lang, true)('seat.explain.2'));
    assert.deepEqual(await rows(), before, `${lang}: no row moved`);
    for (let i = 0; i < 50 && !sent.length; i++) await page.waitForTimeout(20);
    assert.deepEqual(sent, [{ type: 'seat.connect', accountId: ACC_B, ui: { origin: 'panel' } }]);
    assert.ok(validAction(sent[0]));
    await page.context().close();
  }
  // a column longer than the panel (460 px at most): the line is scrolled into view
  const long = await open(`mock=normal&view=account&account=${ACC_A}`);
  await long.addStyleTag({ content: '.panel { max-height: 300px !important; }' });
  await long.locator('[data-act="connect-again"]').click();
  await long.waitForSelector('[data-act="connect-again-note"]');
  await long.waitForFunction(() => document.querySelector('[data-act="connect-again-note"]')!.getBoundingClientRect().bottom <= document.querySelector('.panel')!.getBoundingClientRect().bottom, undefined, { timeout: 5_000 });
  await long.context().close();

  const codex = await open(`mock=normal&view=account&account=${ACC_C}`);
  assert.equal(await codex.locator('[data-act="connect-again"]').count(), 0);
  await codex.context().close();

  // the question before a removal takes more room than its button: under the last account it is scrolled into view
  for (const lang of ['he', 'en'] as const) {
    const page = await open(`mock=pending&view=settings&adv=1&lang=${lang}`);
    const button = page.locator('.acc__remove button').last();
    await button.scrollIntoViewIfNeeded();
    await button.click();
    await page.waitForFunction(() => document.querySelector('.confirm')!.getBoundingClientRect().bottom < document.querySelector('.settings')!.getBoundingClientRect().bottom, undefined, { timeout: 5_000 });
    await page.context().close();
  }
});
