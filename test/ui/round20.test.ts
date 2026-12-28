// A close request from outside never quits AI-Shift, and the log says why it quits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeElectron, fakeWidget } from './fakeElectron.ts';
import { Quitter } from '../../src/main/quit.ts';
import { buildScenario, FROZEN_NOW } from '../../src/mock/scenarios.ts';
import type { Win32 } from '../../src/main/win32.ts';

type Line = [level: string, msg: string, data: unknown];

/** Plays a `close` event; true = it was prevented. */
function close(f: { emit(e: string, ...a: unknown[]): void }): boolean {
  let prevented = false;
  f.emit('close', { preventDefault: () => void (prevented = true) });
  return prevented;
}

test('a close request AI-Shift did not start is prevented; one line per 5 s with the state, class name only, and the held-back count', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: FROZEN_NOW });
  const lines: Line[] = [];
  const win32 = { makePopup: () => true, foregroundHwnd: () => 7n, className: (h: bigint) => (h === 7n ? 'Chrome_WidgetWin_1' : '') } as unknown as Win32;
  const { w, f } = await fakeWidget({ log: (...a) => void lines.push(a as unknown as Line), win32 });
  try {
    assert.ok(close(f));
    assert.deepEqual(lines, [['warn', 'widget close request ignored', { focused: false, panelOpen: false, focusable: false, fg: 'Chrome_WidgetWin_1' }]]);

    // a repeating sender: always prevented, never a flood
    for (let i = 0; i < 40; i++) assert.ok(close(f));
    assert.equal(lines.length, 1);
    t.mock.timers.tick(5000);
    w.layout({ width: 900, height: 500, solids: [], panelOpen: true, focusable: true });
    f.focused = true;
    assert.ok(close(f));
    assert.deepEqual(lines[1], ['warn', 'widget close request ignored', { focused: true, panelOpen: true, focusable: true, fg: 'Chrome_WidgetWin_1', suppressed: 40 }]);
    assert.equal(lines.length, 2);
  } finally {
    f.emit('closed');
  }
});

test('AI-Shift quitting (allowClose) and the end of the Windows session let the window close', async () => {
  for (const how of ['allowClose', 'session-end'] as const) {
    const lines: Line[] = [];
    const { w, f } = await fakeWidget({ log: (...a) => void lines.push(a as unknown as Line) });
    try {
      assert.ok(close(f), 'refused before');
      if (how === 'allowClose') w.allowClose();
      else f.emit('session-end', { reasons: ['logoff'] });
      assert.ok(!close(f), `${how}: not prevented`);
      assert.deepEqual(lines.slice(1), how === 'allowClose' ? [] : [['info', 'Windows session is ending', { reasons: ['logoff'] }]]);
    } finally {
      f.emit('closed');
    }
  }
});

test('quit reasons: the first one stays, unknown when nothing named one', () => {
  let quits = 0;
  const q = new Quitter(() => void quits++);
  assert.equal(q.reason, 'unknown');
  q.now('second-instance');
  q.now('window-closed'); // the window goes because AI-Shift is quitting
  assert.equal(q.reason, 'second-instance');
  assert.equal(quits, 2, 'every call still quits');
});

test("the tray menu's quit item gives the reason tray", async () => {
  const { ShiftTray } = await import('../../src/main/tray.ts');
  const { Menu } = await fakeElectron();
  let quits = 0;
  const q = new Quitter(() => void quits++);
  const tray = new ShiftTray({ show() {}, settings() {}, setAuto() {}, pauseContinue() {}, quit: () => q.now('tray') });
  tray.update(buildScenario('normal', FROZEN_NOW));
  const item = Menu.last.at(-1);
  assert.equal(item?.label, 'יציאה');
  item?.click?.();
  assert.deepEqual([q.reason, quits], ['tray', 1]);
});
