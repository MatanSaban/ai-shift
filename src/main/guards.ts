// What a page could ask Electron for and AI-Shift never needs: every answer is no. Called once, before
// Electron is ready, so it also covers the default session and every window made later.
import { app, Menu } from 'electron';
import { DEV } from '../shared/build.ts';

/**
 * Command-line switches that open a debugging door into the running app. Chromium knows hundreds of others, and
 * they still work: whoever can start AI-Shift with a switch runs programs as this user already.
 */
const DEBUG_SWITCHES = ['remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address'];

export function closeDoors(): void {
  if (!DEV) for (const s of DEBUG_SWITCHES) app.commandLine.removeSwitch(s);
  Menu.setApplicationMenu(null); // no default menu: its shortcuts reload the page and open the developer tools

  app.on('session-created', (s) => {
    s.setPermissionRequestHandler((_wc, _permission, answer) => answer(false));
    s.setPermissionCheckHandler(() => false);
    s.setDevicePermissionHandler(() => false);
    s.on('will-download', (e) => e.preventDefault());
  });
  app.on('web-contents-created', (_e, wc) => {
    // the window shows one local page, loaded by the main process: it never goes anywhere by itself
    wc.on('will-navigate', (e) => e.preventDefault());
    wc.on('will-redirect', (e) => e.preventDefault());
    wc.on('will-frame-navigate', (e) => e.preventDefault());
    wc.on('will-attach-webview', (e) => e.preventDefault());
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  });
}
