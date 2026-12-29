// New versions in the page: which card and which lines there are, and the one word that a click says. What the updater
// does is in test/main/update.test.ts. How it looks: scripts/shots.mjs (s5-).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openPage, type Page } from './page.ts';
import { openPlace, releaseAddress } from '../../src/main/places.ts';
import { ROOM } from '../../src/main/update/install.ts';
import { buildScenario, FROZEN_NOW } from '../../src/mock/scenarios.ts';
import { dictionaries, makeT } from '../../src/renderer/i18n.ts';
import { isSticky, updateToast } from '../../src/renderer/toastList.ts';
import { brandOf } from '../../src/shared/brand.ts';
import { NO_UPDATES, type UpdateFailure, type UpdateState } from '../../src/shared/ui-bridge.ts';

const ROOT = resolve(import.meta.dirname, '..', '..');
const CHROME = [
  process.env.SHIFT_CHROME,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && existsSync(p));

const IDLE: UpdateState = { ...NO_UPDATES, supported: true };
const OFFER: UpdateState = { ...IDLE, phase: 'available', card: true, version: '0.1.2', size: 103_334_324, checkedAt: FROZEN_NOW - 2 * 3600_000 };
const failed = (failure: UpdateFailure, more: Partial<UpdateState> = {}): UpdateState => ({ ...IDLE, phase: 'failed', card: true, failure, ...more });
const state = buildScenario('normal', FROZEN_NOW);
const opened: unknown[] = [];
Object.assign(globalThis, { shift: { open: async (what: unknown) => void opened.push(what) } }); // the bridge of the preload

/** The page helper puts a space beside every isolated value, and a name of the app has a joiner in it: neither counts. */
const flat = (text: string): string => text.replace(/[\s\u2060]/g, '');

/** Clicks on everything that belongs to updates, one after the other: what was said to the updater, opened and sent. */
function clicks(p: Page): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const act of p.acts().filter((a) => a.startsWith('update-') && !['update-card', 'update-state'].includes(a))) {
    const before = [p.told.length, opened.length, p.sent.length];
    p.click(p.all(act)[0]);
    out[act] = [...p.told.slice(before[0]), ...opened.slice(before[1]).map((x) => `open ${x}`), ...p.sent.slice(before[2])].join();
  }
  return out;
}

test('update, row 11: a build that looks for no new versions shows no switch, no button, no card and says nothing about it', async () => {
  const about = await openPage('About', 'components/SettingsAbout.tsx', { onWelcome() {} });
  const welcome = await openPage('WelcomePanel', 'components/WelcomePanel.tsx', { phase: 'in', onDone() {} });
  for (const lang of ['he', 'en'] as const) {
    const t = makeT(lang, true);
    const has = (p: Page, text: string): boolean => flat(p.text()).includes(flat(text));
    for (const p of [about, welcome]) {
      p.update = NO_UPDATES;
      p.show(state, lang);
      assert.ok(!p.acts().some((a) => a.startsWith('update')), p.acts().join());
      for (const k of ['update.auto', 'update.check', 'welcome.updates'] as const) assert.ok(!has(p, t(k)), k);
      assert.ok(!p.text().includes('GitHub'));
    }
    assert.equal(about.all('switch', 'role').length, 0);
    about.click(about.all('about-data')[0]);
    assert.ok(has(about, t('data.read')) && !has(about, t('data.updates')));
    about.click(about.all('about-data')[0]);

    // and one that does says so in all three places
    about.update = welcome.update = IDLE;
    about.show(state, lang);
    welcome.show(state, lang);
    assert.ok(has(about, t('update.auto')) && has(about, t('update.auto.hint')) && has(welcome, t('welcome.updates')));
    about.click(about.all('about-data')[0]);
    assert.ok(has(about, t('data.updates')));
    about.click(about.all('about-data')[0]);
  }
  assert.deepEqual(updateToast(NO_UPDATES), []);
});

test('About: how far it is, "Check now", the switch, and the buttons of each phase', async () => {
  const p = await openPage('About', 'components/SettingsAbout.tsx', { onWelcome() {} });
  const t = makeT('en');
  const show = (u: UpdateState): string => {
    p.update = u;
    p.show(state, 'en');
    return p.text(p.all('update-state')[0]).replaceAll('\u2060', '');
  };
  const checked = t('update.checked', { when: t('ago.hours', { n: 2 }) });
  const at = { checkedAt: OFFER.checkedAt };

  assert.equal(show(IDLE), t('update.never'));
  assert.deepEqual(clicks(p), { 'update-check': 'check' });
  assert.equal(show({ ...IDLE, ...at }), checked, 'after a restart it still knows when');
  assert.equal(show({ ...IDLE, ...at, phase: 'checking' }), `${t('update.checking')}${checked}`);
  assert.equal(p.all('update-check')[0].getAttribute('disabled'), 'true');
  assert.equal(show({ ...IDLE, ...at, phase: 'current' }), `${t('update.current')}${checked}`);
  assert.deepEqual(clicks(p), { 'update-check': 'check' });

  assert.equal(show(OFFER), `${t('update.available', { version: '0.1.2' })}${checked}`);
  assert.ok(flat(p.text()).includes(flat(t('update.available.hint', { size: '99 MB' }))));
  assert.deepEqual(clicks(p), { 'update-check': 'check', 'update-install': 'install', 'update-notes': 'open release' });
  show({ ...OFFER, byHand: true });
  assert.ok(p.text().includes(t('update.by_hand')));
  assert.deepEqual(clicks(p), { 'update-check': 'check', 'update-page': 'open release' });

  assert.ok(show({ ...OFFER, phase: 'downloading', percent: 45 }).startsWith(t('update.downloading', { percent: 45 })));
  assert.deepEqual(clicks(p), { 'update-cancel': 'cancel' });
  assert.ok(show({ ...OFFER, phase: 'waiting', waitingFor: 'move' }).startsWith(t('update.waiting.move')));
  assert.ok(show({ ...OFFER, phase: 'waiting', waitingFor: 'fullscreen' }).startsWith(t('update.waiting.fullscreen')));
  assert.deepEqual(clicks(p), { 'update-cancel': 'cancel' });
  assert.ok(show({ ...OFFER, phase: 'installing' }).startsWith(t('update.installing')));
  assert.deepEqual(clicks(p), {}, 'too late for a button');
  assert.equal(show({ ...IDLE, phase: 'updated', version: '0.1.2' }), t('update.done', { version: '0.1.2' }));
  assert.deepEqual(clicks(p), { 'update-check': 'check', 'update-notes': 'open release' });
  assert.equal(show(failed('network')), t('update.failed.network'));
  assert.deepEqual(clicks(p), { 'update-check': 'check' });
  assert.equal(show(failed('damaged', { version: '0.1.2' })), t('update.failed.damaged'));
  assert.deepEqual(clicks(p), { 'update-check': 'check', 'update-retry': 'install' });

  // a button whose click would do nothing yet is off, and only that one
  const off = (u: UpdateState): string[] => (show(u), p.acts().filter((a) => p.all(a)[0].getAttribute('disabled') === 'true'));
  assert.deepEqual([off(OFFER), off(failed('damaged', { version: '0.1.2' }))], [[], []]);
  assert.deepEqual([off({ ...OFFER, checkPause: true }), off({ ...OFFER, installPause: true })], [['update-check'], ['update-install']]);
  assert.deepEqual(off(failed('damaged', { version: '0.1.2', installPause: true })), ['update-retry']);

  // the switch shows the setting and changes nothing else
  const [button] = p.all('switch', 'role');
  assert.equal(button.getAttribute('aria-checked'), 'true');
  p.click(button);
  assert.deepEqual(p.sent, [{ type: 'settings.patch', patch: { updates: { check: false } } }]);
});

test('the card: what it says and which buttons it has, in both languages', async () => {
  const cards: [UpdateState, string, string[], Record<string, string>][] = [
    [OFFER, 'update.available', ['update.available.hint'], { 'update-install': 'install', 'update-notes': 'open release', 'update-later': 'later' }],
    [{ ...OFFER, byHand: true }, 'update.available', ['update.by_hand'], { 'update-page': 'open release', 'update-later': 'later' }],
    [{ ...OFFER, phase: 'downloading', percent: 45 }, 'update.downloading', [], { 'update-cancel': 'cancel' }],
    [{ ...OFFER, phase: 'waiting', waitingFor: 'move' }, 'update.waiting.move', [], { 'update-cancel': 'cancel' }],
    [{ ...OFFER, phase: 'installing' }, 'update.installing', [], {}],
    [{ ...IDLE, phase: 'updated', card: true, version: '0.1.2' }, 'update.done', [], { 'update-notes': 'open release', 'update-later': 'later' }],
    [failed('network'), 'update.failed.network', ['update.failed.still'], { 'update-retry': 'check', 'update-later': 'later' }],
    [failed('network', { version: '0.1.2' }), 'update.failed.network', ['update.failed.still'], { 'update-retry': 'install', 'update-later': 'later' }],
    [failed('space', { version: '0.1.2' }), 'update.failed.space', ['update.failed.still'], { 'update-retry': 'install', 'update-later': 'later' }],
    [failed('damaged', { version: '0.1.2' }), 'update.failed.damaged', ['update.failed.still'], { 'update-retry': 'install', 'update-later': 'later' }],
    [failed('start', { version: '0.1.2' }), 'update.failed.start', ['update.failed.still'], { 'update-retry': 'install', 'update-later': 'later' }],
    [failed('installer', { version: '0.1.2' }), 'update.failed.installer', [], { 'update-retry': 'install', 'update-later': 'later' }],
    [failed('installer'), 'update.failed.installer', [], { 'update-retry': 'check', 'update-later': 'later' }], // told after a restart
    // no "Retry", and above all no way to a download page: this card can be brought about by whoever got into the account
    [failed('refused'), 'update.failed.refused', ['update.failed.still'], { 'update-later': 'later' }],
  ];
  const p = await openPage('ToastCard', 'components/Toasts.tsx');
  for (const lang of ['he', 'en'] as const) {
    const t = makeT(lang);
    const say = (k: string): string => t(k as 'update.done', { version: '0.1.2', percent: 45, size: k === 'update.failed.space' ? '1.5 GB' : '99 MB' });
    for (const [u, text, subs, buttons] of cards) {
      const [toast, ...more] = updateToast(u);
      assert.equal(more.length, 0);
      p.show(state, lang, { toast, onHide() { assert.fail('the updater decides when it goes'); } });
      const shown = flat(p.text(p.all('update-card')[0]));
      for (const k of [text, ...subs]) assert.ok(shown.includes(flat(say(k))), `${lang}: ${k} in "${shown}"`);
      assert.equal(shown.includes(flat(t('update.failed.still'))), subs.includes('update.failed.still'));
      assert.deepEqual(clicks(p), buttons, `${lang}: ${text}`);
      assert.equal(p.all('update-card')[0].getAttribute('role'), u.phase === 'failed' ? 'alert' : u.phase === 'downloading' ? null : 'status');
      // "Retry" is off while the word that it says would do nothing yet
      if (buttons['update-retry']) for (const word of ['check', 'install']) {
        p.show(state, lang, { toast: updateToast({ ...u, [`${word}Pause`]: true })[0], onHide() {} });
        assert.equal(p.all('update-retry')[0].getAttribute('disabled') === 'true', word === buttons['update-retry'], `${lang}: ${text}`);
      }
    }
  }
  assert.deepEqual(p.sent, [], 'nothing goes to the engine');
  assert.equal(ROOM, 1.5 * 1024 ** 3, 'the size in the text is the one that is asked for');
});

test('the card: one from the click to the restart, and only a piece of news folds away by itself', () => {
  const key = (u: UpdateState): string | undefined => updateToast(u)[0]?.key;
  const runs = [{ phase: 'downloading', percent: 1 }, { phase: 'downloading', percent: 99 }, { phase: 'waiting', waitingFor: 'move' }, { phase: 'installing' }] as const;
  assert.equal(new Set(runs.map((r) => key({ ...OFFER, ...r }))).size, 1);
  assert.equal(new Set([OFFER, { ...OFFER, version: '0.1.3' }, { ...OFFER, phase: 'installing' as const }, { ...OFFER, phase: 'updated' as const }, failed('network'), failed('damaged')].map(key)).size, 6, 'something new is a new card');
  for (const phase of ['idle', 'checking', 'current', 'available', 'failed'] as const) assert.deepEqual(updateToast({ ...OFFER, phase, card: false }), [], phase);
  const sticky = (u: UpdateState): boolean => isSticky(updateToast(u)[0]);
  assert.deepEqual([sticky(OFFER), sticky({ ...OFFER, phase: 'updated' })], [false, false]);
  assert.deepEqual([...runs.map((r) => sticky({ ...OFFER, ...r })), sticky(failed('network'))], [true, true, true, true, true]);
});

test('update, row 19: the texts name GitHub and the IP address, and leave the name of the app to {app}', () => {
  const texts = dictionaries();
  for (const lang of ['he', 'en'] as const) {
    for (const k of ['update.auto.hint', 'data.updates']) assert.ok(/GitHub/.test(texts[lang][k]) && /\bIP\b/.test(texts[lang][k]) && texts[lang][k].includes('{app}'), `${lang}:${k}`);
    assert.ok(texts[lang]['welcome.updates'].includes('GitHub') && texts[lang]['welcome.updates'].includes(`"${texts[lang]['about.title']}"`), 'the first-run card says where the switch is');
    const keys = Object.keys(texts[lang]).filter((k) => k.startsWith('update.'));
    assert.ok(keys.length >= 25);
    for (const k of keys) assert.doesNotMatch(texts[lang][k], /https?:|\.exe|sha/i, k);
  }
  // the installer waits up to three minutes for AI-Shift to be gone (installer.nsh), and nothing is on the screen meanwhile
  assert.match(texts.en['update.installing'], /a few minutes/);
  assert.match(texts.he['update.installing'], /כמה דקות/);
  // also said when there was an answer, but one that is older than what was there before (updater.ts)
  assert.match(texts.en['update.failed.network'], /no usable answer/);
  assert.match(texts.he['update.failed.network'], /לא התקבלה תשובה תקינה/);
  assert.match(texts.en['data.local'], /no server of its own/);
  assert.match(texts.he['data.local'], /שרת משלו/);
});

test('the page of the newest release: only on GitHub, and only of an edition that looks there', async () => {
  assert.equal(releaseAddress(brandOf('release')), 'https://github.com/MatanSaban/ai-shift/releases/latest');
  assert.equal(releaseAddress(brandOf('test')), null);
  for (const updateUrl of ['http://github.com/a/b/releases', 'https://github.com.example/a/b/releases', 'https://example.com/github.com', 'http://127.0.0.1:7999', 'file:///C:/x', 'x']) assert.equal(releaseAddress({ updateUrl }), null, updateUrl);
  const out: string[] = [];
  const tool = { dataDir: () => '', licence: () => '', openPath: async (p: string) => void out.push(p), openExternal: async (u: string) => void out.push(u) };
  await openPlace('release', tool);
  assert.deepEqual(out, [], 'this is the test edition');
});

test('update, row 16: main.ts takes one word for the updater from its own page and from nobody else', () => {
  const src = readFileSync(join(ROOT, 'src/main/main.ts'), 'utf8');
  assert.match(src, /ipcMain\.handle\('shift:update', \(e, verb: unknown\) => \(mine\(e\) \? \(updater \? updater\.act\(verb\) : NO_UPDATES\) : null\)\);/);
  assert.equal(src.split("'shift:update'").length - 1, 1);
  assert.match(src, /const source = updateSource\(\);/, 'the address comes from the build');
  assert.match(src, /const updater = source && createUpdater\(\{/, 'without one there is no updater');
  const preload = readFileSync(join(ROOT, 'src/preload/preload.ts'), 'utf8');
  assert.match(preload, /update: \(verb: UpdateVerb\) => ipcRenderer\.invoke\('shift:update', verb\)/);
});

test('update, row 9: main.ts lets the updater see every state of the app', () => {
  // a notice that the settings could not be read can be gone with the next state (`mayLook` in updater.ts): nothing may
  // stand before the call but the end of AI-Shift
  const src = readFileSync(join(ROOT, 'src/main/main.ts'), 'utf8');
  assert.match(src, /engine\.subscribe\(\(s\) => \{\s+if \(stopping\) return;.*\s+state = s;\s+followLoginItem\(s\);\s+updater\?\.look\(\);\s/);
  assert.equal(src.split('engine.subscribe(').length - 1, 1);
});

test('in the browser: the card comes when the updater says so, folds away or stays, and a click says one word', { skip: !CHROME ? 'no Chrome / Edge' : false, timeout: 120_000 }, async (t) => {
  const { createServer } = await import('vite');
  const { chromium } = await import('playwright-core');
  const cacheDir = mkdtempSync(join(tmpdir(), 'shift-update-vite-'));
  const server = await createServer({ configFile: join(ROOT, 'vite.config.ts'), cacheDir, logLevel: 'silent', clearScreen: false, server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null } });
  await server.listen();
  const addr = server.httpServer!.address();
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(async () => { await browser.close(); await server.close(); rmSync(cacheDir, { recursive: true, force: true }); });
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' })).newPage();
  await page.clock.install({ time: FROZEN_NOW });
  // main, as the preload shows it
  await page.addInitScript(({ app, first }) => {
    const w = window as unknown as Record<string, unknown>;
    const told: string[] = (w.told = []);
    const off = () => undefined;
    w.shift = {
      getState: async () => app, subscribe: () => off, dispatch: async () => undefined, displays: async () => [], layout: async () => undefined, onHostEvent: () => off, copyText: async () => undefined,
      info: async () => ({ host: 'browser', mock: null, frozen: false, welcome: false }),
      open: async (what: string) => void told.push(`open ${what}`),
      update: async (verb: string) => (verb === 'get' ? undefined : told.push(verb), first),
      onUpdate: (cb: unknown) => ((w.push = cb), off),
    };
  }, { app: { ...state, notices: [], transfers: [] }, first: IDLE });
  await page.goto(`http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/index.html`);
  await page.waitForSelector('html[data-ready="1"]', { timeout: 30_000 });
  await page.waitForFunction(() => 'push' in window);
  const push = (u: UpdateState): Promise<void> => page.evaluate((x) => (window as unknown as { push(u: unknown): void }).push(x), u);
  const told = (): Promise<string[]> => page.evaluate(() => (window as unknown as { told: string[] }).told);
  const act = (name: string) => page.locator(`[data-act="${name}"]`);
  const say = makeT(state.settings.language);
  const text = async (): Promise<string> => ((await act('update-card').textContent()) ?? '').replaceAll('\u2060', '');
  const later = (ms: number): Promise<void> => page.clock.runFor(ms);

  await later(2000);
  assert.deepEqual([await act('update-card').count(), await page.locator('.bar').count()], [0, 0], 'the strip is closed, and nothing is said');

  await push(OFFER);
  await later(1000);
  await act('update-card').waitFor();
  assert.ok((await text()).includes(say('update.available', { version: '0.1.2' })));
  await later(12_000);
  assert.deepEqual([await act('update-card').count(), await page.locator('.bar').count()], [0, 0], 'it folds away, and the strip closes again');

  await push({ ...OFFER, phase: 'downloading', percent: 3 });
  await later(1000);
  await act('update-card').waitFor();
  await act('update-card').evaluate((el) => el.setAttribute('data-same', '1'));
  await push({ ...OFFER, phase: 'downloading', percent: 40 });
  await later(60_000);
  assert.ok((await text()).includes(say('update.downloading', { percent: 40 })), 'it stays, and follows');
  await push({ ...OFFER, phase: 'waiting', waitingFor: 'move' });
  await later(1000);
  assert.ok((await text()).includes(say('update.waiting.move')));
  assert.equal(await act('update-card').getAttribute('data-same'), '1', 'the same card all the way');
  await act('update-cancel').click();
  await push({ ...OFFER, card: false });
  await later(1000);
  await act('update-card').waitFor({ state: 'detached' });

  await push(failed('damaged', { version: '0.1.2' }));
  await later(60_000);
  await act('update-retry').click();
  await act('update-later').click();
  assert.deepEqual(await told(), ['cancel', 'install', 'later']);
});
