// A draft that nobody sends does not wait for ever: after 7 days its move ends as cancelled, and with it the moves that
// wait behind it, so nothing opens by itself days after the user asked for it. 7 days after that end its brief is
// deleted, like the brief of any other move.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BRIEF_FOLDER } from '../../../src/engine/handoff/store.ts';
import { account, task } from './helpers.ts';
import { A, B, CX, DAY, HOUR, MIN, passes, setup, T0, until, type Setup } from './fake.ts';

const options = () => ({
  targets: [B, CX], state: { agreed: { claude: 1, codex: 1 } },
  claude: [account(A, { tasks: ['one', 'two', 'three'].map((id) => task(id, A)) }), account(B)],
});
const about = (s: Setup, taskId = 'one') => s.notices().filter((n) => n.params?.transferId === s.tr(taskId)?.id).map((n) => n.text);

test('7 days without a send: cancelled, its reminder goes, the queue behind it ends too, and the brief is deleted 7 days later', async (t) => {
  const s = setup(t, options());
  await s.engine.start();
  await s.move(CX);
  await until(() => s.tr()?.state === 'awaiting_user', 'the draft');
  const [brief] = s.briefs();
  fs.utimesSync(path.join(s.dir, BRIEF_FOLDER, brief), T0 / 1000, T0 / 1000); // (written by the clock of this PC)
  await s.move(CX, 'two');
  await until(() => s.tr('two')?.detail === 'transfer.codex_queued', 'the queue');

  s.clock.now = T0 + 7 * DAY - 2 * MIN;
  await s.move(CX, 'three');
  await until(() => s.tr('three')?.detail === 'transfer.codex_queued', 'a move of today');
  assert.equal(s.tr()?.draft?.behind, 2);
  s.clock.now = T0 + 7 * DAY - MIN;
  await until(() => about(s).includes('notice.draft_reminder'), 'the reminder');
  assert.equal(s.tr()?.state, 'awaiting_user');
  assert.equal(s.codex.moved.length, 1);

  s.clock.now = T0 + 7 * DAY + MIN;
  await until(() => s.tr()?.state === 'cancelled', 'the end of the draft');
  assert.equal(s.tr()?.detail, 'transfer.draft_ended');
  await passes();
  for (const id of ['one', 'two', 'three']) {
    assert.deepEqual([s.tr(id)?.state, s.tr(id)?.detail, about(s, id)], ['cancelled', 'transfer.draft_ended', []], id);
    assert.equal(s.state().activity.find((a) => a.taskId === id)?.text, 'activity.draft_ended', id);
  }
  assert.equal(s.codex.moved.length, 1, 'nothing opens by itself');
  await s.move(CX, 'two');
  await until(() => s.tr('two')?.state === 'awaiting_user', 'a new click');

  s.clock.now = T0 + 14 * DAY - HOUR;
  await passes();
  assert.ok(s.briefs().includes(brief));
  s.clock.now = T0 + 14 * DAY + 2 * HOUR;
  await until(() => !s.briefs().includes(brief), 'the end of its brief');
});

test('AI-Shift was closed in between: the old draft ends at the next start, also one in the Claude app', async (t) => {
  const o = options();
  const s = setup(t, { ...o, codex: [account(CX, { tasks: [task('from-codex', CX)] })] });
  s.claude.answer = { state: 'awaiting_user', detail: 'handoff.claude_prefilled' };
  await s.engine.start();
  await s.move(CX);
  await s.move(B, 'from-codex', CX);
  await until(() => s.tr()?.state === 'awaiting_user' && s.tr('from-codex')?.state === 'awaiting_user', 'both drafts');
  await s.move(CX, 'two');
  await until(() => s.tr('two')?.detail === 'transfer.codex_queued', 'the queue');
  await s.engine.stop();

  const later = setup(t, { claude: o.claude, dir: s.dir, now: T0 + 8 * DAY });
  await later.engine.start();
  await until(() => ['one', 'two', 'from-codex'].every((id) => later.tr(id)?.detail === 'transfer.draft_ended'), 'the end of all');
  await passes();
  assert.equal(later.moved(), 0);
});

test('the queue behind another draft stays: each account has its own', async (t) => {
  const o = options();
  const s = setup(t, { ...o, codex: [account(CX, { tasks: [task('from-codex', CX), task('from-codex-too', CX)] })] });
  s.claude.answer = { state: 'awaiting_user', detail: 'handoff.claude_prefilled' };
  await s.engine.start();
  await s.move(CX);
  await until(() => s.tr()?.state === 'awaiting_user', 'the old draft');
  s.clock.now = T0 + 6 * DAY;
  await s.move(B, 'from-codex', CX);
  await s.move(B, 'from-codex-too', CX);
  await until(() => s.tr('from-codex-too')?.detail === 'transfer.codex_queued', 'the other queue');
  s.clock.now = T0 + 7 * DAY + MIN;
  await until(() => s.tr()?.detail === 'transfer.draft_ended', 'the end of the old draft');
  await passes();
  assert.deepEqual(['from-codex', 'from-codex-too'].map((id) => s.tr(id)?.state), ['awaiting_user', 'countdown']);
});
