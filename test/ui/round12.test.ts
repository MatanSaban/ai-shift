// The on-top guard's decision (src/main/onTop.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BACKOFF_FIRST_MS, BACKOFF_MAX_MS, isBlocker, LogLimiter, OnTopGuard, type OnTopGate, type ZState } from '../../src/main/onTop.ts';
import type { ZWindow } from '../../src/main/win32.ts';

const win = (hwnd: number, over: Partial<ZWindow> = {}): ZWindow => ({
  hwnd: BigInt(hwnd),
  visible: true,
  minimized: false,
  cloaked: false,
  topmost: false,
  className: `C${hwnd}`,
  band: 1,
  ...over,
});
const taskbar = win(1, { topmost: true, className: 'Shell_TrayWnd' });
const chrome = win(2, { className: 'Chrome_WidgetWin_1' });
const open: OnTopGate = { ready: true, shown: true, fullscreen: () => false };
const z = (above: ZWindow[], ownTopmost = true, ownBand: number | null = 1): ZState => ({ ownTopmost, ownBand, above });

/** A fake desktop: the widget's z-state, and what a raise does to it (works = healthy afterwards). */
function world(start: ZState, works = true) {
  const w = { state: start, works, reads: 0, raises: 0 };
  return {
    w,
    read: () => {
      w.reads++;
      return w.state;
    },
    raise: () => {
      w.raises++;
      if (w.works) w.state = z([taskbar]);
    },
  };
}

test('healthy: only topmost windows above = no raise', () => {
  const g = new OnTopGuard();
  const d = world(z([taskbar, win(3, { topmost: true })]));
  for (let t = 0; t < 10_000; t += 1000) assert.deepEqual(g.check(t, open, d.read, d.raise), { kind: 'ok', rearmed: false });
  assert.equal(d.w.raises, 0);
});

test('a visible non-topmost window above = raise, verified at once as worked', () => {
  const d = world(z([taskbar, chrome, win(4)]));
  const v = new OnTopGuard().check(0, open, d.read, d.raise);
  assert.equal(v.kind, 'raise');
  if (v.kind !== 'raise') return;
  assert.equal(v.blockers, 2);
  assert.equal(v.nearest?.className, 'Chrome_WidgetWin_1');
  assert.equal(v.flag, true);
  assert.equal(v.worked, true);
  assert.equal(v.backoffMs, null);
  assert.equal(d.w.raises, 1);
  assert.equal(d.w.reads, 2); // the check read + the immediate verification
});

test('invisible / minimized / cloaked / other-band non-topmost windows are not blockers', () => {
  const quiet = [win(5, { visible: false }), win(6, { minimized: true }), win(7, { cloaked: true }), win(8, { band: 2 })];
  for (const w of quiet) assert.equal(isBlocker(w, 1), false, w.className);
  const d = world(z([taskbar, ...quiet]));
  assert.equal(new OnTopGuard().check(0, open, d.read, d.raise).kind, 'ok');
  assert.equal(d.w.raises, 0);
  // unknown bands (own or theirs) count as the same band
  assert.equal(isBlocker(win(9, { band: null }), 1), true);
  assert.equal(isBlocker(win(10, { band: 2 }), null), true);
});

test('own topmost bit missing = raise, even with nothing above', () => {
  const d = world(z([], false));
  const v = new OnTopGuard().check(0, open, d.read, d.raise);
  assert.equal(v.kind, 'raise');
  if (v.kind === 'raise') {
    assert.equal(v.flag, false);
    assert.equal(v.nearest, null);
    assert.equal(v.worked, true);
  }
});

test('a raise that worked, then an immediate second strand by the SAME window = raised again', () => {
  const g = new OnTopGuard();
  const d = world(z([chrome]));
  let v = g.check(0, open, d.read, d.raise);
  assert.ok(v.kind === 'raise' && v.worked);
  d.w.state = z([chrome]); // stranded again 100 ms later (a burst)
  v = g.check(100, open, d.read, d.raise);
  assert.ok(v.kind === 'raise' && v.worked && !v.futileStart && v.backoffMs === null, JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? String(x) : x)));
  d.w.state = z([chrome]);
  v = g.check(350, open, d.read, d.raise);
  assert.ok(v.kind === 'raise' && v.worked);
  assert.equal(d.w.raises, 3);
});

test('futile raise: back off 5 s, retry, doubling to the 60 s cap; never off for good', () => {
  const g = new OnTopGuard();
  const d = world(z([chrome]), false); // the raise never helps
  const raisesAt: number[] = [];
  const waits: number[] = [];
  let futileStarts = 0;
  for (let t = 0; t <= 300_000; t += 250) {
    const before = d.w.raises;
    const v = g.check(t, open, d.read, d.raise);
    if (d.w.raises > before) raisesAt.push(t);
    if (v.kind === 'raise') {
      assert.equal(v.worked, false);
      if (v.futileStart) futileStarts++;
      waits.push(v.backoffMs!);
    } else assert.equal(v.kind, 'blocked');
  }
  assert.equal(futileStarts, 1); // one warn line per episode
  assert.deepEqual(waits.slice(0, 7), [5000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
  assert.deepEqual(raisesAt.slice(0, 6), [0, 5000, 15_000, 35_000, 75_000, 135_000]);
  assert.equal(BACKOFF_FIRST_MS, 5000);
  assert.equal(BACKOFF_MAX_MS, 60_000);
  // 5 min of 4 checks/s: only the back-off's calls
  assert.equal(d.w.raises, raisesAt.length);
  assert.ok(d.w.raises <= 8, String(d.w.raises));
});

test('re-arm: the condition gone resets the back-off; the next strand is raised at once', () => {
  const g = new OnTopGuard();
  const d = world(z([chrome]), false);
  g.check(0, open, d.read, d.raise); // futile, 5 s
  g.check(5000, open, d.read, d.raise); // futile, 10 s
  d.w.state = z([taskbar]); // the window went away
  assert.deepEqual(g.check(6000, open, d.read, d.raise), { kind: 'ok', rearmed: true });
  d.w.state = z([chrome]); // stranded again, raise still futile: a NEW episode with 5 s
  const v = g.check(6250, open, d.read, d.raise);
  assert.ok(v.kind === 'raise' && v.futileStart && v.backoffMs === 5000);
});

test('a retry after a futile episode that works counts as re-armed and resets the back-off', () => {
  const g = new OnTopGuard();
  const d = world(z([chrome]), false);
  g.check(0, open, d.read, d.raise);
  assert.equal(g.check(1000, open, d.read, d.raise).kind, 'blocked');
  d.w.works = true;
  const v = g.check(5000, open, d.read, d.raise);
  assert.ok(v.kind === 'raise' && v.worked && v.rearmed);
  d.w.state = z([chrome]);
  d.w.works = false;
  const v2 = g.check(5250, open, d.read, d.raise); // fresh episode, not a 10 s step
  assert.ok(v2.kind === 'raise' && v2.futileStart && v2.backoffMs === 5000);
});

test('missing own bit follows the same rules (futile = back-off, gone = re-armed)', () => {
  const g = new OnTopGuard();
  const d = world(z([], false), false);
  const v = g.check(0, open, d.read, d.raise);
  assert.ok(v.kind === 'raise' && !v.worked && v.futileStart && v.backoffMs === 5000);
  assert.equal(g.check(250, open, d.read, d.raise).kind, 'blocked');
  assert.equal(d.w.raises, 1);
  d.w.state = z([], true);
  assert.deepEqual(g.check(500, open, d.read, d.raise), { kind: 'ok', rearmed: true });
});

test('not ready / hidden / fullscreen in front: no read and no call', () => {
  const g = new OnTopGuard();
  const d = world(z([chrome], false));
  let fsAsked = 0;
  assert.deepEqual(g.check(0, { ready: false, shown: true, fullscreen: () => (fsAsked++, false) }, d.read, d.raise), { kind: 'skip', why: 'not_ready' });
  assert.deepEqual(g.check(0, { ready: true, shown: false, fullscreen: () => (fsAsked++, false) }, d.read, d.raise), { kind: 'skip', why: 'hidden' });
  assert.equal(fsAsked, 0); // the fullscreen question is not even asked then
  assert.deepEqual(g.check(0, { ready: true, shown: true, fullscreen: () => true }, d.read, d.raise), { kind: 'skip', why: 'fullscreen' });
  assert.equal(d.w.reads, 0);
  assert.equal(d.w.raises, 0);
  // a failed read is a skip without a call
  let called = 0;
  assert.deepEqual(g.check(0, { ready: true, shown: true, fullscreen: () => undefined }, () => null, () => called++), { kind: 'skip', why: 'unavailable' });
  assert.equal(called, 0);
});

test('a failed verification read counts as futile (backs off, never loops)', () => {
  const g = new OnTopGuard();
  let n = 0;
  const v = g.check(0, open, () => (n++ === 0 ? z([chrome]) : null), () => {});
  assert.ok(v.kind === 'raise' && !v.worked && v.backoffMs === 5000);
});

test('log limiter: one line per 5 s, the next line carries the suppressed count', () => {
  const l = new LogLimiter(5000);
  assert.equal(l.take(0), 0);
  assert.equal(l.take(1000), null);
  assert.equal(l.take(2000), null);
  assert.equal(l.take(4999), null);
  assert.equal(l.take(5000), 3);
  assert.equal(l.take(20_000), 0);
});
