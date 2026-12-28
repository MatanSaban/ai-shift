// Stored briefs, the engine's side: one outlives its move by 7 days at most, looked for at start and once an hour, and
// one action deletes them all. (What the sweep itself decides: test/engine/handoff/store.test.ts.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BRIEF_FOLDER } from '../../../src/engine/handoff/store.ts';
import { validAction, uiActionLog } from '../../../src/main/actions.ts';
import { account, task } from './helpers.ts';
import { A, B, CX, DAY, HOUR, MIN, passes, setup, T0, until, type Setup } from './fake.ts';

const agreed = { agreed: { claude: 1, codex: 1 } };
/** The time that a brief got from the clock of this PC is set to the clock of the test. */
const written = (s: Setup, at: number): void => { for (const f of s.briefs()) fs.utimesSync(path.join(s.dir, BRIEF_FOLDER, f), at / 1000, at / 1000); };
const plant = (s: Setup, name: string, at: number): void => {
  fs.mkdirSync(path.join(s.dir, BRIEF_FOLDER), { recursive: true });
  fs.writeFileSync(path.join(s.dir, BRIEF_FOLDER, name), 'brief');
  fs.utimesSync(path.join(s.dir, BRIEF_FOLDER, name), at / 1000, at / 1000);
};

test('the life of a brief: it stays while the move waits, and for 7 days after its end', async (t) => {
  const s = setup(t, { targets: [CX], state: agreed });
  await s.engine.start();
  await s.move(CX);
  await until(() => s.tr()?.state === 'awaiting_user', 'the draft');
  assert.equal(s.briefs().length, 1);
  written(s, T0);
  s.clock.now = T0 + 6 * DAY;
  await passes();
  assert.equal(s.briefs().length, 1, 'the draft in the app still names it');
  await s.act({ type: 'transfer.sent', transferId: s.tr()!.id });
  s.clock.now += 2 * HOUR;
  await passes();
  assert.equal(s.briefs().length, 1);
  s.clock.now = T0 + 6 * DAY + 7 * DAY - 30 * MIN;
  await passes();
  assert.equal(s.tr(), undefined, 'the record of the move itself is gone by now');
  assert.equal(s.briefs().length, 1, 'the end of the move counts, although nobody remembers the move');
  s.clock.now += 2 * HOUR;
  await until(() => s.briefs().length === 0, 'the end of the brief');
});

test('at start: the old ones go, also those of the copy button from before; the young ones stay', async (t) => {
  const s = setup(t);
  plant(s, '20291230-100000-handover.md', T0 - 8 * DAY);
  plant(s, 'copy-20291230-100000-oldone12.md', T0 - 8 * DAY);
  plant(s, 'copy-20291230-100000-wref.md', T0 - 8 * DAY);
  plant(s, 'copy-20300106-100000-fresh.md', T0 - DAY);
  plant(s, 'my own notes.md', T0 - 90 * DAY);
  let first: string[] = [];
  s.claude.start = async () => { first = s.briefs(); };
  await s.engine.start();
  assert.deepEqual(s.briefs(), ['copy-20300106-100000-fresh.md', 'my own notes.md']);
  assert.deepEqual(first, s.briefs(), 'before any account is looked at: that can take long, or fail');
});

test('a move that failed keeps its brief no longer than any other', async (t) => {
  const s = setup(t, { targets: [CX], state: agreed });
  s.codex.answer = { state: 'failed', detail: 'handoff.failed' };
  await s.engine.start();
  await s.move(CX);
  await until(() => s.tr()?.state === 'failed', 'the failure');
  assert.equal(s.briefs().length, 1);
  written(s, T0);
  s.clock.now = T0 + 7 * DAY + 2 * HOUR;
  await until(() => s.briefs().length === 0, 'the end of the brief');
});

test('the button deletes all of them, tells how many, and a stored prompt that named one is not offered any more', async (t) => {
  const s = setup(t, { targets: [CX], state: agreed, claude: [account(A, { tasks: [task('one', A), task('two', A)] }), account(B)] });
  await s.engine.start();
  await s.move(CX);
  await until(() => s.tr()?.state === 'awaiting_user', 'the draft');
  const built = await s.act({ type: 'task.copy_prompt', taskId: 'two', accountId: A }) as { prompt?: string; source?: string };
  assert.equal(built.source, 'built');
  assert.equal(s.briefs().length, 2);
  assert.equal((await s.act({ type: 'task.copy_prompt', taskId: 'one', accountId: A }) as { source?: string }).source, 'stored');

  await s.act({ type: 'briefs.delete' });
  assert.deepEqual(s.briefs(), []);
  assert.deepEqual(s.notices('notice.briefs_deleted').map((n) => n.params?.n), [2]);
  assert.equal(s.state().activity.filter((x) => x.text === 'activity.briefs_deleted' && x.params?.n === 2).length, 1);
  assert.equal(s.tr()?.state, 'awaiting_user', 'the move itself goes on waiting');
  assert.ok(!s.tr()?.prompt);

  // the copy button writes a new brief, for both
  for (const id of ['one', 'two']) {
    const r = await s.act({ type: 'task.copy_prompt', taskId: id, accountId: A }) as { prompt?: string; source?: string };
    assert.equal(r.source, 'built', id);
    assert.ok(s.briefs().some((f) => r.prompt!.includes(f)), 'and the prompt names a file that is there');
  }
  assert.equal(s.briefs().length, 2);
});

test('the working copy of a Codex conversation goes as soon as its brief is written: for a move, for the copy button, and when the writing fails', async (t) => {
  const s = setup(t, { targets: [B], state: agreed, claude: [account(A), account(B)], codex: [account(CX, { tasks: ['one', 'two', 'three'].map((id) => task(id, CX)) })] });
  const copies = (): string[] => fs.readdirSync(s.dir).filter((f) => f.endsWith('.copy'));
  let during: string[] | null = null;
  s.claude.receiveHandoff = async (to, req) => { during = copies(); s.claude.moved.push({ to, req }); return { state: 'awaiting_user', detail: 'transfer.awaiting_takeover' }; };
  await s.engine.start();
  await s.move(B, 'one', CX);
  await until(() => s.claude.moved.length === 1, 'the move');
  assert.deepEqual([during, s.codex.released.length, s.briefs().length], [[], 1, 1], 'gone before anything is opened');
  const r = await s.act({ type: 'task.copy_prompt', taskId: 'two', accountId: CX }) as { source?: string };
  assert.deepEqual([r.source, copies(), s.codex.released.length], ['built', [], 2]);

  fs.rmSync(path.join(s.dir, BRIEF_FOLDER), { recursive: true });
  fs.writeFileSync(path.join(s.dir, BRIEF_FOLDER), 'a file in the place of the folder');
  await s.act({ type: 'transfer.sent', transferId: s.tr()!.id }); // the next draft for this account may come
  await s.move(B, 'three', CX);
  await until(() => s.tr('three')?.state === 'failed', 'the failure');
  assert.deepEqual([copies(), s.codex.released.length, s.moved()], [[], 3, 1]);
});

test('nothing stored: said so, no error', async (t) => {
  const s = setup(t);
  await s.engine.start();
  await s.act({ type: 'briefs.delete' });
  assert.deepEqual([s.notices('notice.briefs_none').length, s.refused()], [1, []]);
});

test('not while a program is being started with a brief: it is about to read it', async (t) => {
  const s = setup(t, { targets: [CX], state: agreed });
  await s.engine.start();
  let go = (): void => {};
  s.codex.receiveHandoff = async (to, req) => { s.codex.moved.push({ to, req }); await new Promise<void>((r) => { go = r; }); return { state: 'awaiting_user', detail: 'transfer.awaiting_codex' }; };
  await s.move(CX);
  await until(() => s.codex.moved.length === 1, 'the start');
  await s.act({ type: 'briefs.delete' });
  assert.deepEqual([s.refused(), s.briefs().length], [['briefs.busy'], 1]);
  go();
  await until(() => s.tr()?.state === 'awaiting_user', 'the draft');
  await s.act({ type: 'briefs.delete' });
  assert.equal(s.briefs().length, 0);
});

test('the brief folder is a link to somewhere else: an error for the user, and nothing deleted there', async (t) => {
  const s = setup(t);
  const theirs = path.join(s.dir, 'theirs');
  fs.mkdirSync(theirs);
  fs.writeFileSync(path.join(theirs, '20291230-100000-handover.md'), 'theirs');
  fs.symlinkSync(theirs, path.join(s.dir, BRIEF_FOLDER), 'junction');
  await s.engine.start();
  await s.act({ type: 'briefs.delete' });
  assert.equal(s.refused().length, 1);
  assert.deepEqual(fs.readdirSync(theirs), ['20291230-100000-handover.md']);
});

test('the action takes no path and no name', () => {
  assert.equal(validAction({ type: 'briefs.delete' }), true);
  const line = uiActionLog({ type: 'briefs.delete', path: 'D:\\elsewhere', name: 'a.md' } as never);
  assert.deepEqual([line.type, JSON.stringify(line).includes('elsewhere')], ['briefs.delete', false]);
});
