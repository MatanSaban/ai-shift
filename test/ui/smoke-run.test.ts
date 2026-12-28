// The scripted run of the development build (src/main/smoke.ts) on a desktop whose monitors change. The window is moved
// then, and for a while it is reported in the scale of another monitor. That is no fault of AI-Shift, so the run looks
// again; what is still wrong afterwards is one. Against a fake `electron`: no app, no window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AppState } from '../../src/shared/contract.ts';
import { tempDir } from '../engine/core/tmp.ts';
import { fakeWidget } from './fakeElectron.ts';

interface Rect { x: number; y: number; width: number; height: number }

async function setup(t: { after(f: () => void): void }) {
  const { w, f } = await fakeWidget();
  t.after(() => f.emit('closed'));
  const { harness, FakePointer } = await import('../../src/main/smoke.ts');
  w.layout({ width: 742, height: 284, focusable: false, panelOpen: false, solids: [] });
  const win = w.win as unknown as { visible: boolean; bounds: Rect; getBounds(): Rect; webContents: { executeJavaScript(): Promise<unknown> } };
  win.visible = true;
  const s = {
    w,
    /** what the page shows, and where the window is reported to be (null = where it is) */
    content: { width: 742, height: 284 },
    reported: null as Rect | null,
    h: harness({ widget: w, win32: null, log: () => {}, outDir: tempDir('shift-smoke-'), pointer: new FakePointer(), getState: () => ({}) as AppState, hideDelayMs: 0, settleMs: 600 }),
  };
  win.getBounds = () => ({ ...(s.reported ?? win.bounds) });
  win.webContents.executeJavaScript = async () => s.content;
  return s;
}
/** How the window is reported while Windows and Chromium do not agree about the monitors: in the scale of another. */
const otherScale = (b: Rect): Rect => ({ x: Math.floor(b.x / 1.25), y: 0, width: Math.ceil(b.width / 1.25), height: Math.ceil(b.height / 1.25) });

test('a snapshot looks again until the window is in its place and as big as its content; when it never is, that counts', async (t) => {
  const s = await setup(t);
  const place = s.w.bounds();
  s.reported = otherScale(place);
  setTimeout(() => { s.reported = null; }, 150);
  assert.deepEqual([await s.h.snap('monitors', false)].map((x) => [x.match, x.bounds]), [[true, place]]);

  // the content grows, and the window follows a moment later
  s.content = { width: 760, height: 284 };
  setTimeout(() => s.w.layout({ ...s.content, focusable: false, panelOpen: false, solids: [] }), 150);
  assert.deepEqual([await s.h.snap('content', false)].map((x) => [x.match, x.bounds.width, x.sheet?.width]), [[true, 760, 760]]);

  s.content = { width: 800, height: 284 };
  assert.equal((await s.h.snap('the window does not follow', false)).match, false);
  s.content = { width: 760, height: 284 };
  s.reported = { ...s.w.bounds(), x: 0 };
  assert.equal((await s.h.snap('the window is somewhere else', false)).match, false);
});

test('a stage with the pointer that failed while the window was moved is done again; one that failed by itself is not', async (t) => {
  const s = await setup(t);
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let runs = 0;
  let restarts = 0;
  await s.h.stage(async () => {
    runs++;
    if (runs === 1) s.reported = otherScale(s.w.bounds());
    await wait(100);
    s.h.check('the pointer', s.reported === null);
    s.reported = null;
  }, async () => { restarts++; });
  assert.deepEqual([runs, restarts, s.h.checks.map((c) => c.pass)], [2, 1, [true]]);
  assert.match(s.h.notes[0], /these checks failed: the pointer/);

  await s.h.stage(async () => { runs++; s.h.check('a fault', false); }, async () => { restarts++; });
  assert.deepEqual([runs, restarts, s.h.checks.map((c) => c.pass)], [3, 1, [true, false]]);
});
