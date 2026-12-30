// The widget window: frameless, transparent, always on top, shown
// inactive, never in the taskbar, and always exactly as big as what is visible.
// The renderer drives peek -> bar -> panel and asks for its size; this class
// places the window, watches the pointer, click-outside, Esc, displays and
// fullscreen apps, and reports host events back.
// What the page may not do (navigate, open windows, ask for permissions) is in guards.ts, for every window.
import { BrowserWindow, screen, type Display } from 'electron';
import { BRAND } from '../shared/brand.ts';
import { DEV } from '../shared/build.ts';
import type { Settings } from '../shared/contract.ts';
import type { HostEvent, LayoutRequest } from '../shared/ui-bridge.ts';
import type { Log } from './log.ts';
import { pickDisplay, pickSmokeDisplay, pixelStep, widgetBounds, type Rect } from './paths.ts';
import { ClickThrough } from './hitTest.ts';
import { fullscreenOnAnyDisplay, HWND_TOPMOST, isFullscreenForeground, VK_ESCAPE, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON, type Win32 } from './win32.ts';
import { LogLimiter, OnTopGuard, type OnTopVerdict } from './onTop.ts';

export interface WidgetWindowOptions {
  preload: string;
  load(win: BrowserWindow): Promise<void>;
  log: Log;
  win32: Win32 | null;
  display(): Settings['display'];
  /** Poll the cursor (hover, click-through, click outside, Esc). */
  pollPointer: boolean;
  /**
   * Where the cursor and the key states come from. Default: the real cursor and
   * GetAsyncKeyState. Smoke runs inject a fake pointer that goes through the SAME
   * polling code, and report no keys down, so a real click never disturbs a run.
   */
  input?: PointerInput;
  /** Smoke runs: place the window on the first non-primary display. */
  smokeMonitor?: boolean;
  /** false = never make the window focusable (smoke runs: panels with inputs open without taking focus). Default true. */
  allowFocus?: boolean;
}

export interface PointerInput {
  cursor(): { x: number; y: number };
  keyDown(vk: number): boolean;
}

const PEEK = { width: 180, height: 8 };
const POINTER_MS = 50;
const FULLSCREEN_MS = 1000;
/** on-top checks while the pointer is inside or a panel is open (the 1 s timer covers the rest) */
const ONTOP_HOVER_MS = 250;
const ONTOP_LOG_MS = 5000;

/** what the on-top guard did, for smoke runs */
export interface OnTopStats {
  checks: number;
  raises: number;
  last: { reason: string; at: number; ok: boolean; verdict: OnTopVerdict } | null;
}

export class WidgetWindow {
  readonly win: BrowserWindow;
  private size = { ...PEEK };
  private req: LayoutRequest = { ...PEEK, focusable: false, panelOpen: false, solids: [] };
  // click-through: decided here only, from the cursor and the renderer's opaque rectangles
  private hit = new ClickThrough();
  private buttonsWasDown = false;
  private escWasDown = false;
  private prevForeground: bigint | null = null;
  private hiddenForFullscreen = false;
  private ready = false;
  private timers: ReturnType<typeof setInterval>[] = [];
  private displayId: number | null = null;
  // keep the widget above normal windows (see onTop.ts)
  private onTop = new OnTopGuard();
  private onTopLog = new LogLimiter(ONTOP_LOG_MS);
  private lastOnTopAt = 0;
  readonly onTopStats: OnTopStats = { checks: 0, raises: 0, last: null };
  // a close request counts only when AI-Shift itself is quitting (or Windows ends the session)
  private closeAllowed = false;
  private closeLog = new LogLimiter();
  private viewLog = new LogLimiter();

  private o: WidgetWindowOptions;

  constructor(o: WidgetWindowOptions) {
    this.o = o;
    const b = this.bounds();
    this.win = new BrowserWindow({
      ...b,
      transparent: true,
      backgroundColor: '#00000000',
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      // WS_EX_TOOLWINDOW from creation. skipTaskbar alone is a one-off removal: setFocusable(true)
      // adds the button again, and so does Windows itself when it swaps its "not responding" ghost back
      type: 'toolbar',
      focusable: false,
      hasShadow: false,
      alwaysOnTop: true,
      show: false,
      // without these Windows applies its minimum tracking size (about 38 px high)
      minWidth: 1,
      minHeight: 1,
      title: BRAND.productName,
      webPreferences: {
        preload: o.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webviewTag: false,
        devTools: DEV,
        backgroundThrottling: false,
        spellcheck: false,
      },
    });
    const win = this.win;
    const own = this.ownHwnd();
    if (o.win32 && own !== null) {
      try {
        o.win32.makePopup(own);
      } catch (e) {
        o.log('warn', 'could not make the widget a popup window; the peek window keeps the 38 DIP minimum height', { error: String(e) });
      }
    }
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setMenu(null);
    win.webContents.on('render-process-gone', (_e, d) => {
      this.o.log('error', 'renderer gone, reloading', d);
      if (!win.isDestroyed()) setTimeout(() => void this.o.load(win), 500);
    });
    win.webContents.on('console-message', (e) => {
      if (e.level === 'error') this.o.log('warn', 'renderer console error', { message: e.message.slice(0, 500) });
    });
    win.on('blur', () => {
      if (this.req.focusable) this.send({ type: 'outside-click' });
    });
    win.on('close', (e) => this.onClose(e));
    // sign-out / shutdown: Windows ends the process itself (no before-quit), so say why the log stops here
    win.on('session-end', (e) => {
      this.allowClose();
      this.o.log('info', 'Windows session is ending', { reasons: e.reasons });
    });
    win.once('ready-to-show', () => {
      this.ready = true;
      this.place();
      if (!this.hiddenForFullscreen) win.showInactive();
      this.updateHit();
      this.o.log('info', 'window shown', { bounds: win.getBounds() });
      this.keepOnTop('show:ready');
    });

    const replace = () => this.place();
    screen.on('display-metrics-changed', replace);
    screen.on('display-added', replace);
    screen.on('display-removed', replace);
    win.on('closed', () => {
      screen.off('display-metrics-changed', replace);
      screen.off('display-added', replace);
      screen.off('display-removed', replace);
      for (const t of this.timers) clearInterval(t);
    });

    if (o.pollPointer) this.timers.push(setInterval(() => this.pollPointer(), POINTER_MS));
    this.timers.push(setInterval(() => this.pollFullscreen(), FULLSCREEN_MS));
    void o.load(win);
  }

  /** The display the widget lives on (settings.display.monitor, falling back to primary). */
  display(): Display {
    if (DEV && this.o.smokeMonitor) return pickSmokeDisplay(screen.getAllDisplays(), screen.getPrimaryDisplay());
    return pickDisplay(screen.getAllDisplays(), screen.getPrimaryDisplay(), this.o.display().monitor);
  }

  private cursor(): { x: number; y: number } {
    return this.o.input ? this.o.input.cursor() : screen.getCursorScreenPoint();
  }

  private keyDown(vk: number): boolean {
    if (this.o.input) return this.o.input.keyDown(vk);
    return this.o.win32?.keyDown(vk) ?? false;
  }

  /** The applied click-through state (null before the first decision). For smoke reports. */
  ignoring(): boolean | null {
    return this.hit.ignore;
  }

  bounds(): Rect {
    const d = this.display();
    return widgetBounds(d.workArea, this.size, pixelStep(d.scaleFactor));
  }

  /** Re-apply size + position (layout requests, display / DPI / settings changes). */
  place(): void {
    if (this.win.isDestroyed()) return;
    const d = this.display();
    if (this.displayId !== null && this.displayId !== d.id) this.o.log('info', 'widget moved to display', { id: d.id });
    this.displayId = d.id;
    const b = widgetBounds(d.workArea, this.size, pixelStep(d.scaleFactor));
    const cur = this.win.getBounds();
    if (cur.x !== b.x || cur.y !== b.y || cur.width !== b.width || cur.height !== b.height) this.win.setBounds(b, false);
    this.updateHit();
  }

  layout(req: LayoutRequest): void {
    const prev = this.req;
    this.req = req;
    this.size = { width: Math.max(1, Math.ceil(req.width)), height: Math.max(1, Math.ceil(req.height)) };
    this.place(); // also re-decides click-through with the new rectangles
    if (req.focusable !== prev.focusable && this.o.allowFocus !== false) this.setFocusable(req.focusable);
  }

  /**
   * Re-decide click-through from the cursor, the window bounds and the opaque rectangles.
   * Called on every pointer poll, every layout request, every placement and after a show.
   * Transparent gaps (beside narrower toasts, between bar and panel) let clicks through.
   * `forward: true` only keeps hover styles fresh; correctness never depends on it.
   */
  private updateHit(): void {
    if (this.win.isDestroyed()) return;
    const h = this.hit.update({
      visible: this.win.isVisible() && !this.hiddenForFullscreen,
      bounds: this.win.getBounds(),
      solids: this.req.solids,
      pointer: this.cursor(),
    });
    if (h.changed) this.win.setIgnoreMouseEvents(!h.solid, { forward: true });
    if (h.insideChanged && this.o.pollPointer) this.send({ type: 'hover', inside: h.inside });
    // the pointer reached the widget (top of the screen): the bar must come up above a browser at once
    if (h.insideChanged && h.inside) this.keepOnTop('hover');
    if (h.solid) this.keepClickable();
  }

  /**
   * In a window that never takes the focus, a press arrives only through the page's view, a child window of Chromium:
   * the window itself tells Windows to drop it. Chromium hides that view with the window, and also while something
   * covers the window; with `backgroundThrottling: false` it comes back only when the window changes its size. A card
   * that stays as it is would take no click any more. So the view is there whenever the pointer is on an opaque part.
   */
  private keepClickable(): void {
    const own = this.ownHwnd();
    if (!this.o.win32 || own === null) return;
    try {
      if (!this.o.win32.showView(own)) return;
      const held = this.viewLog.take(Date.now());
      if (held !== null) this.o.log('info', 'the page view was hidden, clicks would have been lost: shown again', held > 0 ? { suppressed: held } : undefined);
    } catch (e) {
      if (this.viewLog.take(Date.now()) !== null) this.o.log('warn', 'page view check failed', { error: String(e) });
    }
  }

  private setFocusable(on: boolean): void {
    const w32 = this.o.win32;
    if (on) {
      this.prevForeground = w32?.foregroundHwnd() ?? null;
      this.win.setFocusable(true);
      this.win.focus();
    } else {
      const hadFocus = this.win.isFocused();
      const inFront = hadFocus ? null : w32?.foregroundHwnd() ?? null;
      this.win.setFocusable(false);
      // Give the keyboard back to the window the user was working in before the settings panel opened.
      if (hadFocus && this.prevForeground !== null && w32) w32.setForeground(this.prevForeground);
      // Electron also takes the focus off a window that does not have it, and the next window below comes to the front:
      // the one the user works in now stays there.
      if (inFront !== null && inFront !== this.ownHwnd() && w32 && w32.foregroundHwnd() !== inFront) w32.setForeground(inFront);
      this.prevForeground = null;
    }
  }

  send(e: HostEvent): void {
    if (!this.win.isDestroyed()) this.win.webContents.send('shift:host', e);
  }

  showCommand(command: 'show' | 'settings' | 'activity'): void {
    if (this.hiddenForFullscreen) return;
    if (!this.win.isVisible()) this.win.showInactive();
    this.updateHit();
    this.keepOnTop('show:command');
    this.send({ type: 'command', command });
  }

  /** main.ts calls this when AI-Shift is quitting; until then a close request is refused. */
  allowClose(): void {
    this.closeAllowed = true;
  }

  /** A WM_CLOSE from outside (or Alt+F4 on a focused panel) must not quit the whole app. Log: class name only. */
  private onClose(e: Electron.Event): void {
    if (this.closeAllowed) return;
    e.preventDefault();
    const held = this.closeLog.take(Date.now());
    if (held === null) return;
    const w32 = this.o.win32;
    let fg = '';
    try {
      fg = w32?.className(w32.foregroundHwnd() ?? 0n) ?? '';
    } catch {
      fg = '';
    }
    this.o.log('warn', 'widget close request ignored', {
      focused: this.win.isFocused(),
      panelOpen: this.req.panelOpen,
      focusable: this.req.focusable,
      fg,
      ...(held > 0 ? { suppressed: held } : {}),
    });
  }

  ownHwnd(): bigint | null {
    try {
      const buf = this.win.getNativeWindowHandle();
      return buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0));
    } catch {
      return null;
    }
  }

  private pollPointer(): void {
    if (this.win.isDestroyed()) return;
    this.updateHit();
    if (!this.win.isVisible()) return;
    if ((this.req.panelOpen || this.hit.inside) && Date.now() - this.lastOnTopAt >= ONTOP_HOVER_MS) this.keepOnTop(this.req.panelOpen ? 'panel' : 'hover');
    const inside = this.hit.inside;
    const solid = this.hit.ignore === false;
    const w32 = this.o.win32;
    if ((!w32 && !this.o.input) || !this.req.panelOpen) {
      this.buttonsWasDown = false;
      this.escWasDown = false;
      return;
    }
    // Click outside: a mouse button goes down while the pointer is not over an opaque part.
    const down = this.keyDown(VK_LBUTTON) || this.keyDown(VK_RBUTTON) || this.keyDown(VK_MBUTTON);
    if (down && !this.buttonsWasDown && !(inside && solid)) this.send({ type: 'outside-click' });
    this.buttonsWasDown = down;
    // Esc while a non-focusable panel is open (the focused settings panel gets the key itself).
    const esc = !this.win.isFocused() && this.keyDown(VK_ESCAPE);
    if (esc && !this.escWasDown) this.send({ type: 'escape' });
    this.escWasDown = esc;
  }

  private pollFullscreen(): void {
    if (this.win.isDestroyed() || !this.ready) return;
    const w32 = this.o.win32;
    let hide = false;
    if (w32 && this.o.display().hideOnFullscreen) {
      const fg = w32.foreground();
      if (isFullscreenForeground(fg, this.ownHwnd(), w32.notificationState()) && fg) {
        const m = fg.monitor;
        const dip = screen.screenToDipRect(null, { x: m.left, y: m.top, width: m.right - m.left, height: m.bottom - m.top });
        hide = screen.getDisplayMatching(dip).id === this.display().id;
      }
    }
    if (hide === this.hiddenForFullscreen) {
      this.keepOnTop('timer');
      return;
    }
    this.hiddenForFullscreen = hide;
    this.o.log('info', hide ? 'hidden: fullscreen app on the widget display' : 'shown: fullscreen app left');
    if (hide) this.win.hide();
    else this.win.showInactive();
    this.updateHit();
    this.send({ type: 'hidden', hidden: hide });
    if (!hide) this.keepOnTop('show:fullscreen-left');
  }

  /**
   * Re-assert topmost when a normal window ended up above the widget or the own
   * WS_EX_TOPMOST bit is gone (onTop.ts decides; each raise is verified at once, a futile one backs off).
   * Nothing at all (no window walk, no SetWindowPos) before ready, while hidden, or while a
   * fullscreen app is in front on any display. Log: class names only, never titles.
   */
  private keepOnTop(reason: string): void {
    if (this.win.isDestroyed()) return;
    const now = Date.now();
    this.lastOnTopAt = now;
    const w32 = this.o.win32;
    const own = this.ownHwnd();
    const shown = this.win.isVisible() && !this.hiddenForFullscreen;
    if (!w32 || own === null) {
      // without koffi nothing can be read: only Electron's own re-assert, on hover / show, at most every 5 s
      if (!this.ready || !shown || reason === 'timer' || reason === 'panel') return;
      if (this.onTopLog.take(now) === null) return;
      this.onTopStats.raises++;
      this.win.setAlwaysOnTop(true, 'screen-saver');
      return;
    }
    this.onTopStats.checks++;
    let ok = false;
    const read = () => {
      try {
        const me = w32.zInfo(own);
        return { ownTopmost: me.topmost, ownBand: me.band, above: w32.windowsAbove(own) };
      } catch (e) {
        this.o.log('warn', 'on-top check failed', { error: String(e) });
        return null;
      }
    };
    const raise = () => {
      try {
        ok = w32.insertAfter(own, HWND_TOPMOST);
      } catch (e) {
        this.o.log('warn', 'on-top raise failed', { error: String(e) });
      }
      if (!ok) this.win.setAlwaysOnTop(true, 'screen-saver');
    };
    const v = this.onTop.check(now, { ready: this.ready, shown, fullscreen: () => fullscreenOnAnyDisplay(w32, own) }, read, raise);
    if (v.kind === 'skip' || v.kind === 'blocked') return;
    if (v.rearmed) this.o.log('info', 'on-top guard re-armed (the widget is back on top; back-off reset)');
    if (v.kind === 'ok') return;
    this.onTopStats.raises++;
    this.onTopStats.last = { reason, at: now, ok, verdict: v };
    if (v.futileStart) this.o.log('warn', 'widget raise did not help; backing off and trying again', { reason, blockers: v.blockers, above: v.nearest?.className ?? null, flag: v.flag, retryInMs: v.backoffMs });
    const held = this.onTopLog.take(now);
    if (held === null) return;
    let fg = '';
    try {
      const h = w32.foregroundHwnd();
      fg = h === null ? '' : w32.className(h);
    } catch {
      fg = '';
    }
    this.o.log('info', 'widget raised above other windows', {
      reason,
      blockers: v.blockers,
      above: v.nearest?.className ?? null,
      fg,
      flag: v.flag,
      worked: v.worked,
      ...(ok ? {} : { call: 'failed' }),
      ...(held > 0 ? { suppressed: held } : {}),
    });
  }
}
