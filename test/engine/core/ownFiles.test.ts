// Files that AI-Shift deletes by itself: only names it gives, only in a folder that really lies there, never through a link.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deleteFile, filesOf, ownFolder } from '../../../src/engine/ownFiles.ts';
import { tempDir } from './tmp.ts';

const win = process.platform === 'win32';

test('a plain folder is found by its name, a missing one is null', () => {
  const dir = tempDir('shift-own-');
  assert.equal(ownFolder(dir, 'handoffs'), null);
  assert.equal(ownFolder(path.join(dir, 'no such data folder'), 'handoffs'), null);
  fs.mkdirSync(path.join(dir, 'cache', 'codex-tasks'), { recursive: true });
  assert.equal(ownFolder(dir, 'cache', 'codex-tasks'), path.join(fs.realpathSync.native(dir), 'cache', 'codex-tasks'));
  if (win) assert.equal(ownFolder(dir, 'CACHE', 'Codex-Tasks'), path.join(fs.realpathSync.native(dir), 'cache', 'codex-tasks'), 'as Windows writes it');
});

test('a folder that is a link, at any step of the way, or a file in its place: refused', () => {
  const dir = tempDir('shift-own-');
  const other = tempDir('shift-other-');
  fs.mkdirSync(path.join(other, 'codex-tasks'));
  fs.writeFileSync(path.join(other, 'keep.md'), 'theirs');
  fs.symlinkSync(other, path.join(dir, 'handoffs'), 'junction');
  assert.throws(() => ownFolder(dir, 'handoffs'), /not a plain folder/);
  fs.symlinkSync(other, path.join(dir, 'cache'), 'junction');
  assert.throws(() => ownFolder(dir, 'cache', 'codex-tasks'), /"cache" is not a plain folder/);
  fs.writeFileSync(path.join(dir, 'logs'), 'a file');
  assert.throws(() => ownFolder(dir, 'logs'), /not a plain folder/);
  assert.equal(fs.readFileSync(path.join(other, 'keep.md'), 'utf8'), 'theirs');
});

test('a folder that is really somewhere else (a mounted volume, which lstat calls a folder), or Windows does not say where: refused', (t) => {
  const dir = tempDir('shift-own-');
  fs.mkdirSync(path.join(dir, 'handoffs'));
  const native = fs.realpathSync.native;
  let answer = (): string => 'X:\\';
  t.mock.method(fs.realpathSync, 'native', ((p: string) => (p.endsWith('handoffs') ? answer() : native(p))) as typeof native);
  assert.throws(() => ownFolder(dir, 'handoffs'), /not a plain folder/);
  answer = () => { throw Object.assign(new Error('no answer'), { code: 'ENOENT' }); };
  assert.throws(() => ownFolder(dir, 'handoffs'), /no answer/, 'it is there: not the same as "no folder"');
});

test('only files, only by name, nothing from a folder below; a name that is a link goes without what it points to', () => {
  const dir = tempDir('shift-own-');
  const theirs = path.join(tempDir('shift-other-'), 'project');
  fs.mkdirSync(theirs);
  fs.writeFileSync(path.join(theirs, 'a.md'), 'theirs');
  fs.writeFileSync(path.join(dir, 'a.md'), 'one');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'two');
  fs.mkdirSync(path.join(dir, 'c.md'));
  fs.writeFileSync(path.join(dir, 'c.md', 'a.md'), 'below');
  fs.symlinkSync(theirs, path.join(dir, 'd.md'), 'junction');
  const found = filesOf(dir, /\.md$/i);
  assert.deepEqual(found.map((f) => f.name).sort(), ['a.md', 'd.md']);
  assert.equal(found.find((f) => f.name === 'a.md')!.size, 3);
  for (const f of found) assert.equal(deleteFile(f.path), true);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['b.txt', 'c.md']);
  assert.equal(fs.readFileSync(path.join(theirs, 'a.md'), 'utf8'), 'theirs', 'the link is gone, not what it pointed to');
  assert.equal(fs.readFileSync(path.join(dir, 'c.md', 'a.md'), 'utf8'), 'below');
  assert.equal(deleteFile(path.join(dir, 'a.md')), true, 'gone already');
  assert.equal(deleteFile(path.join(dir, 'c.md')), false, 'a folder is not deleted');
});
