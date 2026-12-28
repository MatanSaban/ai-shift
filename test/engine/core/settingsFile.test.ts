// The settings file on disk: read once at the start, never overwritten when it could not be read, written whole.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BAD_SUFFIX, loadSettingsFile, setAside } from '../../../src/engine/settingsFile.ts';
import { defaultSettings } from '../../../src/engine/settings.ts';
import { writeJsonAtomic } from '../../../src/engine/util.ts';
import { tempDir } from './tmp.ts';

test('no file = the first start: the defaults in the language of Windows, nothing broken', () => {
  const file = path.join(tempDir('shift-settings-'), 'settings.json');
  for (const lang of ['he', 'en'] as const) {
    assert.deepEqual(loadSettingsFile(file, lang), { settings: defaultSettings(lang), broken: false, unread: false });
  }
  assert.equal(setAside(file), true, 'nothing in the way');
});

test('a file that holds no settings is broken, whatever is wrong with it', () => {
  const file = path.join(tempDir('shift-settings-'), 'settings.json');
  for (const text of ['', '{"language":"he"', 'null', '[]', '"he"', '\0\0\0\0']) {
    fs.writeFileSync(file, text);
    assert.deepEqual(loadSettingsFile(file, 'en'), { settings: defaultSettings('en'), broken: true, unread: false }, JSON.stringify(text));
  }
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.deepEqual(loadSettingsFile(file, 'en'), { settings: defaultSettings('en'), broken: false, unread: true }, 'there, but not readable: nobody knows what it holds');
});

test('a file that another program holds for a moment is read a moment later; one that stays busy is not called broken', (t) => {
  const file = path.join(tempDir('shift-settings-'), 'settings.json');
  fs.writeFileSync(file, '{"language":"he","transfer":{"countdownSec":45}}');
  const { readFileSync } = fs;
  let busy = 3;
  let tries = 0;
  t.mock.method(fs, 'readFileSync', (...a: Parameters<typeof fs.readFileSync>) => {
    if (a[0] !== file) return readFileSync(...a);
    tries++;
    if (busy-- > 0) throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
    return readFileSync(...a);
  });
  const r = loadSettingsFile(file, 'en');
  assert.deepEqual([r.broken, r.unread, r.settings.language, r.settings.transfer.countdownSec, tries], [false, false, 'he', 45, 4]);

  busy = Infinity;
  const started = Date.now();
  assert.deepEqual(loadSettingsFile(file, 'en'), { settings: defaultSettings('en'), broken: false, unread: true });
  const ms = Date.now() - started;
  assert.ok(ms >= 900 && ms < 5000, `a moment: ${ms} ms`);
});

test('a good file is read, with a byte order mark too, and its language wins over the one of Windows', () => {
  const file = path.join(tempDir('shift-settings-'), 'settings.json');
  fs.writeFileSync(file, '\uFEFF{"language":"he","transfer":{"countdownSec":45}}');
  const r = loadSettingsFile(file, 'en');
  assert.deepEqual([r.broken, r.settings.language, r.settings.transfer.countdownSec], [false, 'he', 45]);
});

test('set aside: the newest broken file is the one that is kept', () => {
  const file = path.join(tempDir('shift-settings-'), 'settings.json');
  for (const text of ['first', 'second']) {
    fs.writeFileSync(file, text);
    assert.equal(setAside(file), true);
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.readFileSync(file + BAD_SUFFIX, 'utf8'), text);
  }
});

test('a write goes to disk before it takes the place of the old file', (t) => {
  const file = path.join(tempDir('shift-settings-'), 'settings.json');
  fs.writeFileSync(file, '{"old":true}');
  const order: string[] = [];
  const { fsyncSync, renameSync } = fs;
  t.mock.method(fs, 'fsyncSync', (fd: number) => { order.push('flush'); fsyncSync(fd); });
  t.mock.method(fs, 'renameSync', (a: string, b: string) => { order.push(`rename ${fs.readFileSync(a, 'utf8').length > 2}`); renameSync(a, b); });
  writeJsonAtomic(file, { fresh: 1 });
  assert.deepEqual(order, ['flush', 'rename true']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { fresh: 1 });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['settings.json'], 'no unfinished file stays');
});
