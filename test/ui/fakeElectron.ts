// A fake `electron` for the classes in src/main (outside Electron the package is only a path string).
// Import this file first, then load the class under test with a dynamic import.
import { registerHooks } from 'node:module';
import type { Log } from '../../src/main/log.ts';
import type { PointerInput, WidgetWindow as WidgetWindowType } from '../../src/main/widgetWindow.ts';
import type { Win32 } from '../../src/main/win32.ts';

/** The window records what is asked of it; `emit` plays an Electron event. */
export interface FakeWindow { opts: Record<string, unknown>; calls: string[]; focused: boolean; emit(e: string, ...args: unknown[]): void }
export interface FakeMenuItem { label?: string; click?: () => void }

const FAKE = `
const area = { x: 0, y: 0, width: 2048, height: 1104 };
const display = { id: 1, workArea: area, bounds: area, scaleFactor: 1.25 };
export const screen = { on() {}, off() {}, getAllDisplays: () => [display], getPrimaryDisplay: () => display, getCursorScreenPoint: () => ({ x: -9999, y: -9999 }) };
export class BrowserWindow {
  static last = null;
  calls = []; handlers = {}; visible = false; focused = false;
  webContents = { on() {}, send() {}, setWindowOpenHandler() {} };
  constructor(opts) {
    this.opts = opts;
    this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
    for (const m of ['setAlwaysOnTop', 'setMenu', 'setIgnoreMouseEvents', 'setSkipTaskbar']) this[m] = (...a) => void this.calls.push(m + ':' + a[0]);
    BrowserWindow.last = this;
  }
  on(e, f) { this.handlers[e] = f; }
  once(e, f) { this.handlers[e] = f; }
  emit(e, ...args) { this.handlers[e]?.(...args); }
  isDestroyed() { return false; }
  isVisible() { return this.visible; }
  isFocused() { return this.focused; }
  getBounds() { return { ...this.bounds }; }
  setBounds(b) { this.bounds = { ...b }; }
  showInactive() { this.visible = true; this.calls.push('showInactive'); }
  hide() { this.visible = false; this.calls.push('hide'); }
  focus() { this.focused = true; }
  setFocusable(on) { this.calls.push('setFocusable:' + on); if (!on) this.focused = false; }
  getNativeWindowHandle() { return Buffer.alloc(8, 1); }
}
export const nativeImage = { createFromBitmap: () => ({}) };
export const Menu = { last: [], application: undefined, buildFromTemplate(t) { Menu.last = t; return t; }, setApplicationMenu(m) { Menu.application = m; } };
export const protocol = { schemes: [], registerSchemesAsPrivileged(s) { protocol.schemes.push(...s); }, handle(_scheme, f) { protocol.answer = f; } };
export const app = { handlers: {}, on(e, f) { app.handlers[e] = f; }, commandLine: { removeSwitch() {} } };
export class Tray { setToolTip() {} on() {} setImage() {} setContextMenu() {} destroy() {} }`;

registerHooks({
  resolve: (spec, ctx, next) => (spec === 'electron' ? { url: `data:text/javascript,${encodeURIComponent(FAKE)}`, shortCircuit: true } : next(spec, ctx)),
});

export const fakeElectron = async () =>
  (await import('electron')) as unknown as {
    BrowserWindow: { last: FakeWindow };
    Menu: { last: FakeMenuItem[]; application: unknown };
    app: { handlers: Record<string, (...args: unknown[]) => void> };
    protocol: { schemes: { scheme: string }[]; answer(req: { url: string }): Promise<Response> };
  };

/** The real WidgetWindow on a fake window. Emit 'closed' at the end: it stops the widget's timers. */
export async function fakeWidget(o: { log?: Log; win32?: Win32; input?: PointerInput } = {}): Promise<{ w: WidgetWindowType; f: FakeWindow }> {
  const { WidgetWindow } = await import('../../src/main/widgetWindow.ts');
  const w = new WidgetWindow({
    preload: 'p',
    load: async () => {},
    log: o.log ?? (() => {}),
    win32: o.win32 ?? null,
    display: () => ({ monitor: 'primary', hideOnFullscreen: true, revealDelayMs: 0, hideDelayMs: 0 }),
    pollPointer: false,
    ...(o.input ? { input: o.input } : {}),
  });
  return { w, f: (await fakeElectron()).BrowserWindow.last };
}
