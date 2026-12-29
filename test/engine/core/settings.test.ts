import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultSettings, mergeSettings, loadSettings, accountEnabled, accountHidden, cleanLabel, DEFAULT_CONTINUE_PROMPT, DEFAULT_CONTINUE_PROMPTS } from '../../../src/engine/settings.ts';

test('defaults', () => {
  const s = defaultSettings('he');
  assert.equal(s.version, 1);
  assert.equal(s.language, 'he');
  assert.deepEqual(
    { ...s.transfer, continuePrompt: undefined },
    { enabled: true, onLimit: 'ask', thresholdPercent: 90, countdownSec: 20, freshnessMin: 30, order: [], claudeMethod: 'claude_desktop', cliPermissionMode: 'default', continuePrompt: undefined },
  );
  assert.equal(s.transfer.continuePrompt, DEFAULT_CONTINUE_PROMPT);
  assert.ok(!/[–—]/.test(DEFAULT_CONTINUE_PROMPT), 'no em / en dashes');
});

test('the language of Windows counts until one was saved, for the default continue prompt too', () => {
  assert.equal(defaultSettings().language, 'en');
  assert.equal(loadSettings({}, 'he').language, 'he');
  assert.equal(loadSettings({ language: 'fr' }, 'he').language, 'he');
  assert.equal(loadSettings({ language: 'en' }, 'he').language, 'en', 'the choice of the user stays');
  assert.equal(loadSettings({}, 'he').transfer.continuePrompt, DEFAULT_CONTINUE_PROMPTS.he);
  assert.equal(loadSettings({}, 'en').transfer.continuePrompt, DEFAULT_CONTINUE_PROMPTS.en);
  // the untouched default follows the language, a text of the user does not
  const he = loadSettings({}, 'he');
  assert.equal(mergeSettings(he, { language: 'en' }).transfer.continuePrompt, DEFAULT_CONTINUE_PROMPTS.en);
  assert.equal(mergeSettings(mergeSettings(he, { transfer: { continuePrompt: 'Go on' } }), { language: 'en' }).transfer.continuePrompt, 'Go on');
  assert.doesNotMatch(DEFAULT_CONTINUE_PROMPTS.he, /[–—]/);
});

test('loadSettings tolerates garbage, unknown and missing fields', () => {
  assert.deepEqual(loadSettings(null), defaultSettings());
  assert.deepEqual(loadSettings('nope'), defaultSettings());
  const s = loadSettings({ version: 7, bogus: 1, transfer: { onLimit: 'sometimes', countdownSec: 'x', freshnessMin: 45, extra: true }, display: 5 });
  assert.equal(s.version, 1);
  assert.equal(s.transfer.onLimit, 'ask');
  assert.equal(s.transfer.countdownSec, 20);
  assert.equal(s.transfer.freshnessMin, 45);
  assert.equal((s as unknown as Record<string, unknown>).bogus, undefined);
  assert.equal((s.transfer as unknown as Record<string, unknown>).extra, undefined);
});

test('mergeSettings: partial patches, clamping, null threshold, order dedupe', () => {
  const base = defaultSettings();
  const s = mergeSettings(base, { transfer: { thresholdPercent: null, countdownSec: 99999, order: ['a', 'b', 'a', 3, ''], cliPermissionMode: 'bypassPermissions' } });
  assert.equal(s.transfer.thresholdPercent, null);
  assert.equal(s.transfer.countdownSec, 600);
  assert.deepEqual(s.transfer.order, ['a', 'b']);
  assert.equal(s.transfer.cliPermissionMode, 'default', 'a bypass mode is never accepted');
  assert.equal(base.transfer.thresholdPercent, 90, 'base is not mutated');
  const s2 = mergeSettings(s, { transfer: { thresholdPercent: 80 } });
  assert.equal(s2.transfer.thresholdPercent, 80);
  assert.deepEqual(s2.transfer.order, ['a', 'b'], 'untouched fields survive');
});

test('the permission mode of a moved session: it asks, unless the user chose otherwise; a stored choice stays', () => {
  const stored = (transfer: object): string => loadSettings(JSON.parse(JSON.stringify({ version: 1, transfer }))).transfer.cliPermissionMode;
  for (const nothing of [{}, { onLimit: 'auto' }, { cliPermissionMode: null }, { cliPermissionMode: 'bypassPermissions' }, { cliPermissionMode: 'dontAsk' }, { cliPermissionMode: ['auto'] }]) assert.equal(stored(nothing), 'default', JSON.stringify(nothing));
  // 'inherit' in a file, also from an older version, is the choice "like my Claude settings"
  for (const chosen of ['default', 'inherit', 'acceptEdits', 'auto', 'plan']) assert.equal(stored({ cliPermissionMode: chosen }), chosen);
  // a wrong value changes nothing about the choice that is there
  const s = mergeSettings(defaultSettings(), { transfer: { cliPermissionMode: 'plan' } });
  assert.equal(mergeSettings(s, { transfer: { cliPermissionMode: 'dontAsk' } }).transfer.cliPermissionMode, 'plan');
});

test('looking for new versions: on by default, also in a file from before it existed; a wrong value changes nothing', () => {
  const stored = (more: object): boolean => loadSettings(JSON.parse(JSON.stringify({ version: 1, language: 'en', transfer: { onLimit: 'auto' }, ...more }))).updates.check;
  for (const nothing of [{}, { updates: null }, { updates: true }, { updates: [] }, { updates: 'off' }, { updates: {} }, { updates: { check: 'false' } }, { updates: { check: 0 } }, { updates: { check: null } }]) assert.equal(stored(nothing), true, JSON.stringify(nothing));
  assert.equal(stored({ updates: { check: false, url: 'https://example.com' } }), false);
  // switched off stays off, whatever else is changed or wrong
  const off = mergeSettings(defaultSettings(), { updates: { check: false } });
  for (const patch of [{ language: 'he' }, { updates: {} }, { updates: { check: 'yes' } }, { updates: null }, null]) assert.deepEqual(mergeSettings(off, patch).updates, { check: false }, JSON.stringify(patch));
  assert.deepEqual(mergeSettings(off, { updates: { check: true, channel: 'beta' } }).updates, { check: true }, 'nothing unknown gets in');
});

test('mergeSettings: accounts merge per id; enabled defaults to true', () => {
  let s = mergeSettings(defaultSettings(), { accounts: { 'claude:aaaa': { label: '  Main  ' }, 'claude:bbbb': { enabled: false }, bad: 5 } });
  assert.deepEqual(s.accounts['claude:aaaa'], { label: 'Main', enabled: true, hidden: false, target: false });
  assert.deepEqual(s.accounts['claude:bbbb'], { label: null, enabled: false, hidden: false, target: false });
  assert.equal(s.accounts.bad, undefined);
  s = mergeSettings(s, { accounts: { 'claude:aaaa': { enabled: false } } });
  assert.deepEqual(s.accounts['claude:aaaa'], { label: 'Main', enabled: false, hidden: false, target: false });
  assert.equal(accountEnabled(s, 'claude:aaaa'), false);
  assert.equal(accountEnabled(s, 'claude:unknown'), true);
});

test('hidden defaults to false, is patched like enabled, survives old files; labels are cleaned', () => {
  // an old settings.json without `hidden`
  let s = loadSettings({ accounts: { 'claude:aaaa': { label: 'Main', enabled: true } } });
  assert.deepEqual(s.accounts['claude:aaaa'], { label: 'Main', enabled: true, hidden: false, target: false });
  s = mergeSettings(s, { accounts: { 'claude:aaaa': { hidden: true } } });
  assert.deepEqual(s.accounts['claude:aaaa'], { label: 'Main', enabled: true, hidden: true, target: false });
  assert.equal(accountHidden(s, 'claude:aaaa'), true);
  s = mergeSettings(s, { accounts: { 'claude:aaaa': { label: 'Work' } } });
  assert.equal(s.accounts['claude:aaaa'].hidden, true, 'a rename keeps hidden');
  s = mergeSettings(s, { accounts: { 'claude:aaaa': { hidden: 'yes' } } });
  assert.equal(s.accounts['claude:aaaa'].hidden, true, 'wrong type keeps the previous value');
  s = mergeSettings(s, { accounts: { 'claude:new': { hidden: false } } });
  assert.deepEqual(s.accounts['claude:new'], { label: null, enabled: true, hidden: false, target: false });
  assert.equal(accountHidden(s, 'claude:unknown'), false);
  assert.equal(cleanLabel('   '), null);
  assert.equal(cleanLabel('  Work   laptop '), 'Work laptop');
  assert.equal(cleanLabel('x'.repeat(80))!.length, 60);
  assert.equal(cleanLabel(null), null);
});
