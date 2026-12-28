// How long a stored brief stays: 7 days after its move ended, looked for at start and once an hour; and the button that deletes them all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BRIEF_FOLDER, BRIEF_KEEP_MS, deleteBriefs, sweepBriefs } from '../../../src/engine/handoff/store.ts';
import { briefFileName } from '../../../src/engine/handoff/prompt.ts';
import { tempDir } from '../core/tmp.ts';

const NOW = Date.parse('2030-01-07T10:00:00Z');
const MIN = 60_000;
const DAY = 24 * 3600_000;

/** A data folder with briefs: name -> age in ms (a negative one lies ahead of the clock). */
function briefs(files: Record<string, number>): { dir: string; left: () => string[]; age: (name: string) => number } {
  const dir = tempDir('shift-briefs-');
  fs.mkdirSync(path.join(dir, BRIEF_FOLDER));
  for (const [name, age] of Object.entries(files)) {
    const f = path.join(dir, BRIEF_FOLDER, name);
    fs.writeFileSync(f, `brief ${name}`);
    fs.utimesSync(f, (NOW - age) / 1000, (NOW - age) / 1000);
  }
  return {
    dir,
    left: () => fs.readdirSync(path.join(dir, BRIEF_FOLDER)).sort(),
    age: (name) => NOW - fs.statSync(path.join(dir, BRIEF_FOLDER, name)).mtimeMs,
  };
}

test('no brief folder, an empty one: nothing to do', () => {
  assert.equal(sweepBriefs(tempDir('shift-briefs-'), NOW, []), 0);
  assert.deepEqual(deleteBriefs(tempDir('shift-briefs-')), { deleted: 0, left: 0 });
  assert.equal(sweepBriefs(briefs({}).dir, NOW, []), 0);
});

test('a brief whose move nobody remembers and one of the copy button count from when they were written', () => {
  const s = briefs({
    '20291230-090000-oldmove1.md': 8 * DAY,
    'copy-20291230-090000-oldcopy1.md': 8 * DAY,
    '20300101-100000-newmove1.md': 6 * DAY,
    'copy-20300101-100000-newcopy1.md': 6 * DAY,
  });
  assert.equal(sweepBriefs(s.dir, NOW, []), 2);
  assert.deepEqual(s.left(), ['20300101-100000-newmove1.md', 'copy-20300101-100000-newcopy1.md']);
});

test('the 7 days start when the move ended, not when the brief was written', () => {
  const name = '20291225-100000-waited01.md';
  const s = briefs({ [name]: 13 * DAY });
  const use = { name, active: true, endedAt: NOW };
  assert.equal(sweepBriefs(s.dir, NOW, [use]), 0, 'a move that waits keeps its brief, however old it is');
  assert.equal(sweepBriefs(s.dir, NOW, [{ ...use, active: false, endedAt: NOW - 2 * DAY }]), 0);
  // the record of the move is dropped after a few days: the file itself remembers the end
  assert.ok(Math.abs(s.age(name) - 2 * DAY) < 2000, `kept as the time of the file (${s.age(name)})`);
  assert.equal(sweepBriefs(s.dir, NOW + 5 * DAY - MIN, []), 0);
  assert.equal(sweepBriefs(s.dir, NOW + 5 * DAY + MIN, []), 1);
  assert.deepEqual(s.left(), []);
});

test('two moves with one brief: the later end counts, and one that still waits keeps it', () => {
  const name = '20291225-100000-shared01.md';
  const s = briefs({ [name]: 13 * DAY });
  const ended = { name, active: false, endedAt: NOW - 9 * DAY };
  assert.equal(sweepBriefs(s.dir, NOW, [ended, { name: name.toUpperCase(), active: true, endedAt: 0 }]), 0);
  assert.equal(sweepBriefs(s.dir, NOW, [ended, { name, active: false, endedAt: NOW - DAY }]), 0);
  assert.equal(sweepBriefs(s.dir, NOW, [ended]), 0, 'the later end was kept');
  assert.equal(sweepBriefs(s.dir, NOW + BRIEF_KEEP_MS, [ended]), 1);
});

test('a file dated ahead of the clock does not stay for ever', () => {
  const name = '20300107-100000-ahead001.md';
  const s = briefs({ [name]: -400 * DAY });
  assert.equal(sweepBriefs(s.dir, NOW, []), 0);
  assert.ok(Math.abs(s.age(name)) < 2000, 'from now on it counts from now');
  assert.equal(sweepBriefs(s.dir, NOW + BRIEF_KEEP_MS + MIN, []), 1);
});

test('a half-written brief goes after ten minutes', () => {
  const old = '20300107-090000-halfway1.md.4242.0badcafe.tmp';
  const fresh = '20300107-095900-halfway2.md.4242.0badcafe.tmp';
  const s = briefs({ [old]: 11 * MIN, [fresh]: MIN });
  assert.equal(sweepBriefs(s.dir, NOW, []), 1);
  assert.deepEqual(s.left(), [fresh]);
});

test('other files in the folder are never touched, whatever their age', () => {
  const other = ['notes.md', 'my-20291230-090000-abcd1234.md', '20291230-090000-abcd1234.md.txt', '20291230-090000-toolong123.md', 'copy-notes.md'];
  const s = briefs(Object.fromEntries(other.map((n) => [n, 100 * DAY])));
  fs.mkdirSync(path.join(s.dir, BRIEF_FOLDER, '20291230-090000-afolder1.md'));
  assert.equal(sweepBriefs(s.dir, NOW, []), 0);
  assert.deepEqual(deleteBriefs(s.dir), { deleted: 0, left: 0 });
  assert.equal(s.left().length, other.length + 1);
});

test('every name that a brief gets is one that the sweep knows', () => {
  const ids = ['00000000-0000-4000-8000-000000000001', 'local_abc', 'x', '', 'עברית', '../../up', 'a b c d e f g h i j'];
  const names = ids.flatMap((id) => [briefFileName(NOW, id), `copy-${briefFileName(NOW, id)}`]);
  const s = briefs(Object.fromEntries(names.map((n) => [n, 8 * DAY])));
  assert.equal(sweepBriefs(s.dir, NOW, []), new Set(names).size);
  assert.deepEqual(s.left(), []);
});

test('the button: all go at once, the young ones and that of a move that waits', () => {
  const s = briefs({ '20300107-095900-justnow1.md': MIN, 'copy-20300107-095900-justnow2.md': MIN, '20291230-090000-longago1.md': 8 * DAY, 'notes.md': DAY });
  assert.deepEqual(deleteBriefs(s.dir), { deleted: 3, left: 0 });
  assert.deepEqual(s.left(), ['notes.md']);
});

test('a brief that another program holds stays and is counted, the others go; a read-only one goes', { skip: process.platform !== 'win32' }, () => {
  const held = '20291230-090000-heldopen.md';
  const s = briefs({ '20291230-090000-notheld1.md': 8 * DAY, '20291230-090000-readonly.md': 8 * DAY });
  fs.chmodSync(path.join(s.dir, BRIEF_FOLDER, '20291230-090000-readonly.md'), 0o444);
  const db = new DatabaseSync(path.join(s.dir, BRIEF_FOLDER, held)); // SQLite does not let anyone delete an open file
  db.exec('CREATE TABLE t (x)');
  assert.deepEqual(deleteBriefs(s.dir), { deleted: 2, left: 1 });
  assert.deepEqual(s.left(), [held]);
  db.close();
  assert.deepEqual(deleteBriefs(s.dir), { deleted: 1, left: 0 });
});

test('the brief folder is a link to somewhere else: nothing is deleted there', () => {
  const real = briefs({ '20291230-090000-theirs01.md': 100 * DAY });
  const dir = tempDir('shift-briefs-');
  fs.symlinkSync(path.join(real.dir, BRIEF_FOLDER), path.join(dir, BRIEF_FOLDER), 'junction');
  assert.throws(() => sweepBriefs(dir, NOW, []), /not a plain folder/);
  assert.throws(() => deleteBriefs(dir), /not a plain folder/);
  assert.equal(real.left().length, 1);
});
