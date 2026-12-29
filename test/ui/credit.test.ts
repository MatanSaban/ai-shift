// The credit at the bottom of the settings: main opens the one address of brand.ts and nothing a page could ask for,
// the line is there in both languages, and it brings nothing from outside. How it looks: scripts/shots.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openPage, type PageNode } from './page.ts';
import { creditAddress, openPlace, type PlaceTools } from '../../src/main/places.ts';
import { buildScenario, FROZEN_NOW } from '../../src/mock/scenarios.ts';
import { dictionaries, makeT } from '../../src/renderer/i18n.ts';
import { CREDIT } from '../../src/shared/brand.ts';

const ADDRESS = 'https://red-ghost.co.il/?ref=ai-shift&utm_source=ai-shift&utm_medium=app&utm_campaign=credit';

/** What main opened, as `path <what>` and `web <address>`. */
function tools(): PlaceTools & { opened: string[] } {
  const opened: string[] = [];
  return {
    opened,
    dataDir: () => 'D:\\data',
    licence: () => 'D:\\app\\LICENSE.txt',
    openPath: async (p) => void opened.push(`path ${p}`),
    openExternal: async (url) => void opened.push(`web ${url}`),
  };
}

test('main opens exactly the address of the credit', async () => {
  const o = tools();
  await openPlace('credit', o);
  assert.deepEqual(o.opened, [`web ${ADDRESS}`]);
});

test('the other places: the data folder, the licence, the repository, and no address that was not decided', async () => {
  const o = tools();
  for (const place of ['data', 'licence', 'homepage', 'repository', 'release']) await openPlace(place, o);
  // no `release`: the test edition looks for no new versions. Its address in the other one: update.test.ts
  assert.deepEqual(o.opened, ['path D:\\data', 'path D:\\app\\LICENSE.txt', 'web https://github.com/MatanSaban/ai-shift']);
});

test('a page cannot make main open anything else: only the names of the places count', async () => {
  const o = tools();
  const asked: unknown[] = [
    'https://example.com/', ADDRESS, `${ADDRESS}&x=1`, 'http://red-ghost.co.il/', 'file:///D:/x.exe', 'D:\\x.exe', 'javascript:alert(1)', 'codex://threads/new',
    'Credit', 'credit ', 'credit https://example.com/', 'release https://example.com/', 'release/v9.9.9', '', 'constructor', 'toString', '__proto__', 'hasOwnProperty',
    ['credit'], { credit: 'https://example.com/' }, { toString: () => 'credit' }, { url: 'https://example.com/' }, 0, true, null, undefined,
  ];
  for (const what of asked) await openPlace(what, o);
  assert.deepEqual(o.opened, []);
});

test('the address is opened only as https on exactly the expected host', () => {
  assert.equal(creditAddress(), ADDRESS);
  const { host } = CREDIT;
  for (const url of [
    `http://${host}/`, `https://${host}:8443/`, `https://www.${host}/`, `https://${host}.example.com/`, `https://${host}@example.com/`, `https://example.com/?u=https://${host}/`,
    `https:\\\\example.com\\${host}`, `file://${host}/x`, `javascript:'https://${host}/'`, `//${host}/`, host, '',
  ]) assert.equal(creditAddress({ host, url }), null, url);
});

test('the sentence is there in both languages, with one place for the logo', () => {
  const texts = dictionaries();
  assert.equal(texts.he['credit.line'], 'נבנה ע"י {by} באהבה עבור הקהילה');
  assert.equal(texts.en['credit.line'], 'Built by {by} with love for the community');
});

test('the settings end with the credit: one link with the whole sentence as its name; a click names the place and nothing else', async () => {
  const calls: unknown[][] = [];
  Object.assign(globalThis, { shift: { open: async (...a: unknown[]) => void calls.push(a) } }); // the bridge of the preload
  const within = (n: PageNode): PageNode[] => [n, ...n.childNodes.flatMap(within)];
  for (const lang of ['he', 'en'] as const) {
    const p = await openPage('SettingsPanel', 'components/SettingsPanel.tsx', { phase: 'in', onClose() {}, onAdd() {}, onWelcome() {} });
    p.show(buildScenario('normal', FROZEN_NOW), lang);
    const [link, ...more] = p.all('open-credit');
    assert.equal(more.length, 0);
    assert.equal(p.all('settings', 'class')[0].childNodes.at(-1), link.parentNode, 'the last part of the settings');
    assert.deepEqual([link.localName, link.getAttribute('role'), link.getAttribute('href')], ['button', 'link', null]);
    assert.equal(link.getAttribute('aria-label'), makeT(lang)('credit.line', { by: 'Red Ghost' }));

    // the words, the logo, the words, the heart
    assert.deepEqual(link.childNodes.map((n) => n.localName), ['span', 'img', 'span', 'svg']);
    assert.equal(p.text(link).trim(), makeT(lang)('credit.line', { by: '' }).replace(/\s+/g, ' '));
    const [, img, , heart] = link.childNodes;
    assert.equal(img.getAttribute('alt'), '', 'its name is in the name of the link');
    assert.equal(heart.getAttribute('aria-hidden'), 'true');
    assert.ok(!JSON.stringify(within(link).map((n) => n.attributes)).includes('http'), 'no address in what is shown');

    calls.length = 0;
    p.click(link);
    assert.deepEqual([calls, p.sent], [[['credit']], []]);
  }
});

test('the logo is a small picture of the app with nothing in it but the picture', () => {
  const png = fs.readFileSync(new URL('../../assets/red-ghost-logo.png', import.meta.url));
  assert.ok(png.length < 12_000, String(png.length));
  const parts = new Set<string>();
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) parts.add(png.toString('latin1', at + 4, at + 8));
  assert.deepEqual([...parts], ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'], 'no text, no date, no profile');
});

test('main.ts hands what the page asks for to openPlace, and opens no address by itself', () => {
  const src = fs.readFileSync(new URL('../../src/main/main.ts', import.meta.url), 'utf8');
  assert.match(src, /ipcMain\.handle\('shift:open', async \(e, what: unknown\) => \{\s+if \(!mine\(e\)\) return;\s+await openPlace\(what, \{/);
  // the launcher (claude: and codex: only) and openPlace
  assert.equal(src.split('shell.openExternal(').length - 1, 2);
});
