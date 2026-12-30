// The widget gives the keyboard up while another program has it: Electron takes the focus off the window all the same,
// and Windows brings the next window below to the front. The one that was in front comes back. Against a fake window and
// a fake Windows; how the real ones behave is not asked here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Win32 } from '../../src/main/win32.ts';
import { fakeWidget } from './fakeElectron.ts';

const [USER, BELOW, BEFORE] = [11n, 22n, 33n];

/** A widget that takes the keyboard; `after` = what is in front once Electron made it a window that does not. */
async function typing(t: { after(f: () => void): void }, after: bigint | null) {
  const s = { front: BEFORE as bigint | null, set: [] as bigint[] };
  const win32 = {
    makePopup: () => true, foregroundHwnd: () => s.front, notificationState: () => 5, foreground: () => null, insertAfter: () => true, showView: () => false,
    zInfo: (hwnd: bigint) => ({ hwnd, visible: true, minimized: false, cloaked: false, topmost: true, className: '', band: null }), windowsAbove: () => [],
    setForeground: (hwnd: bigint) => { s.set.push(hwnd); s.front = hwnd; return true; },
  } as unknown as Win32;
  const { w, f } = await fakeWidget({ win32 });
  t.after(() => f.emit('closed'));
  f.emit('ready-to-show');
  const real = w.win.setFocusable.bind(w.win);
  w.win.setFocusable = (on) => {
    real(on);
    if (!on) s.front = after;
  };
  const layout = (focusable: boolean): void => w.layout({ width: 400, height: 200, focusable, panelOpen: true, solids: [{ x: 0, y: 0, width: 400, height: 200 }] });
  layout(true);
  return Object.assign(s, { f, layout });
}

test('the user went on in another window: it stays in front when the widget gives the keyboard up', async (t) => {
  for (const after of [BELOW, null]) {
    const s = await typing(t, after);
    s.f.focused = false;
    s.front = USER;
    s.layout(false);
    assert.deepEqual([s.front, s.set], [USER, [USER]], String(after));
  }
});

test('nothing else came to the front, or nothing was there: nothing is set', async (t) => {
  const same = await typing(t, USER);
  same.f.focused = false;
  same.front = USER;
  same.layout(false);
  assert.deepEqual(same.set, []);

  const none = await typing(t, BELOW);
  none.f.focused = false;
  none.front = null;
  none.layout(false);
  assert.deepEqual(none.set, []);
});

test('the widget has the keyboard: it goes back to the window from before, as ever', async (t) => {
  const s = await typing(t, BELOW);
  assert.equal(s.f.focused, true);
  s.layout(false);
  assert.deepEqual([s.front, s.set], [BEFORE, [BEFORE]]);
});
