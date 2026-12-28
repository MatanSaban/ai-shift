import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeT, dictionaries } from '../../src/renderer/i18n.ts';
import { agoText, constrainedWindow, firstTarget, folderName, formatPercent, freshText, moveTargets, orderedAccounts, percentHealth, resetShort, resetText, textDir, untilText, windowLabel } from '../../src/renderer/format.ts';
import { buildScenario, FROZEN_NOW, SCENARIOS, ACC_A, ACC_B, ACC_C } from '../../src/mock/scenarios.ts';
import { BRAND } from '../../src/shared/brand.ts';

const he = makeT('he');
const en = makeT('en');
const MIN = 60_000;
const HOUR = 60 * MIN;
const now = FROZEN_NOW; // Monday 2026-12-07 14:20 local

test('reset text: minutes, hours, today, tomorrow, weekday', () => {
  assert.equal(resetText(he, now + 25 * MIN, now), 'בעוד 25 דק׳');
  assert.equal(resetText(he, now + 3 * HOUR + 10 * MIN, now), 'בעוד 3 ש׳');
  assert.equal(resetText(he, new Date(2026, 11, 8, 9, 0).getTime(), now), 'מתאפס מחר 09:00');
  assert.equal(resetText(he, new Date(2026, 11, 10, 18, 0).getTime(), now), 'מתאפס ביום ה׳ 18:00');
  assert.equal(resetText(he, new Date(2026, 11, 12, 18, 0).getTime(), now), 'מתאפס בשבת 18:00');
  assert.equal(resetText(he, null, now), 'זמן איפוס לא ידוע');
  assert.equal(resetText(en, new Date(2026, 11, 14, 18, 0).getTime(), now), 'resets Mon 18:00');
  assert.equal(resetShort(he, null, now), '');
});

test('freshness and ago', () => {
  assert.equal(freshText(he, now - 4 * MIN, now), 'עודכן לפני 4 דק׳');
  assert.equal(freshText(he, now - 20_000, now), 'עודכן עכשיו');
  assert.equal(agoText(he, now - 3 * HOUR, now), 'לפני 3 ש׳');
  assert.equal(agoText(en, now - 26 * HOUR, now), 'yesterday');
  assert.equal(freshText(en, null, now), 'not updated yet');
});

test('until text for blocked accounts', () => {
  assert.equal(untilText(he, new Date(2026, 11, 7, 18, 0).getTime(), now), '18:00');
  assert.equal(untilText(he, new Date(2026, 11, 8, 18, 0).getTime(), now), 'מחר 18:00');
});

test('percent and health thresholds (warn from 75)', () => {
  assert.equal(formatPercent(61.6), '62%');
  assert.equal(formatPercent(null), '-');
  assert.equal(percentHealth(74), 'ok');
  assert.equal(percentHealth(75), 'warn');
  assert.equal(percentHealth(100), 'exhausted');
  assert.equal(percentHealth(null), 'unknown');
});

test('window labels from window minutes', () => {
  const s = buildScenario('normal', now);
  const c = s.accounts.find((a) => a.id === ACC_C)!;
  assert.equal(windowLabel(he, c.usage.windows[0]), 'שבועי');
  assert.equal(windowLabel(he, c.usage.windows[1]), '5 שעות · GPT-5.3-Codex-Spark');
  assert.equal(windowLabel(he, s.accounts[0].usage.windows[0]), 'חלון 5 שעות');
  assert.equal(windowLabel(en, s.accounts[0].usage.windows[2]), 'Weekly · Fable');
});

test('most constrained window: exhausted first, then highest percent', () => {
  const s = buildScenario('exhausted', now);
  const a = s.accounts.find((x) => x.id === ACC_A)!;
  assert.equal(constrainedWindow(a)!.id, 'seven_day');
  const n = buildScenario('normal', now).accounts.find((x) => x.id === ACC_A)!;
  assert.equal(constrainedWindow(n)!.id, 'seven_day');
});

test('move targets follow the order and skip blocked / disabled accounts', () => {
  const s = buildScenario('exhausted', now);
  const b = s.accounts.find((x) => x.id === ACC_B)!;
  const targets = moveTargets(s, b.tasks[0]);
  assert.deepEqual(targets.map((t) => [t.account.id, t.available]), [[ACC_A, false], [ACC_C, true]]);
  s.settings.accounts[ACC_C] = { label: null, enabled: false, hidden: false };
  assert.equal(moveTargets(s, b.tasks[0])[1].reason, 'disabled');
  s.settings.transfer.order = [ACC_C, ACC_B, ACC_A];
  assert.deepEqual(orderedAccounts(s).map((a) => a.id), [ACC_C, ACC_B, ACC_A]);
});

test('move menu and suggested target put the same provider first, every account stays listed', () => {
  const s = buildScenario('normal', now);
  const prov = (id: string) => s.accounts.find((a) => a.id === id)!.provider;
  assert.equal(prov(ACC_A), 'claude');
  assert.equal(prov(ACC_B), 'claude');
  assert.equal(prov(ACC_C), 'codex');
  s.settings.transfer.order = [ACC_C, ACC_A, ACC_B];
  const a = s.accounts.find((x) => x.id === ACC_A)!;
  const fake = { ...(a.tasks[0] ?? { id: 'tx', title: 'x', cwd: 'C:\\x', model: null, permissionMode: null, lastActivityAt: 0, status: 'idle', limit: null, transfer: null }), accountId: ACC_A } as Parameters<typeof moveTargets>[1];
  assert.deepEqual(moveTargets(s, fake).map((m) => m.account.id), [ACC_B, ACC_C], 'Claude first although Codex leads the order');
  assert.equal(firstTarget(s, fake)?.id, ACC_B);
  // the other Claude blocked -> Codex is the suggestion, the Claude is still in the menu (disabled)
  s.accounts = s.accounts.map((x) => (x.id === ACC_B ? { ...x, health: 'exhausted' as const } : x));
  assert.deepEqual(moveTargets(s, fake).map((m) => [m.account.id, m.available]), [[ACC_B, false], [ACC_C, true]]);
  assert.equal(firstTarget(s, fake)?.id, ACC_C);
  // a Codex task: Codex accounts first (none other here), then Claude in the user's order
  const fromC = { ...fake, accountId: ACC_C };
  assert.deepEqual(moveTargets(s, fromC).map((m) => m.account.id), [ACC_A, ACC_B]);
});

test('folder name from Windows paths', () => {
  assert.equal(folderName('D:\\Projects\\דמו\\shift'), 'shift');
  assert.equal(folderName(null), '');
});

test('dictionaries: same keys, no em or en dashes', () => {
  const d = dictionaries();
  assert.deepEqual(Object.keys(d.en).sort(), Object.keys(d.he).sort());
  for (const lang of ['he', 'en'] as const) {
    for (const [k, v] of Object.entries(d[lang])) assert.ok(!/[\u2013\u2014]/.test(v), `${lang}:${k} has a dash`);
  }
});

test('the name of the app: whole on one line in the page, and written as it is everywhere else', () => {
  const d = dictionaries();
  let prefixes = 0;
  for (const lang of ['he', 'en'] as const) {
    const keys = (Object.keys(d[lang]) as Parameters<typeof he>[0][]).filter((k) => d[lang][k]!.includes('{app}'));
    assert.ok(keys.length > 20, `${lang}: ${keys.length}`);
    for (const k of keys) {
      const plain = makeT(lang)(k);
      const page = makeT(lang, true)(k);
      assert.ok(plain.includes(BRAND.productName) && !plain.includes('\u2060'), `${lang}:${k} for a message box or the tray`);
      assert.equal(page.replaceAll('\u2060', ''), plain, `${lang}:${k} reads the same`);
      // a new line could start after a hyphen that has no word joiner behind it
      const parts = page.split(BRAND.productName.replaceAll('-', '-\u2060'));
      assert.equal(parts.length, d[lang][k]!.split('{app}').length, `${lang}:${k} the name`);
      for (const before of parts.slice(0, -1)) assert.doesNotMatch(before, /-$/, `${lang}:${k} the prefix before the name`);
      prefixes += parts.slice(0, -1).filter((p) => p.endsWith('-\u2060')).length;
    }
  }
  assert.ok(prefixes > 3, `Hebrew prefixes: ${prefixes}`);
});

test('a Hebrew prefix stays on one line with the Latin word or the value behind it: in the page only', () => {
  let joined = 0;
  for (const [k, text] of Object.entries(dictionaries().he) as [Parameters<typeof he>[0], string][]) {
    const page = makeT('he', true)(k);
    assert.doesNotMatch(page, /[\u05D0-\u05EA]-[A-Za-z{]/, `${k}: a new line could start behind the hyphen`);
    assert.equal(page.replaceAll('\u2060', ''), he(k), `${k} reads the same`);
    assert.ok(!he(k).includes('\u2060') && !text.includes('\u2060'), `${k} for a message box, the tray and the dictionary`);
    joined += page.match(/[\u05D0-\u05EA]-\u2060/g)?.length ?? 0;
  }
  assert.ok(joined > 90, `Hebrew prefixes: ${joined}`);
  assert.equal(makeT('he', true)('notice.limit_target', { to: 'Codex' }), 'אפשר להמשיך אותה ב-\u2060Codex');
});

test('every scenario builds', () => {
  for (const name of SCENARIOS) {
    const s = buildScenario(name, now);
    assert.equal(s.settings.version, 1);
    const expected = ['empty', 'looking', 'nocode', 'refused', 'unreadable'].includes(name) ? 0 : name === 'single' ? 1 : name === 'nocodex' || name === 'notallowed' ? 2 : name === 'pending' ? 5 : name === 'many' ? 6 : name === 'moving' ? 4 : 3;
    assert.equal(s.accounts.length, expected, name);
    for (const a of s.accounts) assert.equal(typeof a.defaultLabel, 'string');
  }
});

test('text direction for mixed Hebrew / Latin runs', () => {
  assert.equal(textDir('Claude · Work', 'rtl'), 'ltr');
  assert.equal(textDir('מסך ההגדרות', 'ltr'), 'rtl');
  assert.equal(textDir('AI-Shift - מסך ההגדרות', 'ltr'), 'rtl');
  assert.equal(textDir('Claude · ראשי', 'rtl'), 'rtl');
  assert.equal(textDir('Claude · ראשי', 'ltr'), 'ltr');
  assert.equal(textDir('62%', 'rtl'), 'ltr');
});
