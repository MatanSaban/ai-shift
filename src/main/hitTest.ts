// Click-through decision. Pure, unit-tested.
//
// The renderer reports the rectangles of its opaque parts ([data-solid]) in
// window-relative DIP with every layout sync. The main process polls the cursor
// and is the ONLY owner of the click-through state: the window takes the mouse
// exactly while the pointer is over one of those rectangles. Nothing depends on
// mouse moves forwarded to a window that ignores the mouse, and no copy of the
// state lives in the renderer that could go stale.
import { contains, type Rect } from './paths.ts';

export interface HitInput {
  /** the window is shown (false while hidden for a fullscreen app) */
  visible: boolean;
  /** window bounds, screen DIP */
  bounds: Rect;
  /** opaque parts, window-relative DIP */
  solids: Rect[];
  /** cursor, screen DIP */
  pointer: { x: number; y: number };
}

export interface Hit {
  /** pointer inside the window bounds (drives reveal / hide) */
  inside: boolean;
  /** pointer over an opaque part: the window must take the mouse */
  solid: boolean;
}

export function hitTest(i: HitInput): Hit {
  if (!i.visible) return { inside: false, solid: false };
  const inside = contains(i.bounds, i.pointer);
  if (!inside) return { inside, solid: false };
  const p = { x: i.pointer.x - i.bounds.x, y: i.pointer.y - i.bounds.y };
  return { inside, solid: i.solids.some((r) => r.width > 0 && r.height > 0 && contains(r, p)) };
}

/** Rectangles from the renderer, cleaned: finite numbers only, at most 32, negative sizes dropped. */
export function sanitizeRects(raw: unknown): Rect[] {
  if (!Array.isArray(raw)) return [];
  const out: Rect[] = [];
  for (const r of raw.slice(0, 32)) {
    if (!r || typeof r !== 'object') continue;
    const { x, y, width, height } = r as Record<string, unknown>;
    if ([x, y, width, height].every((v) => typeof v === 'number' && Number.isFinite(v)) && (width as number) > 0 && (height as number) > 0) {
      out.push({ x: x as number, y: y as number, width: width as number, height: height as number });
    }
  }
  return out;
}

/**
 * Holds the applied click-through state and tells the caller when to change it.
 * `ignore` = the window lets the mouse through. Starts unknown (null), so the first
 * update is always applied, whatever the window's initial state was.
 */
export class ClickThrough {
  ignore: boolean | null = null;
  inside = false;

  /** Returns the new hit plus whether `setIgnoreMouseEvents` must be called. */
  update(i: HitInput): Hit & { changed: boolean; insideChanged: boolean } {
    const h = hitTest(i);
    const ignore = !h.solid;
    const changed = ignore !== this.ignore;
    const insideChanged = h.inside !== this.inside;
    this.ignore = ignore;
    this.inside = h.inside;
    return { ...h, changed, insideChanged };
  }
}
