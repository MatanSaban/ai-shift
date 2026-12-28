// Why AI-Shift quits, for the `quitting` log line. Pure (no Electron import) so it is unit-tested.

export type QuitReason = 'tray' | 'second-instance' | 'window-closed' | 'smoke';

/** Every `app.quit()` goes through `now(reason)`. The first reason stays: what follows (a closing window) is its result. */
export class Quitter {
  private first: QuitReason | null = null;
  private quit: () => void;

  constructor(quit: () => void) {
    this.quit = quit;
  }

  now(reason: QuitReason): void {
    this.first ??= reason;
    this.quit();
  }

  /** 'unknown' = something quit the app without going through `now`. */
  get reason(): QuitReason | 'unknown' {
    return this.first ?? 'unknown';
  }
}
