// The credit at the bottom of the settings: main opens the two addresses of brand.ts and nothing a page could ask for,
// the line is there in both languages, and it brings nothing from outside. How it looks: scripts/shots.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openPage, type PageNode } from './page.ts';
import { creditAddress, openPlace, type PlaceTools } from '../../src/main/places.ts';
import { buildScenario, FROZEN_NOW } from '../../src/mock/scenarios.ts';
import { dictionaries, makeT } from '../../src/renderer/i18n.ts';
import { CREDIT, INSTAGRAM } from '../../src/shared/brand.ts';

const ADDRESS = 'https://red-ghost.co.il/?ref=ai-shift&utm_source=ai-shift&utm_medium=app&utm_campaign=credit';
const PERSON = 'https://www.instagram.com/matan_saban/';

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

test('main opens exactly the two addresses of the credit', async () => {
  const o = tools();
  await openPlace('credit', o);
  await openPlace('instagram', o);
  assert.deepEqual(o.opened, [`web ${ADDRESS}`, `web ${PERSON}`]);
});

test('there are these places and no other', () => {
  const src = fs.readFileSync(new URL('../../src/main/places.ts', import.meta.url), 'utf8');
  const [, list] = /const places: Record<Place, .*?> = \{\n(.*?)\n {2}\};/s.exec(src.replaceAll('\r', ''))!;
  assert.deepEqual(list.split('\n').map((l) => /^ {4}(\w+): \(\) => /.exec(l)?.[1]), ['data', 'licence', 'homepage', 'repository', 'credit', 'instagram', 'release']);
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
    'https://example.com/', ADDRESS, `${ADDRESS}&x=1`, PERSON, `${PERSON}reels/`, 'https://www.instagram.com/', 'http://red-ghost.co.il/', 'file:///D:/x.exe', 'D:\\x.exe', 'javascript:alert(1)', 'codex://threads/new',
    'Credit', 'credit ', 'Instagram', 'instagram/', 'credit https://example.com/', 'release https://example.com/', 'release/v9.9.9', '', 'constructor', 'toString', '__proto__', 'hasOwnProperty',
    ['credit'], { credit: 'https://example.com/' }, { toString: () => 'credit' }, { url: 'https://example.com/' }, 0, true, null, undefined,
  ];
  for (const what of asked) await openPlace(what, o);
  assert.deepEqual(o.opened, []);
});

test('the addresses are opened only as https on exactly the expected host', () => {
  assert.equal(creditAddress(), ADDRESS);
  assert.equal(creditAddress(INSTAGRAM), PERSON);
  for (const { host } of [CREDIT, INSTAGRAM]) for (const url of [
    `http://${host}/`, `https://${host}:8443/`, `https://www.${host}/`, `https://${host}.example.com/`, `https://${host}@example.com/`, `https://example.com/?u=https://${host}/`,
    `https:\\\\example.com\\${host}`, `file://${host}/x`, `javascript:'https://${host}/'`, `//${host}/`, host, '',
  ]) assert.equal(creditAddress({ host, url }), null, url);
});

test('the sentence is there in both languages, with one place for the person and one for the logo', () => {
  const texts = dictionaries();
  assert.equal(texts.he['credit.line'], 'נבנה ע"י {person} ו-{by} באהבה עבור הקהילה');
  assert.equal(texts.en['credit.line'], 'Built by {person} and {by} with love for the community');
  assert.deepEqual([texts.he['credit.person'], texts.he['credit.instagram']], ['מתן סבן', 'מתן סבן באינסטגרם']);
  assert.deepEqual([texts.en['credit.person'], texts.en['credit.instagram']], ['Matan Saban', 'Matan Saban on Instagram']);
});

test('the settings end with the credit: the sentence with its two links; a click names the place and nothing else', async () => {
  const calls: unknown[][] = [];
  Object.assign(globalThis, { shift: { open: async (...a: unknown[]) => void calls.push(a) } }); // the bridge of the preload
  const within = (n: PageNode): PageNode[] => [n, ...n.childNodes.flatMap(within)];
  for (const lang of ['he', 'en'] as const) {
    const p = await openPage('SettingsPanel', 'components/SettingsPanel.tsx', { phase: 'in', onClose() {}, onAdd() {}, onWelcome() {} });
    p.show(buildScenario('normal', FROZEN_NOW), lang);
    const [credit, ...more] = p.all('credit', 'class');
    assert.equal(more.length, 0);
    assert.equal(p.all('settings', 'class')[0].childNodes.at(-1), credit, 'the last part of the settings');

    // the order of the sentence: the words, the picture, the name, the words, the logo, the words, the heart
    const t = makeT(lang);
    const shown = within(credit).flatMap((n) => (n.nodeType === 3 ? String(n.data).replaceAll('\u2060', '').trim() : ['img', 'svg'].includes(n.localName) ? n.localName : []));
    assert.deepEqual(shown, lang === 'he'
      ? ['נבנה ע"י', 'img', 'מתן סבן', 'ו-', 'img', 'באהבה עבור הקהילה', 'svg']
      : ['Built by', 'img', 'Matan Saban', 'and', 'img', 'with love for the community', 'svg']);
    assert.equal(p.all('true', 'aria-hidden').filter((n) => within(credit).includes(n)).length, 1, 'the heart');

    const links = within(credit).filter((n) => n.localName === 'button');
    assert.deepEqual(links.map((n) => [n.getAttribute('data-act'), n.getAttribute('role'), n.getAttribute('href'), n.getAttribute('tabindex'), n.getAttribute('aria-label')]), [
      ['open-instagram', 'link', null, null, t('credit.instagram')],
      ['open-credit', 'link', null, null, 'Red Ghost'],
    ]);
    assert.ok(t('credit.instagram').includes(p.text(links[0])), 'what is read out holds what is seen');

    // each link has its own picture, a file of the app (here: inside the bundle), and no address is in what is shown
    const pictures = links.map((n) => within(n).filter((x) => x.localName === 'img'));
    assert.deepEqual(pictures.map((all) => all.map((img) => [img.getAttribute('class'), img.getAttribute('alt'), /^data:image\/\w+/.exec(img.getAttribute('src') ?? '')?.[0]])), [
      [['credit__picture', '', 'data:image/jpeg']],
      [['credit__logo', '', 'data:image/png']],
    ]);
    assert.doesNotMatch(JSON.stringify(within(credit).map((n) => n.attributes)), /https?:|"\/\/|instagram\.com|red-ghost\.co/);

    for (const [i, place] of ['instagram', 'credit'].entries()) {
      calls.length = 0;
      p.click(links[i]);
      assert.deepEqual([calls, p.sent], [[[place]], []]);
    }
  }
});

test('the logo is a small picture of the app with nothing in it but the picture', () => {
  const png = fs.readFileSync(new URL('../../assets/red-ghost-logo.png', import.meta.url));
  assert.ok(png.length < 12_000, String(png.length));
  const parts = new Set<string>();
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) parts.add(png.toString('latin1', at + 4, at + 8));
  assert.deepEqual([...parts], ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'], 'no text, no date, no profile');
});

/** Walks a JPEG to its last byte, and throws at whatever a plain picture does not need. Returns where its parts begin. */
function plainJpeg(jpg: Buffer): Array<{ kind: string; at: number }> {
  const kindAt = (at: number): string => jpg.toString('hex', at, at + 2);
  assert.equal(kindAt(0), 'ffd8');
  // the JFIF header: 16 bytes, and the last two say that it brings no small picture
  assert.deepEqual([kindAt(2), jpg.readUInt16BE(4), jpg.toString('latin1', 6, 11), jpg.readUInt16BE(18)], ['ffe0', 16, 'JFIF\0', 0]);
  const parts: Array<{ kind: string; at: number }> = [];
  let at = 20;
  while (kindAt(at) !== 'ffd9') {
    const kind = kindAt(at);
    // tables, the frame (progressive), scans; no other APPn and no comment, where a camera or a site writes about it
    assert.ok(['ffdb', 'ffc4', 'ffc2', 'ffda'].includes(kind), `${kind || 'the file ends'} at ${at}`);
    parts.push({ kind, at });
    at += 2 + jpg.readUInt16BE(at + 2);
    // the data of a scan has no length: it ends at the first ff that is not written as ff00
    if (kind === 'ffda') while (at < jpg.length && (jpg[at] !== 0xff || jpg[at + 1] === 0)) at++;
  }
  assert.equal(at + 2, jpg.length, 'nothing behind the end');
  assert.equal(parts.filter((p) => p.kind === 'ffc2').length, 1, 'one frame');
  return parts;
}

test('the picture of the person is small too, with nothing in it but the picture', () => {
  const jpg = fs.readFileSync(new URL('../../assets/matan-saban.jpg', import.meta.url));
  assert.ok(jpg.length < 5_000, String(jpg.length));
  const parts = plainJpeg(jpg);
  const scans = parts.filter((p) => p.kind === 'ffda');
  assert.ok(scans.length > 1, 'progressive: several scans');

  // the walk sees what is put into a copy: before any part, so also between two scans, before the end and behind it
  const put = (at: number, what: Buffer): Buffer => Buffer.concat([jpg.subarray(0, at), what, jpg.subarray(at)]);
  const segment = (kind: number): Buffer => Buffer.concat([Buffer.from([0xff, kind, 0, 6]), Buffer.from('note')]);
  const end = jpg.length - 2;
  for (const at of [...parts.map((p) => p.at), end]) {
    for (const kind of [0xe0, 0xe1, 0xe2, 0xed, 0xee, 0xef, 0xfe]) {
      const name = `ff${kind.toString(16)} at ${at}`;
      assert.throws(() => plainJpeg(put(at, segment(kind))), { message: name });
    }
  }
  for (const more of [Buffer.from([0]), segment(0xfe), jpg]) assert.throws(() => plainJpeg(put(jpg.length, more)), /nothing behind the end/);
  assert.throws(() => plainJpeg(jpg.subarray(0, end)), /the file ends/);
});

test('main.ts hands what the page asks for to openPlace, and opens no address by itself', () => {
  const src = fs.readFileSync(new URL('../../src/main/main.ts', import.meta.url), 'utf8');
  assert.match(src, /ipcMain\.handle\('shift:open', async \(e, what: unknown\) => \{\s+if \(!mine\(e\)\) return;\s+await openPlace\(what, \{/);
  // the launcher (claude: and codex: only) and openPlace
  assert.equal(src.split('shell.openExternal(').length - 1, 2);
});
