// The widget never has a taskbar button (src/main/widgetWindow.ts), against a fake `electron`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeWidget } from './fakeElectron.ts';

test('the widget is a tool window from creation, so neither a focusable panel nor Windows can give it a taskbar button', async () => {
  const { w, f } = await fakeWidget();
  try {
    // Electron's only way to WS_EX_TOOLWINDOW; skipTaskbar alone is undone by setFocusable(true) and by the ghost window
    assert.equal(f.opts.type, 'toolbar');
    assert.equal(f.opts.skipTaskbar, true);
    assert.equal(f.opts.focusable, false);
    assert.equal(f.opts.show, false, 'the style is set before the first show');

    f.emit('ready-to-show');
    const panel = { width: 900, height: 500, solids: [], panelOpen: true };
    w.layout({ ...panel, focusable: true });
    w.layout({ ...panel, focusable: false });
    w.showCommand('show');
    assert.deepEqual(f.calls.filter((c) => /Focusable|showInactive/.test(c)), ['showInactive', 'setFocusable:true', 'setFocusable:false']);
    assert.ok(!f.calls.includes('setSkipTaskbar:false'));
  } finally {
    f.emit('closed'); // stops the widget's timers
  }
});
