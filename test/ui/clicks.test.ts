// A press on a card arrives also after the window was hidden or covered: the page's view, which Chromium leaves hidden
// then, is there whenever the pointer is on an opaque part. Against a fake window; what Windows and Chromium really do
// is asked by the scripted run (src/main/smoke.ts, SHIFT_MOCK=awaiting).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Win32 } from '../../src/main/win32.ts';
import { FROZEN_NOW } from '../../src/mock/scenarios.ts';
import { fakeWidget } from './fakeElectron.ts';

type Line = [level: string, msg: string, data: unknown];
const SHOWN = 'the page view was hidden, clicks would have been lost: shown again';

async function setup(t: { after(f: () => void): void }, showView?: () => boolean) {
  const s = { view: true, asked: 0, lines: [] as Line[], pointer: { x: -9999, y: -9999 } };
  const win32 = {
    makePopup: () => true, foregroundHwnd: () => null, notificationState: () => 5, foreground: () => null, insertAfter: () => true,
    zInfo: (hwnd: bigint) => ({ hwnd, visible: true, minimized: false, cloaked: false, topmost: true, className: '', band: null }), windowsAbove: () => [],
    showView: showView ?? (() => {
      s.asked++;
      if (s.view) return false;
      return (s.view = true);
    }),
  } as unknown as Win32;
  const { w, f } = await fakeWidget({ log: (...a) => void s.lines.push(a as unknown as Line), win32, input: { cursor: () => s.pointer, keyDown: () => false } });
  t.after(() => f.emit('closed'));
  f.emit('ready-to-show');
  // a card under the bar; the pointer rests on it, in the gap above it, or somewhere else
  w.layout({ width: 400, height: 200, focusable: false, panelOpen: false, solids: [{ x: 0, y: 0, width: 400, height: 50 }, { x: 0, y: 60, width: 400, height: 140 }] });
  const at = (y: number) => {
    const b = w.win.getBounds();
    s.pointer = { x: b.x + 200, y: b.y + y };
    w.place(); // decides like the pointer poll
  };
  s.lines.length = 0;
  return Object.assign(s, { w, f, at });
}

test('the pointer on a card brings the hidden view back, also when the card and the size stayed as they were', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: FROZEN_NOW });
  const s = await setup(t);
  s.at(100);
  assert.deepEqual([s.view, s.lines], [true, []], 'nothing to do, nothing logged');

  // hidden for a fullscreen app and shown again
  s.w.win.hide();
  s.view = false;
  s.at(100);
  assert.equal(s.view, false, 'not while the window is hidden');
  s.w.win.showInactive();
  s.at(100);
  assert.deepEqual([s.view, s.lines], [true, [['info', SHOWN, undefined]]]);

  // covered for a while: no event says so, and the pointer may not have moved
  s.view = false;
  s.w.place();
  assert.deepEqual([s.view, s.lines.length], [true, 1], 'one line in 5 s');
  t.mock.timers.tick(5000);
  s.view = false;
  s.w.place();
  assert.deepEqual(s.lines[1], ['info', SHOWN, { suppressed: 1 }]);
});

test('beside the opaque parts nobody asks for the view; a failing call is told and changes nothing', async (t) => {
  const s = await setup(t);
  s.at(55);
  s.at(2000);
  assert.equal(s.asked, 0);

  const bad = await setup(t, () => { throw new Error('no such function'); });
  bad.at(100);
  bad.at(100);
  assert.deepEqual(bad.lines, [['warn', 'page view check failed', { error: 'Error: no such function' }]]);
  assert.equal(bad.w.ignoring(), false, 'the window still takes the mouse');
});

test('without koffi the window takes and lets through the mouse as ever, and says nothing', async (t) => {
  const lines: unknown[][] = [];
  const p = { x: -9999, y: -9999 };
  const { w, f } = await fakeWidget({ log: (...a) => void lines.push(a), input: { cursor: () => p, keyDown: () => false } });
  t.after(() => f.emit('closed'));
  f.emit('ready-to-show');
  w.layout({ width: 400, height: 200, focusable: false, panelOpen: false, solids: [{ x: 0, y: 0, width: 400, height: 200 }] });
  lines.length = 0;
  const b = w.win.getBounds();
  Object.assign(p, { x: b.x + 200, y: b.y + 100 });
  w.place();
  assert.equal(w.ignoring(), false);
  p.y = b.y + 2000;
  w.place();
  assert.equal(w.ignoring(), true);
  assert.deepEqual(lines, []);
});
