// Window placement helpers. Pure (no Electron import) so they are unit-tested.

export interface Rect { x: number; y: number; width: number; height: number }

export interface DisplayLike { id: number; workArea: Rect; bounds: Rect }

/** Display for `settings.display.monitor`: 'primary', or a display id; unknown ids fall back to primary. */
export function pickDisplay<D extends DisplayLike>(displays: D[], primary: D, monitor: 'primary' | number): D {
  if (monitor === 'primary') return primary;
  return displays.find((d) => d.id === monitor) ?? primary;
}

/** SHIFT_SMOKE_MONITOR=secondary: the first non-primary display, so a smoke window never sits on the live widget; primary if there is none. */
export function pickSmokeDisplay<D extends DisplayLike>(displays: D[], primary: D): D {
  return displays.find((d) => d.id !== primary.id) ?? primary;
}

/** Smallest DIP step that lands on whole device pixels at `scale` (1.25 -> 4, 1.5 -> 2, 1 -> 1). */
export function pixelStep(scale: number): number {
  for (let k = 1; k <= 8; k++) if (Math.abs(k * scale - Math.round(k * scale)) < 1e-6) return k;
  return 1;
}

/**
 * Widget bounds: horizontally centred on the work area, flush with its top edge,
 * clamped to it. x / width / height are snapped to `step` DIP so the window edges
 * fall on whole device pixels (otherwise Windows rounds and the window grows by 1).
 */
export function widgetBounds(area: Rect, size: { width: number; height: number }, step = 1): Rect {
  const up = (v: number) => Math.ceil(v / step) * step;
  const width = Math.max(step, Math.min(up(size.width), area.width));
  const height = Math.max(step, Math.min(up(size.height), area.height));
  const x = area.x + Math.round((area.width - width) / 2 / step) * step;
  return { x, y: area.y, width, height };
}

export function contains(r: Rect, p: { x: number; y: number }): boolean {
  return p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
}
