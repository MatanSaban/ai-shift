// Tray icon: show, settings, pause / resume automatic moves (when the user chose them) and the automatic continue
// (while it is switched on), quit.
import { Menu, Tray, nativeImage, type NativeImage } from 'electron';
import type { AppState } from '../shared/contract.ts';
import { BRAND } from '../shared/brand.ts';
import { movesByItself } from '../renderer/format.ts';
import { makeT } from '../renderer/i18n.ts';

/** A 32x32 BGRA icon drawn in code: an acid-green rounded square with a dark bar. */
export function trayImage(paused: boolean): NativeImage {
  const size = 32;
  const buf = Buffer.alloc(size * size * 4);
  const green = paused ? [0xa5, 0xa4, 0xa1] : [0x00, 0xff, 0xae]; // BGR
  const ink = [0x0b, 0x19, 0x15];
  const r = 7;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      // rounded-square coverage with a 1 px soft edge
      const dx = Math.max(r - x - 0.5, x + 0.5 - (size - r), 0);
      const dy = Math.max(r - y - 0.5, y + 0.5 - (size - r), 0);
      const d = Math.sqrt(dx * dx + dy * dy) - r;
      const a = Math.max(0, Math.min(1, 0.5 - d));
      if (a <= 0) continue;
      const bar = y >= 14 && y < 18 && x >= 7 && x < 25;
      const c = bar ? ink : green;
      buf[i] = c[0];
      buf[i + 1] = c[1];
      buf[i + 2] = c[2];
      buf[i + 3] = Math.round(a * 255);
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size, scaleFactor: 2 });
}

export interface TrayHandlers {
  show(): void;
  settings(): void;
  setAuto(enabled: boolean): void;
  pauseContinue(paused: boolean): void;
  quit(): void;
}

export class ShiftTray {
  private tray: Tray;
  private key = '';
  private h: TrayHandlers;
  /** running with full administrator rights (elevation.ts): the tooltip says so */
  private admin: boolean;

  constructor(h: TrayHandlers, admin = false) {
    this.h = h;
    this.admin = admin;
    this.tray = new Tray(trayImage(false));
    this.tray.setToolTip(BRAND.productName);
    this.tray.on('click', () => h.show());
  }

  update(state: AppState): void {
    // pausing means something only to a user who chose moves without a question
    const pausable = movesByItself(state);
    const auto = state.settings.transfer.enabled;
    const lang = state.settings.language;
    const paused = state.autoContinue?.on ? state.autoContinue.paused !== null : null; // null = it is not switched on
    const key = `${pausable}:${auto}:${lang}:${paused}`;
    if (key === this.key) return;
    this.key = key;
    const t = makeT(lang);
    if (this.admin) this.tray.setToolTip(`${BRAND.productName} - ${t('tray.admin')}`);
    this.tray.setImage(trayImage(pausable && !auto));
    this.tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: t('tray.show'), click: () => this.h.show() },
        { label: t('bar.settings'), click: () => this.h.settings() },
        ...(pausable || paused !== null ? [{ type: 'separator' as const }] : []),
        ...(pausable ? [{ label: auto ? t('tray.pause') : t('tray.resume'), click: () => this.h.setAuto(!auto) }] : []),
        ...(paused === null ? [] : [{ label: t(paused ? 'tray.continue_resume' : 'tray.continue_pause'), click: () => this.h.pauseContinue(!paused) }]),
        { type: 'separator' },
        { label: t('tray.quit'), click: () => this.h.quit() },
      ]),
    );
  }

  destroy(): void {
    this.tray.destroy();
  }
}
