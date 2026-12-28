// Click-through owned by main (hit test), moving a conversation safely.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClickThrough, hitTest, sanitizeRects, type HitInput } from '../../src/main/hitTest.ts';
import { moveNeedsConfirm, moveTargets, openWhere } from '../../src/renderer/format.ts';
import { dictionaries } from '../../src/renderer/i18n.ts';
import { createMockEngine } from '../../src/mock/mockEngine.ts';
import { ACC_A, ACC_B, ACC_C, ACC_G, buildScenario, FROZEN_NOW } from '../../src/mock/scenarios.ts';

const now = FROZEN_NOW;

// widget window at x 500, 900 wide; bar 0..56, an 8 DIP gap, panel 64..400 (narrower than the bar)
const bounds = { x: 500, y: 0, width: 900, height: 400 };
const bar = { x: 0, y: 0, width: 900, height: 56 };
const panel = { x: 100, y: 64, width: 700, height: 336 };
const at = (x: number, y: number, extra: Partial<HitInput> = {}): HitInput => ({ visible: true, bounds, solids: [bar, panel], pointer: { x, y }, ...extra });

test('hit test: over the bar / panel solid, gaps and outside click-through', () => {
  assert.deepEqual(hitTest(at(600, 20)), { inside: true, solid: true });
  assert.deepEqual(hitTest(at(700, 60)), { inside: true, solid: false }); // gap between bar and panel
  assert.deepEqual(hitTest(at(550, 200)), { inside: true, solid: false }); // beside the narrower panel
  assert.deepEqual(hitTest(at(700, 200)), { inside: true, solid: true });
  assert.deepEqual(hitTest(at(100, 20)), { inside: false, solid: false });
});

test('click-through: enter, leave, re-enter always re-applies', () => {
  const c = new ClickThrough();
  let r = c.update(at(100, 20)); // outside, first decision is always applied
  assert.equal(r.changed, true);
  assert.equal(c.ignore, true);
  r = c.update(at(600, 20)); // onto the bar
  assert.deepEqual([r.solid, r.changed, r.insideChanged], [true, true, true]);
  r = c.update(at(600, 25)); // moving on the bar: nothing to do
  assert.deepEqual([r.changed, r.insideChanged], [false, false]);
  r = c.update(at(100, 20)); // leaves the window straight from the bar
  assert.deepEqual([r.solid, r.changed, r.inside], [false, true, false]);
  r = c.update(at(600, 20)); // comes back straight onto the bar, no gap crossed
  assert.deepEqual([r.solid, r.changed], [true, true]);
  assert.equal(c.ignore, false);
});

test('click-through: the rect list changes under a resting pointer', () => {
  const c = new ClickThrough();
  // the panel is still sliding in: only the bar is reported yet, pointer rests where the panel will be
  c.update(at(700, 200, { solids: [bar] }));
  assert.equal(c.ignore, true);
  let r = c.update(at(700, 200)); // the layout sync after the animation adds the panel
  assert.deepEqual([r.solid, r.changed], [true, true]);
  r = c.update(at(700, 200, { solids: [bar] })); // panel closed under the pointer
  assert.deepEqual([r.solid, r.changed], [false, true]);
});

test('click-through: hidden for a fullscreen app, then shown again', () => {
  const c = new ClickThrough();
  c.update(at(600, 20));
  assert.equal(c.ignore, false);
  let r = c.update(at(600, 20, { visible: false }));
  assert.deepEqual([r.solid, r.inside, r.changed], [false, false, true]);
  r = c.update(at(600, 20)); // shown again with the pointer on the bar
  assert.deepEqual([r.solid, r.changed], [true, true]);
});

test('rects from the renderer are sanitized', () => {
  assert.deepEqual(sanitizeRects([{ x: 1, y: 2, width: 3, height: 4 }, { x: 'a' }, { x: 0, y: 0, width: 0, height: 5 }, null, { x: NaN, y: 0, width: 1, height: 1 }]), [{ x: 1, y: 2, width: 3, height: 4 }]);
  assert.deepEqual(sanitizeRects('nope'), []);
  assert.equal(sanitizeRects(Array.from({ length: 50 }, () => ({ x: 0, y: 0, width: 1, height: 1 }))).length, 32);
});

test('where a move opens, from receiveMethod and the surfaces', () => {
  const s = buildScenario('moving', now);
  const acc = (id: string) => s.accounts.find((a) => a.id === id)!;
  assert.equal(openWhere(acc(ACC_B)), 'claude_desktop');
  assert.equal(openWhere(acc(ACC_C)), 'codex_app');
  assert.equal(openWhere(acc(ACC_G)), 'codex_cli'); // added in AI-Shift: Codex terminal
  assert.equal(openWhere({ ...acc(ACC_B), receiveMethod: 'claude_cli' }), 'claude_cli');
  assert.equal(openWhere({ ...acc(ACC_C), surfaces: [{ kind: 'codex_app', ready: false, detail: null }, { kind: 'codex_cli', ready: true, detail: null }] }), 'codex_cli');
  assert.equal(openWhere({ ...acc(ACC_B), receiveMethod: null }), null);
});

test('a target that cannot receive stays unavailable', () => {
  const s = buildScenario('moving', now);
  s.accounts = s.accounts.map((a) => (a.id === ACC_C ? { ...a, receiveMethod: null } : a));
  const task = s.accounts.find((a) => a.id === ACC_A)!.tasks[1];
  const c = moveTargets(s, task).find((m) => m.account.id === ACC_C)!;
  assert.deepEqual([c.available, c.reason], [false, 'unavailable']);
});

test('running tasks need the warning first', () => {
  const s = buildScenario('moving', now);
  const tasks = s.accounts.find((a) => a.id === ACC_A)!.tasks;
  assert.equal(moveNeedsConfirm(tasks[0]), true); // running
  assert.equal(moveNeedsConfirm(tasks[3]), false); // idle
});

test('the texts of a move in both languages, no long dashes', () => {
  const d = dictionaries();
  for (const k of ['transfer.task_running', 'transfer.opened_terminal', 'transfer.state.opened_terminal', 'move.running.title', 'move.running.body', 'task.moved_note', 'move.opens.codex_cli']) {
    for (const lang of ['he', 'en'] as const) {
      assert.ok(d[lang][k], `${lang} ${k}`);
      assert.ok(!/[–—]/.test(d[lang][k]));
    }
  }
});

test('mock engine: a running task is refused; a terminal hand-over of an idle one turns done', async () => {
  const e = createMockEngine('moving', { terminalDoneMs: 20, connectAfterMs: 0 });
  const running = e.getState().accounts.find((a) => a.id === ACC_A)!.tasks[0];
  assert.equal(running.status, 'running');
  await e.dispatch({ type: 'transfer.request', taskId: running.id, toAccountId: ACC_B });
  let s = e.getState();
  assert.equal(s.notices[0].text, 'transfer.task_running');
  assert.equal(s.accounts.find((a) => a.id === ACC_A)!.tasks[0].transfer, null);

  const at = s.accounts.find((a) => a.id === ACC_A)!.tasks.findIndex((x) => x.status === 'idle');
  await e.dispatch({ type: 'transfer.request', taskId: s.accounts.find((a) => a.id === ACC_A)!.tasks[at].id, toAccountId: ACC_G });
  s = e.getState();
  const tr = s.accounts.find((a) => a.id === ACC_A)!.tasks[at].transfer!;
  assert.equal(tr.state, 'running'); // a Codex terminal for the added account
  await new Promise((r) => setTimeout(r, 60));
  s = e.getState();
  const t0 = s.accounts.find((a) => a.id === ACC_A)!.tasks[at];
  assert.equal(t0.transfer?.state, 'done');
  assert.equal(t0.transfer?.detail, 'transfer.opened_terminal');
  assert.equal(t0.status, 'moved');
  await e.stop();
});

test('smoke display: first non-primary, primary when alone', async () => {
  const { pickSmokeDisplay } = await import('../../src/main/paths.ts');
  const r = { x: 0, y: 0, width: 1, height: 1 };
  const p = { id: 1, workArea: r, bounds: r };
  const s = { id: 2, workArea: r, bounds: r };
  assert.equal(pickSmokeDisplay([p, s], p).id, 2);
  assert.equal(pickSmokeDisplay([s, p], p).id, 2);
  assert.equal(pickSmokeDisplay([p], p).id, 1);
});
