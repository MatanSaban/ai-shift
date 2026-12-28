// Rectangles of the opaque parts of the widget ([data-solid]), window-relative DIP,
// rounded outwards to whole DIP. The main process decides click-through from them.
//
// - Positions are where the parts END UP: the translation of a layer that is still
//   sliding in (its own transform and its ancestors') is taken out, so a click right
//   after a reveal already lands.
// - A layer that is animating out (`.is-out`) no longer counts, so the desktop under a
//   closing panel is clickable at once.
import type { SolidRect } from '../shared/ui-bridge.ts';

function translation(el: Element, stop: Element | null): { x: number; y: number } {
  let x = 0;
  let y = 0;
  for (let n: Element | null = el; n && n !== stop; n = n.parentElement) {
    const tf = getComputedStyle(n).transform;
    if (tf && tf !== 'none') {
      const m = new DOMMatrixReadOnly(tf);
      x += m.m41;
      y += m.m42;
    }
  }
  return { x, y };
}

export function solidRects(root: Element): SolidRect[] {
  const out: SolidRect[] = [];
  for (const el of root.querySelectorAll<HTMLElement>('[data-solid]')) {
    if (el.closest('.is-out')) continue;
    let r: { left: number; top: number; right: number; bottom: number } = el.getBoundingClientRect();
    // inside a scrolling container ([data-clip], the toast stack) only the visible part counts
    const clip = el.parentElement?.closest('[data-clip]');
    if (clip) {
      const c = clip.getBoundingClientRect();
      r = { left: Math.max(r.left, c.left), top: Math.max(r.top, c.top), right: Math.min(r.right, c.right), bottom: Math.min(r.bottom, c.bottom) };
    }
    if (r.right - r.left <= 0 || r.bottom - r.top <= 0) continue;
    const t = translation(el, root.parentElement);
    const x = Math.floor(r.left - t.x);
    const y = Math.floor(r.top - t.y);
    out.push({ x, y, width: Math.ceil(r.right - t.x) - x, height: Math.ceil(r.bottom - t.y) - y });
  }
  return out;
}
