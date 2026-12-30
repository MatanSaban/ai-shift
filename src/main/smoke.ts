// Scripted smoke runs that quit by themselves.
//
// SHIFT_SMOKE=1     mock engine (SHIFT_MOCK=<scenario>)
// SHIFT_SMOKE=real  real engine (with SHIFT_DRY_RUN=1 and a temp SHIFT_DATA_DIR)
//
// Both drive a FAKE pointer through the widget's real polling code (WidgetWindow.input):
// hover, click-through and click-outside run exactly as on the desktop, only the cursor
// position is scripted. After each pointer step the window's extended style is read
// through koffi: WS_EX_TRANSPARENT set = clicks go through, clear = the window takes them.
// The window never takes focus (allowFocus: false), and with SHIFT_SMOKE_MONITOR=secondary
// it sits on a secondary monitor, away from a widget that is in use.
//
// SHIFT_MOCK=awaiting is a run of its own: does a press on a card arrive after the window was hidden, or covered?
// With SHIFT_SMOKE_SEARCH=1 as well it is another one: searching by title, and what the window is meanwhile.
//
// A monitor that is switched on, off or over moves the window for a moment, and until Windows and Chromium agree about
// the monitors again, the window is reported in the scale of another one (that took up to 3 s). What is read in such a
// moment says nothing about AI-Shift. So a snapshot looks again, and a stage with the pointer is done again.
import { BrowserWindow, screen } from 'electron';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppState } from '../shared/contract.ts';
import { explorerExe, system32 } from '../engine/systemTools.ts';
import type { OpenSigned } from '../engine/trust.ts';
import type { Log } from './log.ts';
import { nodeRequire } from './nodeRequire.ts';
import { HWND_NOTOPMOST, HWND_TOPMOST, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, type Win32, type ZWindow } from './win32.ts';
import { isBlocker } from './onTop.ts';
import type { PointerInput, WidgetWindow } from './widgetWindow.ts';

export class FakePointer implements PointerInput {
  p = { x: -100_000, y: -100_000 };
  cursor() {
    return this.p;
  }
  keyDown() {
    return false; // a real click or Esc on the desktop never reaches a smoke run
  }
}

interface Snap {
  name: string;
  bounds: Electron.Rectangle;
  sheet: { width: number; height: number } | null;
  match: boolean;
  focused: boolean;
  foregroundIsShift: boolean | null;
  visible: boolean;
  image: string | null;
}

interface Check {
  name: string;
  pass: boolean;
  detail: string;
}

export interface SmokeReport {
  ok: boolean;
  tag: string | null;
  availWidth: number | null;
  display: Electron.Rectangle;
  snaps: Snap[];
  checks: Check[];
  skipped: string[];
  notes: string[];
}

interface Rect { x: number; y: number; width: number; height: number }

/** So long a window that is not in its place, or not as big as its content, is looked at again. */
const SETTLE_MS = 6000;
/** In its place for so long = nothing moves it any more. */
const STEADY_MS = 300;
/** How often a stage is done again. */
const AGAIN = 5;
/** The same place and size. Bounds are snapped to whole device pixels (at most one pixel step, 4 DIP at 125 %). */
const near = (a: Rect, b: Rect) => [a.x - b.x, a.y - b.y, a.width - b.width, a.height - b.height].every((d) => Math.abs(d) < 5);

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function js<T = unknown>(win: BrowserWindow, code: string): Promise<T> {
  try {
    return (await win.webContents.executeJavaScript(code, true)) as T;
  } catch {
    return null as T;
  }
}

export interface SmokeOptions {
  widget: WidgetWindow;
  win32: Win32 | null;
  openSigned?: OpenSigned;
  log: Log;
  outDir: string;
  pointer: FakePointer;
  getState(): AppState;
  hideDelayMs: number;
  tag?: string;
  scenario?: string | null;
  /** 'also' = the on-top stage after the usual steps, 'only' = just that stage */
  onTop?: 'also' | 'only' | null;
  settleMs?: number;
}

/** Shared tools of both runs. */
export function harness(o: SmokeOptions) {
  const { widget, win32, pointer } = o;
  const win = widget.win;
  const snaps: Snap[] = [];
  const checks: Check[] = [];
  const skipped: string[] = [];
  const notes: string[] = [];
  const settleMs = o.settleMs ?? SETTLE_MS;
  mkdirSync(o.outDir, { recursive: true });

  // is the window where AI-Shift puts it, and do the monitors stay as they are?
  let movedAt = 0;
  let moves = 0;
  const moved = () => {
    if (Date.now() - movedAt >= STEADY_MS) moves++;
    movedAt = Date.now();
  };
  setInterval(() => { if (!win.isDestroyed() && !near(win.getBounds(), widget.bounds())) moved(); }, 25).unref();
  screen.on('display-added', moved);
  screen.on('display-removed', moved);
  screen.on('display-metrics-changed', moved);
  const steady = async () => {
    for (const t0 = Date.now(); Date.now() - movedAt < STEADY_MS && Date.now() - t0 < settleMs;) await wait(50);
  };

  const check = (name: string, pass: boolean, detail = '') => {
    checks.push({ name, pass, detail });
    o.log('info', `smoke check ${pass ? 'passed' : 'FAILED'}: ${name}`, { detail });
  };

  /**
   * Runs a stage. When a check of it failed and the window was moved meanwhile, its checks do not count, and it starts
   * again, with `restart`.
   */
  const stage = async (run: () => Promise<void>, restart: () => Promise<unknown>) => {
    for (let left = AGAIN; ; left--) {
      await steady();
      const [n, before] = [checks.length, moves];
      await run();
      const failed = checks.slice(n).filter((c) => !c.pass);
      if (!failed.length || moves === before || left === 0) return;
      checks.length = n;
      notes.push(`the monitors changed, or something moved the window, and these checks failed: ${failed.map((c) => c.name).join(', ')}. The stage starts again`);
      await steady();
      await restart();
    }
  };

  /** Element rect in window DIP (n-th match), or null. */
  const rect = (sel: string, index = 0) =>
    js<Rect | null>(win, `(() => { const el = document.querySelectorAll(${JSON.stringify(sel)})[${index}]; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height } })()`);

  /** Move the fake pointer to a window-relative point (DIP). */
  const pointAt = (x: number, y: number) => {
    const b = widget.bounds();
    pointer.p = { x: Math.round(b.x + x), y: Math.round(b.y + y) };
  };
  const pointCenter = (r: Rect) => pointAt(r.x + r.width / 2, r.y + r.height / 2);
  const pointOutside = () => {
    const b = widget.bounds();
    pointer.p = { x: b.x + b.width + 300, y: b.y + 500 };
  };

  const transparent = (): boolean | null => {
    const h = widget.ownHwnd();
    if (!win32 || h === null) return null;
    return (win32.exStyle(h) & WS_EX_TRANSPARENT) !== 0n;
  };

  /** Waits up to `within` ms for the window to be click-through (true) or to take the mouse (false). */
  const expectThrough = async (name: string, wantThrough: boolean, within = 250) => {
    const t0 = Date.now();
    let ex = transparent();
    while (ex !== wantThrough && Date.now() - t0 < within) {
      await wait(20);
      ex = transparent();
    }
    const ms = Date.now() - t0;
    check(name, ex === wantThrough, `WS_EX_TRANSPARENT=${ex} after ${ms} ms (want ${wantThrough}); applied ignore=${widget.ignoring()}`);
    return ex === wantThrough;
  };

  const click = async (sel: string, label: string, index = 0) => {
    const ok = await js<boolean>(win, `(() => { const el = document.querySelectorAll(${JSON.stringify(sel)})[${index}]; if (!el || el.disabled) return false; el.click(); return true })()`);
    notes.push(`click ${label}: ${ok ? 'done' : 'not found'}`);
    return ok;
  };

  const own = () => widget.ownHwnd();
  const look = async () => {
    const bounds = win.getBounds();
    const sheet = await js<{ width: number; height: number } | null>(win, `(() => { const r = document.querySelector('.sheet')?.getBoundingClientRect(); return r ? { width: Math.ceil(r.width), height: Math.ceil(r.height) } : null })()`);
    // (never smaller than the content, and bigger only by the snapping to whole device pixels)
    const dw = sheet ? bounds.width - sheet.width : -1;
    const dh = sheet ? bounds.height - sheet.height : -1;
    return { bounds, sheet, match: near(bounds, widget.bounds()) && dw >= 0 && dw < 5 && dh >= 0 && dh < 5 };
  };
  const snap = async (name: string, capture = true) => {
    let seen = await look();
    for (const t0 = Date.now(); !seen.match && Date.now() - t0 < settleMs; seen = await look()) await wait(50);
    let image: string | null = null;
    if (capture && win.isVisible()) {
      const img = await win.webContents.capturePage();
      image = `electron-${o.tag ? `${o.tag}-` : ''}${name}.png`;
      writeFileSync(join(o.outDir, image), img.toPNG());
    }
    const fg = win32?.foregroundHwnd() ?? null;
    const h = own();
    const s: Snap = { name, ...seen, focused: win.isFocused(), foregroundIsShift: fg === null || h === null ? null : fg === h, visible: win.isVisible(), image };
    snaps.push(s);
    o.log('info', `smoke step: ${name}`, s);
    return s;
  };

  const ready = async () => {
    for (let i = 0; i < 100 && !(win.isVisible() && (await js<boolean>(win, 'document.documentElement.dataset.ready === "1"'))); i++) await wait(100);
    await wait(500);
    moves = 0; // (until now the window was still being made)
  };

  /** Pointer onto the peek, wait for the bar. */
  const reveal = async () => {
    const pk = (await rect('.peek')) ?? { x: win.getBounds().width / 2 - 1, y: 0, width: 2, height: 4 };
    pointCenter(pk);
    await wait(900);
  };

  /** Leave the window straight from a chip and come straight back, `times` times: click-through has to follow each time. */
  const leaveAndReturn = (times: number, label: string) => stage(async () => {
    const chip = await rect('.bar [data-act="chip"]');
    if (!chip) {
      check(`${label}: chip found`, false);
      return;
    }
    pointCenter(chip);
    await expectThrough(`a ${label}: pointer on a chip takes the mouse`, false);
    for (let i = 1; i <= times; i++) {
      pointOutside();
      await expectThrough(`${i === 1 ? 'b' : 'd'} ${label}: pointer outside -> click-through (#${i})`, true);
      pointCenter(chip);
      await expectThrough(`${i === 1 ? 'c' : 'd'} ${label}: straight back onto the chip takes the mouse (#${i})`, false);
    }
  }, reveal);

  const finish = async (fgBefore: bigint | null): Promise<SmokeReport> => {
    if (moves) notes.push(`the monitors changed, or something moved the window, ${moves} time(s) during the run`);
    const fgAfter = win32?.foregroundHwnd() ?? null;
    if (fgBefore !== null && fgAfter !== null && fgBefore !== fgAfter) notes.push('foreground window changed during the run (may be the user)');
    const noFocus = snaps.every((s) => !s.focused && s.foregroundIsShift !== true);
    check('never focused', noFocus);
    // the style that keeps the widget off the taskbar is still there after everything the run did
    const h = own();
    if (win32 && h !== null) check('never on the taskbar: WS_EX_TOOLWINDOW still set', (win32.exStyle(h) & WS_EX_TOOLWINDOW) !== 0n, `ex=0x${win32.exStyle(h).toString(16)}`);
    // a native call that works in node can still fail in Electron (foreign memory), so the unit tests do not answer this
    const signed = await Promise.resolve(o.openSigned?.(explorerExe(process.env))).catch(String);
    if (typeof signed === 'object') signed.close();
    const [signer, at] = typeof signed === 'object' ? [signed.signer, signed.path] : [signed, null];
    check('the signature of a program can be read', signer === 'Microsoft Corporation' && at?.toLowerCase() === explorerExe(process.env).toLowerCase(), `explorer.exe: ${signer}`);
    const availWidth = await js<number>(win, 'window.screen.availWidth');
    notes.push(`window.screen.availWidth = ${availWidth}; widget display work area ${JSON.stringify(widget.display().workArea)}`);
    const sizesOk = snaps.every((s) => s.match && s.visible);
    check('window bounds match the visible content in every snapshot', sizesOk, snaps.filter((s) => !s.match || !s.visible).map((s) => s.name).join(', '));
    return { ok: checks.every((c) => c.pass), tag: o.tag ?? null, availWidth, display: widget.display().workArea, snaps, checks, skipped, notes };
  };

  return { win, snaps, checks, skipped, notes, check, stage, rect, pointAt, pointCenter, pointOutside, expectThrough, click, snap, ready, reveal, leaveAndReturn, finish };
}

/** With the panel of the first account open: pointer in the gap above it, on it, then Esc under a resting pointer. */
const panelChecks = (h: ReturnType<typeof harness>, o: SmokeOptions, label: string) => h.stage(async () => {
  const bar = await h.rect('.bar');
  const panel = await h.rect('.panel');
  if (!bar || !panel) {
    h.check(`${label}: bar and panel found`, false);
    return;
  }
  const gapY = (bar.y + bar.height + panel.y) / 2;
  h.pointAt(panel.x + panel.width / 2, gapY);
  await h.expectThrough(`e ${label}: pointer in the gap between bar and panel -> click-through`, true);
  h.pointCenter(panel);
  await h.expectThrough(`f ${label}: pointer on the panel takes the mouse`, false);
  o.widget.send({ type: 'escape' });
  await h.expectThrough(`g ${label}: Esc closes the panel under a resting pointer -> click-through within 300 ms`, true, 300);
}, async () => {
  await h.click('.bar [data-act="chip"]', 'first chip again');
  await wait(900);
});

export async function runSmoke(o: SmokeOptions): Promise<SmokeReport> {
  const h = harness(o);
  const fgBefore = o.win32?.foregroundHwnd() ?? null;
  await h.ready();
  if (o.onTop === 'only') {
    await onTopChecks(h, o);
    return h.finish(fgBefore);
  }
  if (process.env.SHIFT_SMOKE_SEARCH === '1') {
    await searchChecks(h, o);
    return h.finish(fgBefore);
  }
  if (o.scenario === 'awaiting') {
    await clickChecks(h, o);
    return h.finish(fgBefore);
  }

  h.pointOutside();
  await h.snap('1-peek');
  await h.expectThrough('peek: pointer far away -> click-through', true);
  await h.reveal();
  await h.snap('2-bar');
  await h.leaveAndReturn(6, 'bar'); // b + c once, then five more (d)

  await h.click('.bar [data-act="chip"]', 'first chip');
  await wait(900);
  await h.snap('3-account-panel');
  await panelChecks(h, o, 'account panel');
  await wait(500);
  await h.snap('4-panel-closed');

  // back on the bar (Esc left the pointer below it): activity panel, closed by a click outside
  const chip = await h.rect('.bar [data-act="chip"]');
  if (chip) h.pointCenter(chip);
  await wait(300);
  await h.click('.bar [data-act="activity"]', 'activity');
  await wait(900);
  await h.snap('5-activity-panel');
  o.widget.send({ type: 'outside-click' });
  await wait(700);
  await h.snap('6-activity-closed', false);

  // the Add panel asks for focus; smoke runs never grant it, so only its size is checked here
  await h.click('.bar [data-act="add-account"]', 'add account');
  await wait(900);
  await h.snap('7-add-panel');
  h.skipped.push('Add panel: typing a name, Enter submits, Esc in the field (needs keyboard focus)');
  o.widget.send({ type: 'escape' });
  await wait(700);

  if (o.scenario === 'pending') {
    const idx = await js<number>(h.win, `[...document.querySelectorAll('.bar [data-act="chip"]')].findIndex((el) => /:added-/.test(el.dataset.account || ''))`);
    if (idx >= 0 && (await h.click('.bar [data-act="chip"]', 'pending chip', idx))) {
      await wait(900);
      await h.snap('8-pending-panel');
      h.check('pending panel shows the next step', !!(await js<boolean>(h.win, `!!document.querySelector('.panel--pending .pending__step')`)));
      h.skipped.push('rename in the panel header (needs keyboard focus)');
      o.widget.send({ type: 'escape' });
      await wait(700);
    } else h.check('pending chip found', false);
  }

  if (o.scenario === 'moving') {
    await h.click('.bar [data-act="chip"]', 'first chip (moving)');
    await wait(900);
    const before = JSON.stringify(o.getState().transfers.map((t) => t.id));
    const opened = await h.click('.task--running [data-act="task-move"]:not(:disabled)', 'move on a running task');
    await wait(300);
    await h.click('.movemenu [data-act="move-target"]:not(:disabled)', 'first target');
    await wait(400);
    const warn = await js<boolean>(h.win, `!!document.querySelector('[data-act="running-warning"]')`);
    const after = JSON.stringify(o.getState().transfers.map((t) => t.id));
    h.check('running task: the warning shows and nothing is dispatched', opened && warn && before === after, `warning=${warn} transfers unchanged=${before === after}`);
    await h.snap('9-running-warning');
    await h.click('[data-act="running-cancel"]', 'cancel');
    await wait(300);
    o.widget.send({ type: 'escape' });
    await wait(700);
  }

  h.pointOutside();
  await wait(o.hideDelayMs + 900);
  await h.snap('10-peek-again');
  await h.expectThrough('peek again: pointer away -> click-through', true);
  if (o.onTop === 'also') await onTopChecks(h, o);
  return h.finish(fgBefore);
}

type Press = 'arrives' | 'dropped' | 'elsewhere';

/**
 * A press of the left button as Windows does it, without the cursor of the desktop: Windows says which window is at the
 * point, that window is asked WM_MOUSEACTIVATE, and when its answer drops the press, no button message follows. The
 * messages go to windows of this run only. `ask`: only the question, no button.
 */
function loadPress(own: bigint): (at: { x: number; y: number }, ask?: boolean) => Press {
  const koffi = nodeRequire('koffi');
  const user32 = koffi.load(system32(process.env, 'user32.dll'));
  koffi.struct('SMOKE_POINT', { x: 'int32', y: 'int32' });
  const WindowFromPoint = user32.func('uintptr_t __stdcall WindowFromPoint(SMOKE_POINT p)');
  const ScreenToClient = user32.func('bool __stdcall ScreenToClient(uintptr_t h, _Inout_ SMOKE_POINT* p)');
  const GetAncestor = user32.func('uintptr_t __stdcall GetAncestor(uintptr_t h, uint32 flags)');
  const SendMessageW = user32.func('intptr_t __stdcall SendMessageW(uintptr_t h, uint32 msg, uintptr_t w, intptr_t l)');
  const PostMessageW = user32.func('bool __stdcall PostMessageW(uintptr_t h, uint32 msg, uintptr_t w, intptr_t l)');
  return (at, ask = false) => {
    const px = screen.dipToScreenPoint(at);
    const to = BigInt(WindowFromPoint(px));
    if (BigInt(GetAncestor(to, 2 /* GA_ROOT */)) !== own) return 'elsewhere';
    const answer = Number(SendMessageW(to, 0x0021 /* WM_MOUSEACTIVATE */, own, (0x0201 << 16) | 1 /* HTCLIENT */));
    if (answer === 2 /* MA_ACTIVATEANDEAT */ || answer === 4 /* MA_NOACTIVATEANDEAT */) return 'dropped';
    if (ask) return 'arrives';
    const c = { ...px };
    ScreenToClient(to, c);
    const l = (c.y << 16) | (c.x & 0xffff);
    PostMessageW(to, 0x0200 /* WM_MOUSEMOVE */, 0, l);
    PostMessageW(to, 0x0201 /* WM_LBUTTONDOWN */, 1, l);
    PostMessageW(to, 0x0202 /* WM_LBUTTONUP */, 0, l);
    return 'arrives';
  };
}

/**
 * Do the buttons of a card that stays still work after the window was hidden for a fullscreen app, and after something
 * lay over it for a while? (`click` of the harness calls the button in the page: it knows nothing about the window.)
 */
const clickChecks = (h: ReturnType<typeof harness>, o: SmokeOptions) => h.stage(async () => {
  const own = o.widget.ownHwnd();
  const close = await h.rect('.toast--awaiting .btn--ghost');
  if (!o.win32 || own === null || !close) {
    h.check('clicks: koffi and the card', false);
    return;
  }
  const press = loadPress(own);
  const size = JSON.stringify(h.win.getBounds());
  /** Rests on the button, then presses it (or only asks). */
  const onButton = async (ask?: boolean) => {
    h.pointCenter(close);
    await h.expectThrough('clicks: pointer on the button takes the mouse', false);
    return press(o.pointer.p, ask);
  };
  const arrives = async (name: string) => {
    const seen = await onButton(true);
    h.check(`clicks: ${name}: a press arrives`, seen === 'arrives', seen);
    h.pointOutside();
    await wait(200);
  };
  await arrives('at the start');

  h.win.hide();
  await wait(1000);
  h.win.showInactive();
  await wait(1000);
  await arrives('after the window was hidden and shown');

  const b = h.win.getBounds();
  const cover = new BrowserWindow({ x: b.x - 10, y: b.y, width: b.width + 20, height: b.height + 10, frame: false, show: false, focusable: false, skipTaskbar: true, resizable: false, hasShadow: false, alwaysOnTop: true, backgroundColor: '#101820', title: 'shift smoke helper' });
  try {
    cover.setAlwaysOnTop(true, 'screen-saver');
    cover.showInactive();
    cover.moveTop();
    await wait(2500);
  } finally {
    cover.destroy();
  }
  await wait(1500);
  await arrives('after another window lay over it');
  h.check('clicks: the window kept its size meanwhile', JSON.stringify(h.win.getBounds()) === size, size);

  const waiting = () => o.getState().transfers.filter((x) => x.state === 'awaiting_user').length;
  const before = waiting();
  const seen = await onButton();
  for (let i = 0; i < 40 && waiting() === before; i++) await wait(50);
  h.check('clicks: "Close" closes the card', before === 1 && waiting() === 0, `${seen}; hand-overs that wait: ${before} -> ${waiting()}`);
  h.pointOutside();
}, async () => undefined);

/** What the page shows of a search. */
interface Found {
  /** the open panel ('search', 'account'), and whether what is typed goes into its search field */
  panel: string | null;
  typing: boolean;
  text: string | null;
  titles: string[];
  marks: string[];
  /** the line that stands there without a match, or without words */
  line: string | null;
}

/**
 * Searching by title, in one account and in all of them (SHIFT_MOCK=awaiting, for the card at the end). The presses are
 * those of `loadPress`; what is typed are input events of the page of this window, never the keyboard of the desktop.
 *
 * The window becomes focusable here as it does for the user, but the window in front stays there: `focus` does nothing;
 * `setFocusable` is called while the window is hidden, as Electron otherwise puts the next window below it in front;
 * and a press while it is focusable goes to the page alone, as Windows would activate the window.
 */
async function searchChecks(h: ReturnType<typeof harness>, o: SmokeOptions) {
  const own = o.widget.ownHwnd();
  const { win32 } = o;
  if (!win32 || own === null) {
    h.check('search: koffi', false);
    return;
  }
  let focused = 0;
  h.win.on('focus', () => { focused++; });
  h.win.focus = () => undefined;
  const setFocusable = h.win.setFocusable.bind(h.win);
  h.win.setFocusable = (on) => {
    h.win.hide();
    setFocusable(on);
    h.win.showInactive();
  };
  (o.widget as unknown as { o: { allowFocus?: boolean } }).o.allowFocus = true;
  const press = loadPress(own);

  const until = async (is: () => boolean | Promise<boolean>) => {
    for (const t0 = Date.now(); Date.now() - t0 < 4000; await wait(50)) if (await is()) return true;
    return false;
  };
  const found = () => js<Found>(h.win, `(() => {
    const panel = document.querySelector('.panel.is-in');
    const all = (sel) => [...(panel?.querySelectorAll(sel) ?? [])].map((x) => x.textContent);
    const field = panel?.querySelector('[data-act="search-field"]') ?? null;
    return { panel: panel ? (panel.classList.contains('panel--search') ? 'search' : 'account') : null, typing: field !== null && document.activeElement === field, text: field?.value ?? null, titles: all('.task__title'), marks: all('.task__title mark'), line: all('[data-act="search-hint"], [data-act="search-none"]')[0] ?? null };
  })()`);
  /** The page shows this. */
  const shows = async (name: string, is: (f: Found) => boolean) => {
    let f = await found();
    const ok = await until(async () => is(f = await found()));
    h.check(`search: ${name}`, ok, JSON.stringify(f));
  };
  const WS_EX_NOACTIVATE = 0x08000000n;
  /** The window can take the keyboard, or cannot: as Windows sees it, and as Electron does. */
  const focusable = async (want: boolean, when: string) => {
    const ok = await until(() => ((win32.exStyle(own) & WS_EX_NOACTIVATE) === 0n) === want && h.win.isFocusable() === want);
    h.check(`search: ${when}: the window is ${want ? '' : 'not '}focusable`, ok, `ex=0x${win32.exStyle(own).toString(16)} isFocusable=${h.win.isFocusable()}`);
  };
  /** Rests on the first of these elements, then presses it. `inPage`: only the page gets the press. */
  const pressOn = async (sel: string, name: string, inPage = false) => {
    const r = await h.rect(sel);
    if (!r) return h.check(`search: ${name} is there`, false, sel);
    h.pointCenter(r);
    await h.expectThrough(`search: pointer on ${name} takes the mouse`, false);
    await wait(150);
    if (inPage) {
      const at = { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), button: 'left', clickCount: 1 } as const;
      for (const type of ['mouseDown', 'mouseUp'] as const) h.win.webContents.sendInputEvent({ type, ...at });
      return;
    }
    const seen = press(o.pointer.p);
    h.check(`search: a press on ${name} arrives`, seen === 'arrives', seen);
  };
  const key = (keyCode: string) => {
    h.win.webContents.sendInputEvent({ type: 'keyDown', keyCode });
    if (keyCode.length === 1) h.win.webContents.sendInputEvent({ type: 'char', keyCode });
    h.win.webContents.sendInputEvent({ type: 'keyUp', keyCode });
  };
  const type = (text: string) => { for (const c of text) key(c); };
  /** The titles with this text, in one account or in all of them; the order is the page's own. */
  const titles = (text: string, accountId?: string) => o.getState().accounts.filter((a) => !accountId || a.id === accountId).flatMap((a) => a.tasks.map((t) => t.title)).filter((t) => t.toLowerCase().includes(text));
  const same = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  /** Only the titles with this text are listed, and it is marked in each of them. */
  const lists = (f: Found, text: string, accountId?: string) => {
    const want = titles(text, accountId);
    return f.text === text && want.length > 0 && want.length < titles('', accountId).length && same(f.titles, want) && f.marks.length >= want.length && f.marks.every((m) => m.toLowerCase() === text);
  };
  const again = async () => {
    for (let i = 0; i < 2; i++) {
      o.widget.send({ type: 'escape' });
      await wait(500);
    }
  };

  // all accounts, from the bar
  await h.stage(async () => {
    await h.reveal();
    await focusable(false, 'the bar');
    await pressOn('.bar [data-act="search"]', 'the button in the bar');
    await shows('the panel of all accounts opens, ready to type in', (f) => f.panel === 'search' && f.typing && f.text === '' && f.line !== null);
    await focusable(true, 'the panel of all accounts');
    await wait(600);
    type('the');
    await shows('all accounts: only what matches is listed, and marked', (f) => lists(f, 'the'));
    await h.snap('search-all');
    key('Escape');
    await shows('all accounts: the first Escape empties the field, the panel stays', (f) => f.panel === 'search' && f.typing && f.text === '' && f.titles.length === 0);
    await focusable(true, 'after the first Escape');
    type('penguin');
    await shows('all accounts: one line when nothing matches', (f) => f.text === 'penguin' && f.titles.length === 0 && f.line !== null);
    await h.snap('search-all-none');
    key('Escape');
    await shows('all accounts: Escape empties the field again', (f) => f.panel === 'search' && f.text === '');
    key('Escape');
    await shows('all accounts: Escape in an empty field closes the panel', (f) => f.panel === null);
    await focusable(false, 'the panel of all accounts is closed');
  }, again);

  // one account
  await h.stage(async () => {
    await wait(700);
    await h.reveal();
    const id = await js<string | null>(h.win, `document.querySelector('.bar [data-act="chip"]')?.dataset.account ?? null`) ?? '';
    const every = titles('', id);
    await pressOn('.bar [data-act="chip"]', 'the first account');
    await shows('one account: its panel lists everything', (f) => f.panel === 'account' && !f.typing && f.text === '' && same(f.titles, every));
    await focusable(false, 'the panel of an account, its field not in use');
    await wait(600);
    await pressOn('.panel [data-act="search-field"]', 'the field');
    await shows('one account: the field is in use', (f) => f.typing);
    await focusable(true, 'the field of an account in use');
    type('מסלול');
    await shows('one account: only what matches is listed, and marked', (f) => lists(f, 'מסלול', id));
    await h.snap('search-account');
    await pressOn('.panel .eyebrow__count', 'something beside the field', true);
    await focusable(false, 'after a press beside the field');
    await shows('one account: the text and the list stay', (f) => lists(f, 'מסלול', id));
    await pressOn('.panel [data-act="search-field"]', 'the field again');
    await focusable(true, 'the field in use again');
    key('Escape');
    await shows('one account: the first Escape brings everything back, the panel stays', (f) => f.panel === 'account' && f.text === '' && same(f.titles, every));
    key('Escape');
    await shows('one account: the next Escape closes the panel', (f) => f.panel === null);
    await focusable(false, 'the panel of the account is closed');
  }, again);

  // a card after all of this
  await h.stage(async () => {
    h.pointOutside();
    await wait(o.hideDelayMs + 900);
    const waiting = () => o.getState().transfers.filter((x) => x.state === 'awaiting_user').length;
    const before = waiting();
    await pressOn('.toast--awaiting .btn--ghost', '"Close" on the card');
    await until(() => waiting() !== before);
    h.check('search: afterwards "Close" closes the card', before === 1 && waiting() === 0, `hand-overs that wait: ${before} -> ${waiting()}`);
    await focusable(false, 'at the end');
    h.pointOutside();
  }, async () => undefined);
  h.check('search: the window never got the focus', focused === 0, `${focused} time(s)`);
}

/**
 * The on-top guard end to end. A tiny non-topmost, non-focusable helper window of the
 * smoke run overlaps the (smoke) widget on the secondary monitor; the widget is pushed under it on
 * purpose, its topmost bit is cleared, and it is stranded as Windows can leave a topmost window (bit set,
 * a normal window above), also as a burst; each time the guard must bring it back within about 1.5 s, log
 * the raise and not raise again. Only this run's own windows are touched; nothing is activated.
 */
async function onTopChecks(h: ReturnType<typeof harness>, o: SmokeOptions) {
  const { widget, win32 } = o;
  const own = widget.ownHwnd();
  if (!win32 || own === null) {
    h.check('on-top: koffi available', false);
    return;
  }
  const stats = widget.onTopStats;
  const zNow = () => {
    const me = win32.zInfo(own);
    const above = win32.windowsAbove(own);
    return { flag: me.topmost, band: me.band, blockers: above.filter((w) => isBlocker(w, me.band)).length, nonTopmostAbove: above.filter((w) => !w.topmost).length, above };
  };
  const brief = (z: ReturnType<typeof zNow>) => `flag=${z.flag} band=${z.band} blockers=${z.blockers} nonTopmostAbove=${z.nonTopmostAbove} above=${z.above.length}`;

  h.pointOutside();
  await wait(o.hideDelayMs + 900);
  const z0 = zNow();
  h.notes.push(`on-top start: ${brief(z0)}`);

  // 1. healthy: ~10 s with zero raises (6 s pointer away, 4 s on the peek = the 250 ms cadence)
  {
    const r0 = stats.raises;
    const c0 = stats.checks;
    await wait(6000);
    const pk = (await h.rect('.peek')) ?? { x: widget.win.getBounds().width / 2 - 1, y: 0, width: 2, height: 4 };
    h.pointCenter(pk);
    await wait(4000);
    h.check('on-top healthy: zero raises over ~10 s', stats.raises === r0, `checks=${stats.checks - c0} raises=${stats.raises - r0} ${brief(zNow())}`);
    h.pointOutside();
    await wait(o.hideDelayMs + 900);
  }

  // the helper: tiny, non-topmost, never focusable, shown without activation, overlapping the peek
  const b = widget.win.getBounds();
  const helper = new BrowserWindow({ x: b.x - 20, y: b.y, width: b.width + 40, height: 40, frame: false, show: false, focusable: false, skipTaskbar: true, resizable: false, alwaysOnTop: false, hasShadow: false, backgroundColor: '#ff7544', title: 'shift smoke helper' });
  try {
    helper.showInactive();
    const hb = helper.getNativeWindowHandle();
    const helperHwnd = hb.length >= 8 ? hb.readBigUInt64LE(0) : BigInt(hb.readUInt32LE(0));
    await wait(300);
    const helperAbove = () => win32.windowsAbove(own).some((w) => w.hwnd === helperHwnd);
    h.notes.push(`on-top helper shown: above widget=${helperAbove()} ${brief(zNow())}`);

    /** Waits for the widget to be back on top (bit set, helper below), then 2.5 s more for a repeat raise. */
    const recover = async (label: string, within = 1500) => {
      const r0 = stats.raises;
      const t0 = Date.now();
      let back = false;
      while (Date.now() - t0 < 3000) {
        const z = zNow();
        back = z.flag && !helperAbove() && z.blockers === 0;
        if (back) break;
        await wait(20);
      }
      const ms = Date.now() - t0;
      const last = stats.last;
      h.check(`on-top ${label}: back above the helper with the bit set within ${within} ms`, back && ms <= within, `${ms} ms; raises +${stats.raises - r0}; last reason=${last?.reason} ok=${last?.ok} verdict=${last ? JSON.stringify(last.verdict, (_k, v) => (typeof v === 'bigint' ? `0x${v.toString(16)}` : v)) : null}`);
      const r1 = stats.raises;
      const c1 = stats.checks;
      await wait(2500);
      h.check(`on-top ${label}: no second raise afterwards (no loop)`, stats.raises === r1, `checks=${stats.checks - c1} raises=${stats.raises - r1} ${brief(zNow())}`);
    };

    // 2. pushed under the helper (SetWindowPos(widget, helper)); pointer away: the 1 s timer repairs it
    {
      const ok = win32.insertAfter(own, helperHwnd);
      const z = zNow();
      h.notes.push(`on-top A (under the helper): call=${ok} helperAbove=${helperAbove()} ${brief(z)}`);
      h.check('on-top A: the strand took (helper above the widget)', ok && helperAbove(), brief(z));
      await recover('A (under a normal window, timer)');
    }

    // 3. topmost bit cleared (HWND_NOTOPMOST)
    {
      const ok = win32.insertAfter(own, HWND_NOTOPMOST);
      const z = zNow();
      h.notes.push(`on-top B (bit cleared): call=${ok} ${brief(z)}`);
      h.check('on-top B: the bit is really cleared', ok && !z.flag, brief(z));
      await recover('B (bit cleared, timer)');
    }

    // 4. a stranded topmost window, as Windows can leave it: bit SET, normal windows above. Walking down from the
    // widget, the first topmost-flagged window after a visible normal one is itself a stranded topmost
    // window; inserted right behind it the widget keeps WS_EX_TOPMOST and sits below normal windows.
    const strandReal = (): { anchor: string; z: ReturnType<typeof zNow> } | null => {
      let passedNormal = false;
      const anchors: ZWindow[] = [];
      for (const w of win32.windowsBelow(own)) {
        if (w.visible && !w.minimized && !w.cloaked && !w.topmost) passedNormal = true;
        else if (w.topmost && passedNormal) anchors.push(w);
      }
      // class names are only read for visible windows in zInfo: read them here for the preference
      const named = anchors.map((w) => ({ ...w, className: w.className || win32.className(w.hwnd) }));
      const anchor = named.find((w) => w.className === 'Shell_SecondaryTrayWnd') ?? named[0];
      if (!anchor) return null;
      win32.insertAfter(own, anchor.hwnd);
      let z = zNow();
      // no real blocker above (unlikely): our helper is moved to the top of the normal windows
      if (z.flag && z.blockers === 0) {
        win32.insertAfter(helperHwnd, 0n /* HWND_TOP */);
        z = zNow();
      }
      return { anchor: anchor.className, z };
    };
    const worked = () => (stats.last?.verdict.kind === 'raise' ? stats.last.verdict.worked : null);
    const first = strandReal();
    if (!first) {
      h.skipped.push('on-top C: no stranded topmost window below the widget right now (system healthy): the checks of that state did not run');
    } else {
      h.notes.push(`on-top C (stranded): anchor=${first.anchor} ${brief(first.z)} nearest=${first.z.above.find((w) => isBlocker(w, first.z.band))?.className ?? null}`);
      h.check('on-top C: a stranded topmost window, as Windows can leave it (bit set, a normal window above)', first.z.flag && first.z.blockers > 0, brief(first.z));
      await recover('C (stranded, timer)');
      h.check('on-top C: the immediate verification reported the raise as worked', worked() === true, `worked=${worked()}`);

      // C hover: stranded, then the pointer reaches the peek
      {
        const again = strandReal();
        const r0 = stats.raises;
        const pk = (await h.rect('.peek')) ?? { x: widget.win.getBounds().width / 2 - 1, y: 0, width: 2, height: 4 };
        h.pointCenter(pk);
        const t0 = Date.now();
        const isBack = () => {
          const z = zNow();
          return z.flag && z.blockers === 0;
        };
        while (Date.now() - t0 < 1500 && !isBack()) await wait(10);
        const ms = Date.now() - t0;
        h.check('on-top C hover: stranded + pointer at the top -> back on top within 300 ms', !!again && again.z.flag && again.z.blockers > 0 && isBack() && ms <= 300, `${ms} ms; stranded ${again ? brief(again.z) : 'n/a'}; raises +${stats.raises - r0}; reason=${stats.last?.reason}; worked=${worked()}`);
        h.pointOutside();
        await wait(o.hideDelayMs + 900);
      }

      // C burst: strand, wait for the raise, strand again AT ONCE (same nearest window): raised again
      {
        const r0 = stats.raises;
        const s1 = strandReal();
        const t0 = Date.now();
        while (Date.now() - t0 < 2000 && stats.raises === r0) await wait(5);
        const t1 = Date.now();
        const s2 = strandReal(); // a few ms after the first raise, well inside 3 s
        const n1 = s1?.z.above.find((w) => isBlocker(w, s1.z.band))?.hwnd;
        const n2 = s2?.z.above.find((w) => isBlocker(w, s2.z.band))?.hwnd;
        while (Date.now() - t1 < 2000 && stats.raises === r0 + 1) await wait(5);
        const t2 = Date.now();
        const z = zNow();
        h.check('on-top C burst: stranded again right after a raise -> raised again', stats.raises === r0 + 2 && worked() === true && z.flag && z.blockers === 0, `first raise after ${t1 - t0} ms, re-strand ${s2 ? brief(s2.z) : 'n/a'} (same nearest=${n1 !== undefined && n1 === n2}), second raise ${t2 - t1} ms after the re-strand; raises +${stats.raises - r0}; worked=${worked()}`);
        const r1 = stats.raises;
        await wait(2500);
        h.check('on-top C burst: no further raise afterwards', stats.raises === r1, `raises +${stats.raises - r1}`);
      }
    }

    // 5. hover: stranded, then the pointer reaches the peek -> raised in well under the 1 s timer
    {
      const r0 = stats.raises;
      win32.insertAfter(own, helperHwnd);
      const pk = (await h.rect('.peek')) ?? { x: widget.win.getBounds().width / 2 - 1, y: 0, width: 2, height: 4 };
      h.pointCenter(pk);
      const t0 = Date.now();
      while (Date.now() - t0 < 1500 && (helperAbove() || !zNow().flag)) await wait(10);
      const ms = Date.now() - t0;
      h.check('on-top D: pointer at the top -> above the helper within 300 ms', !helperAbove() && zNow().flag && ms <= 300, `${ms} ms; raises +${stats.raises - r0}; reason=${stats.last?.reason}`);
      const r1 = stats.raises;
      await wait(2500); // pointer stays inside: 250 ms cadence
      h.check('on-top D: pointer resting inside, no further raise over 2.5 s', stats.raises === r1, `raises +${stats.raises - r1}`);
      h.pointOutside();
      await wait(o.hideDelayMs + 900);
    }

    // 6. does any of AI-Shift's own window calls strand the widget? Each call runs, then the helper
    // is moved to the top of its run (HWND_TOP, no activation) like a newly activated window; a widget
    // that is still inside the leading topmost run stays above it. Synchronous: the guard cannot run in between.
    {
      const healthy = !helperAbove() && zNow().flag;
      const probe = (label: string, op: () => void) => {
        op();
        win32.insertAfter(helperHwnd, 0n /* HWND_TOP */);
        const z = zNow();
        const stranded = helperAbove() || !z.flag;
        h.notes.push(`own-call probe ${label}: stranded=${stranded} ${brief(z)}`);
        // repair at once so the next probe starts healthy (and the guard has nothing to do)
        if (stranded) win32.insertAfter(own, HWND_TOPMOST);
        return stranded;
      };
      const cur = widget.win.getBounds();
      const results = [
        probe('control (no call)', () => {}),
        probe('hide + showInactive', () => {
          widget.win.hide();
          widget.win.showInactive();
        }),
        probe('setFocusable(true) + (false)', () => {
          widget.win.setFocusable(true);
          widget.win.setFocusable(false);
        }),
        probe('setIgnoreMouseEvents false / true', () => {
          widget.win.setIgnoreMouseEvents(false);
          widget.win.setIgnoreMouseEvents(true, { forward: true });
        }),
        probe('setBounds moved + back', () => {
          widget.win.setBounds({ ...cur, x: cur.x + 4 }, false);
          widget.win.setBounds(cur, false);
        }),
        probe("setAlwaysOnTop(true, 'screen-saver')", () => widget.win.setAlwaysOnTop(true, 'screen-saver')),
      ];
      h.check('own-call probe: started healthy and the control did not strand', healthy && !results[0], `healthy=${healthy}`);
      h.notes.push(`own-call probe: ${results.slice(1).some(Boolean) ? 'one of AI-Shift\'s own calls stranded the widget (see the lines above)' : 'none of AI-Shift\'s own calls stranded the widget'}`);
    }
  } finally {
    helper.destroy();
  }
  await wait(1500);
}

/**
 * SHIFT_SMOKE=real (SHIFT_DRY_RUN=1, temp SHIFT_DATA_DIR): the real engine. Waits for the first
 * usage numbers, runs the click-through steps, shoots the bar and two account panels, checks
 * the running-task warning (nothing dispatched) and moves an idle task, so the dry-run
 * launcher logs what it would start. Never clicks refresh (that would run /usage again).
 */
export async function runRealSmoke(o: SmokeOptions): Promise<SmokeReport> {
  const h = harness(o);
  const fgBefore = o.win32?.foregroundHwnd() ?? null;
  await h.ready();
  const t0 = Date.now();
  while (Date.now() - t0 < 80_000) {
    const s = o.getState();
    if (s.accounts.length > 0 && s.accounts.every((a) => a.usage.note !== 'usage.loading')) break;
    await wait(1000);
  }
  h.notes.push(`waited ${Math.round((Date.now() - t0) / 1000)} s for usage`);
  const s = o.getState();
  h.notes.push(`accounts: ${s.accounts.map((a) => `${a.id} health=${a.health} source=${a.usage.source} note=${a.usage.note} receive=${a.receiveMethod} tasks=${a.tasks.length} (${a.tasks.filter((t) => t.status === 'running').length} running)`).join(' | ')}`);
  // conversation ids listed under more than one account (after a desktop hand-over): what each copy shows
  const holders = new Map<string, string[]>();
  for (const a of s.accounts) for (const t of a.tasks) holders.set(t.id, [...(holders.get(t.id) ?? []), `${a.id}=${t.status}${t.transfer ? `/${t.transfer.state}` : ''}`]);
  const shared = [...holders].filter(([, v]) => v.length > 1);
  h.notes.push(`shared ids (${shared.length}): ${shared.map(([id, v]) => `${id.slice(0, 8)} ${v.join(' ')}`).join(' | ') || 'none'}`);

  h.pointOutside();
  await h.reveal();
  await h.snap('1-bar');
  await h.leaveAndReturn(6, 'real bar');

  await h.click('.bar [data-act="chip"]', 'first chip', 0);
  await wait(1000);
  await h.snap('2-panel-main');
  await panelChecks(h, o, 'real account panel');
  const chip = await h.rect('.bar [data-act="chip"]');
  if (chip) h.pointCenter(chip);
  await wait(300);
  await h.click('.bar [data-act="chip"]', 'first chip again', 0);
  await wait(1000);
  await h.click('.panel [data-act="open-app"]', 'open app');
  await wait(600);

  // a running task: the warning, nothing dispatched
  if (await js<boolean>(h.win, `!!document.querySelector('.task--running [data-act="task-move"]:not(:disabled)')`)) {
    const before = JSON.stringify(o.getState().transfers.map((t) => `${t.id}:${t.state}`));
    await h.click('.task--running [data-act="task-move"]:not(:disabled)', 'move on a running task');
    await wait(300);
    await h.click('.movemenu [data-act="move-target"]:not(:disabled)', 'first available target');
    await wait(1500);
    const warn = await js<boolean>(h.win, `!!document.querySelector('[data-act="running-warning"]')`);
    const after = JSON.stringify(o.getState().transfers.map((t) => `${t.id}:${t.state}`));
    h.check('real: running task shows the warning and dispatches nothing', warn && before === after, `warning=${warn} transfers unchanged=${before === after}`);
    await h.snap('3-running-warning');
    await h.click('[data-act="running-cancel"]', 'cancel');
    await wait(300);
  } else h.skipped.push('real: no running task in the first account at run time (warning not exercised)');

  // an idle task: moves at once (dry run: the launcher only logs)
  const idleSel = '.task--idle [data-act="task-move"]:not(:disabled)';
  if (await js<boolean>(h.win, `!!document.querySelector(${JSON.stringify(idleSel)})`)) {
    const n = o.getState().transfers.length;
    await h.click(idleSel, 'move on an idle task');
    await wait(400);
    const where = await js<string>(h.win, `document.querySelector('.movemenu [data-act="move-target"]:not(:disabled) .movemenu__where')?.textContent ?? ''`);
    h.notes.push(`idle task: first target opens: ${where}`);
    await h.snap('4-move-menu');
    await h.click('.movemenu [data-act="move-target"]:not(:disabled)', 'first available target');
    await wait(2500);
    const tr = o.getState().transfers[0];
    h.check('real: idle task move is dispatched without a warning', o.getState().transfers.length > n && !(await js<boolean>(h.win, `!!document.querySelector('[data-act="running-warning"]')`)), tr ? `${tr.method} ${tr.state} ${tr.detail}` : 'no transfer');
    await h.snap('5-after-move');
  } else h.skipped.push('real: no idle task in the first account at run time');

  o.widget.send({ type: 'escape' });
  await wait(700);
  if (chip) h.pointCenter(chip);
  await wait(300);
  await h.click('.bar [data-act="chip"]', 'second chip', 1);
  await wait(1000);
  await h.snap('6-panel-second');
  if (!(await h.click('.panel [data-act="connect"]', 'connect (panel)'))) await h.click('.bar [data-act="connect"]', 'connect (chip)');
  await wait(1500);
  o.widget.send({ type: 'escape' });
  await wait(500);
  await h.snap('7-bar-after');
  h.pointOutside();
  await wait(o.hideDelayMs + 900);
  await h.expectThrough('real: pointer away -> click-through', true);
  return h.finish(fgBefore);
}
