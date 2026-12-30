// Win32 helpers through koffi (main process only). Everything degrades to
// `null` when koffi or a DLL cannot be loaded, and callers fall back.
import { system32 } from '../engine/systemTools.ts';
import type { Log } from './log.ts';
import { nodeRequire } from './nodeRequire.ts';

export interface Rect32 { left: number; top: number; right: number; bottom: number }

export interface ForegroundInfo {
  hwnd: bigint;
  className: string;
  rect: Rect32;
  monitor: Rect32;
  zoomed: boolean;
}

export interface Win32 {
  foreground(): ForegroundInfo | null;
  /** SHQueryUserNotificationState: 2 busy (fullscreen), 3 D3D fullscreen, 4 presentation, 5 normal... */
  notificationState(): number | null;
  keyDown(vk: number): boolean;
  foregroundHwnd(): bigint | null;
  setForeground(hwnd: bigint): boolean;
  /**
   * Adds WS_POPUP to a window. Electron's frameless windows are WS_OVERLAPPED, and
   * Windows clamps those to its minimum tracking height (38 DIP at 125 %), which
   * would make the 8 DIP peek strip a 38 DIP window. Popups have no such minimum.
   */
  makePopup(hwnd: bigint): boolean;
  /** The window's extended style (GWL_EXSTYLE). Smoke runs read WS_EX_TRANSPARENT from it (click-through). */
  exStyle(hwnd: bigint): bigint;
  /** The window's class name ('' when it cannot be read). Never the title. */
  className(hwnd: bigint): string;
  /** The window's own z-state (visible, topmost bit, band...), see ZWindow. */
  zInfo(hwnd: bigint): ZWindow;
  /** The windows above `hwnd` in z-order, nearest first (GetWindow GW_HWNDPREV walk, at most `max`). */
  windowsAbove(hwnd: bigint, max?: number): ZWindow[];
  /** The windows below `hwnd`, nearest first (GW_HWNDNEXT walk, at most `max`). */
  windowsBelow(hwnd: bigint, max?: number): ZWindow[];
  /**
   * SetWindowPos(hwnd, after, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_NOOWNERZORDER).
   * `after` is a window handle or HWND_TOPMOST (-1) / HWND_NOTOPMOST (-2); it is passed as a signed
   * pointer so -1 really arrives as (HWND)-1. Never activates anything.
   */
  insertAfter(hwnd: bigint, after: bigint): boolean;
  /** Shows the page's view in the window (a child window of Chromium) again when it is hidden; false = it was not. Never activates anything. */
  showView(hwnd: bigint): boolean;
}

/** One top-level window as the on-top guard sees it. Class names only, never titles. */
export interface ZWindow {
  hwnd: bigint;
  visible: boolean;
  minimized: boolean;
  /** DWMWA_CLOAKED (other virtual desktop, suspended app...); false when dwmapi is unavailable */
  cloaked: boolean;
  /** WS_EX_TOPMOST */
  topmost: boolean;
  className: string;
  /** GetWindowBand (undocumented); null = unknown (treated as the same band) */
  band: number | null;
}

export const WS_EX_TOPMOST = 0x8n;
export const HWND_TOPMOST = -1n;
export const HWND_NOTOPMOST = -2n;

export const WS_EX_TRANSPARENT = 0x20n;
/** never on the taskbar (and not in Alt+Tab); set through the window's `type: 'toolbar'` */
export const WS_EX_TOOLWINDOW = 0x80n;

export const VK_LBUTTON = 0x01;
export const VK_RBUTTON = 0x02;
export const VK_MBUTTON = 0x04;
export const VK_ESCAPE = 0x1b;

export function loadWin32(log: Log): Win32 | null {
  if (process.platform !== 'win32') return null;
  try {
    const koffi = nodeRequire('koffi');
    const RECT = koffi.struct('SHIFT_RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' });
    const MONITORINFO = koffi.struct('SHIFT_MONITORINFO', { cbSize: 'uint32', rcMonitor: RECT, rcWork: RECT, dwFlags: 'uint32' });
    const user32 = koffi.load(system32(process.env, 'user32.dll'));
    const shell32 = koffi.load(system32(process.env, 'shell32.dll'));
    const GetForegroundWindow = user32.func('void* __stdcall GetForegroundWindow()');
    const GetWindowRect = user32.func('bool __stdcall GetWindowRect(void* hWnd, _Out_ SHIFT_RECT* r)');
    const MonitorFromWindow = user32.func('void* __stdcall MonitorFromWindow(void* hwnd, uint32 flags)');
    const GetMonitorInfoW = user32.func('bool __stdcall GetMonitorInfoW(void* hMonitor, _Inout_ SHIFT_MONITORINFO* mi)');
    const GetClassNameW = user32.func('int __stdcall GetClassNameW(void* hWnd, _Out_ uint8_t* buf, int n)');
    const IsZoomed = user32.func('bool __stdcall IsZoomed(void* hWnd)');
    const GetAsyncKeyState = user32.func('int16 __stdcall GetAsyncKeyState(int vKey)');
    const SetForegroundWindow = user32.func('bool __stdcall SetForegroundWindow(uintptr_t hWnd)');
    const GetWindowLongPtrW = user32.func('intptr_t __stdcall GetWindowLongPtrW(uintptr_t hWnd, int idx)');
    const SetWindowLongPtrW = user32.func('intptr_t __stdcall SetWindowLongPtrW(uintptr_t hWnd, int idx, intptr_t v)');
    const SetWindowPos = user32.func('bool __stdcall SetWindowPos(uintptr_t h, uintptr_t after, int x, int y, int cx, int cy, uint32 flags)');
    const SHQueryUserNotificationState = shell32.func('int32 __stdcall SHQueryUserNotificationState(_Out_ int32* state)');
    const miSize = koffi.sizeof(MONITORINFO);
    // for the on-top guard
    const GetWindow = user32.func('uintptr_t __stdcall GetWindow(uintptr_t h, uint32 cmd)');
    const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(uintptr_t h)');
    const IsIconic = user32.func('bool __stdcall IsIconic(uintptr_t h)');
    const FindWindowExW = user32.func('uintptr_t __stdcall FindWindowExW(uintptr_t parent, uintptr_t after, str16 cls, str16 title)');
    const ShowWindow = user32.func('bool __stdcall ShowWindow(uintptr_t h, int cmd)');
    const GetClassNameP = user32.func('int __stdcall GetClassNameW(uintptr_t hWnd, _Out_ uint8_t* buf, int n)');
    // the same SetWindowPos with a SIGNED insert-after, so HWND_TOPMOST (-1) / HWND_NOTOPMOST (-2) arrive as is
    const SetWindowPosZ = user32.func('__stdcall', 'SetWindowPos', 'bool', ['uintptr_t', 'intptr_t', 'int', 'int', 'int', 'int', 'uint32']);
    let GetWindowBand: ((h: bigint, out: number[]) => boolean) | null = null;
    try {
      GetWindowBand = user32.func('bool __stdcall GetWindowBand(uintptr_t h, _Out_ uint32* band)');
    } catch {
      GetWindowBand = null; // undocumented export: unknown band = same band
    }
    let DwmGetWindowAttribute: ((h: bigint, attr: number, out: number[], cb: number) => number) | null = null;
    try {
      DwmGetWindowAttribute = koffi.load(system32(process.env, 'dwmapi.dll')).func('int32 __stdcall DwmGetWindowAttribute(uintptr_t h, uint32 attr, _Out_ uint32* pv, uint32 cb)');
    } catch {
      DwmGetWindowAttribute = null; // no dwmapi: nothing counts as cloaked
    }
    const classOf = (h: bigint): string => {
      const buf = Buffer.alloc(512);
      const n = GetClassNameP(h, buf, 256);
      return n > 0 ? buf.toString('utf16le', 0, n * 2) : '';
    };
    const zInfo = (h: bigint): ZWindow => {
      const visible = !!IsWindowVisible(h);
      const ex = BigInt(GetWindowLongPtrW(h, -20 /* GWL_EXSTYLE */));
      let cloaked = false;
      if (visible && DwmGetWindowAttribute) {
        try {
          const out = [0];
          cloaked = DwmGetWindowAttribute(h, 14 /* DWMWA_CLOAKED */, out, 4) === 0 && out[0] !== 0;
        } catch {
          cloaked = false;
        }
      }
      let band: number | null = null;
      if (GetWindowBand) {
        try {
          const out = [0];
          // 0 (ZBID_DEFAULT) says nothing about the band: unknown
          band = GetWindowBand(h, out) && out[0] !== 0 ? out[0] : null;
        } catch {
          band = null;
        }
      }
      return { hwnd: h, visible, minimized: visible && !!IsIconic(h), cloaked, topmost: (ex & WS_EX_TOPMOST) !== 0n, className: visible ? classOf(h) : '', band };
    };

    return {
      foreground() {
        const fg = GetForegroundWindow();
        if (!fg) return null;
        const rect: Rect32 = { left: 0, top: 0, right: 0, bottom: 0 };
        if (!GetWindowRect(fg, rect)) return null;
        const mon = MonitorFromWindow(fg, 2 /* MONITOR_DEFAULTTONEAREST */);
        const mi = { cbSize: miSize, rcMonitor: { left: 0, top: 0, right: 0, bottom: 0 }, rcWork: { left: 0, top: 0, right: 0, bottom: 0 }, dwFlags: 0 };
        if (!mon || !GetMonitorInfoW(mon, mi)) return null;
        const buf = Buffer.alloc(512);
        const n = GetClassNameW(fg, buf, 256);
        return { hwnd: BigInt(koffi.address(fg)), className: buf.toString('utf16le', 0, Math.max(0, n) * 2), rect, monitor: mi.rcMonitor, zoomed: !!IsZoomed(fg) };
      },
      notificationState() {
        const out = [0];
        return SHQueryUserNotificationState(out) === 0 ? out[0] : null;
      },
      keyDown(vk) {
        return (GetAsyncKeyState(vk) & 0x8000) !== 0;
      },
      foregroundHwnd() {
        const fg = GetForegroundWindow();
        return fg ? BigInt(koffi.address(fg)) : null;
      },
      setForeground(hwnd) {
        return !!SetForegroundWindow(hwnd);
      },
      exStyle(hwnd) {
        return BigInt(GetWindowLongPtrW(hwnd, -20 /* GWL_EXSTYLE */));
      },
      className(hwnd) {
        return classOf(hwnd);
      },
      zInfo,
      windowsAbove(hwnd, max = 1024) {
        const out: ZWindow[] = [];
        let h = BigInt(GetWindow(hwnd, 3 /* GW_HWNDPREV */) || 0);
        while (h !== 0n && out.length < max) {
          out.push(zInfo(h));
          h = BigInt(GetWindow(h, 3) || 0);
        }
        return out;
      },
      windowsBelow(hwnd, max = 1024) {
        const out: ZWindow[] = [];
        let h = BigInt(GetWindow(hwnd, 2 /* GW_HWNDNEXT */) || 0);
        while (h !== 0n && out.length < max) {
          out.push(zInfo(h));
          h = BigInt(GetWindow(h, 2) || 0);
        }
        return out;
      },
      insertAfter(hwnd, after) {
        // SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_NOOWNERZORDER
        return !!SetWindowPosZ(hwnd, after, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010 | 0x0200);
      },
      showView(hwnd) {
        const WS_VISIBLE = 0x10000000n;
        const next = (after: bigint) => BigInt(FindWindowExW(hwnd, after, 'Chrome_RenderWidgetHostHWND', null) || 0);
        const first = next(0n);
        for (let h = first; h !== 0n; h = next(h)) if (BigInt(GetWindowLongPtrW(h, -16 /* GWL_STYLE */)) & WS_VISIBLE) return false;
        if (first === 0n) return false;
        ShowWindow(first, 8 /* SW_SHOWNA */);
        return true;
      },
      makePopup(hwnd) {
        const GWL_STYLE = -16;
        const WS_POPUP = 0x80000000n;
        const style = BigInt(GetWindowLongPtrW(hwnd, GWL_STYLE));
        if ((style & WS_POPUP) === 0n) SetWindowLongPtrW(hwnd, GWL_STYLE, BigInt.asIntN(64, style | WS_POPUP));
        // SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED
        return !!SetWindowPos(hwnd, 0n, 0, 0, 0, 0, 0x0002 | 0x0001 | 0x0004 | 0x0010 | 0x0020);
      },
    };
  } catch (e) {
    log('warn', 'koffi unavailable: fullscreen check, click-outside and Esc fall back', { error: String(e) });
    return null;
  }
}

/**
 * Is a fullscreen app in front on ANY display? (The widget's own check is tied to
 * the widget display; here every display counts.) D3D exclusive, presentation and busy states count.
 * Without the helper the answer is unknown: undefined (the caller then uses the idle rule alone).
 */
export function fullscreenOnAnyDisplay(w32: Pick<Win32, 'foreground' | 'notificationState'> | null, ownHwnd: bigint | null): boolean | undefined {
  if (!w32) return undefined;
  try {
    const quns = w32.notificationState();
    if (quns === 2 || quns === 3 || quns === 4) return true;
    return isFullscreenForeground(w32.foreground(), ownHwnd, quns);
  } catch {
    return undefined;
  }
}

const SHELL_CLASSES = new Set(['Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd']);

/**
 * True when the foreground window owns its whole monitor: it covers the monitor
 * rect (taskbar included), is not maximized, is not the desktop / taskbar, and
 * is not AI-Shift. D3D exclusive / presentation states count as fullscreen too.
 */
export function isFullscreenForeground(fg: ForegroundInfo | null, ownHwnd: bigint | null, quns: number | null): boolean {
  if (!fg) return false;
  if (ownHwnd !== null && fg.hwnd === ownHwnd) return false;
  if (SHELL_CLASSES.has(fg.className)) return false;
  if (quns === 3 || quns === 4) return true;
  if (fg.zoomed) return false;
  const r = fg.rect;
  const m = fg.monitor;
  return r.left <= m.left && r.top <= m.top && r.right >= m.right && r.bottom >= m.bottom;
}
