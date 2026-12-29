// AI-Shift - Electron main process.
import './continueHook.ts'; // first: called by a hook of Claude Code, the program ends in here, before Electron does anything
import { app, BrowserWindow, clipboard, dialog, ipcMain, net, powerMonitor, screen, session, shell } from 'electron';
import { existsSync, mkdirSync, realpathSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { AppState, UiAction } from '../shared/contract.ts';
import { NO_UPDATES, type DisplayInfo, type HostInfo, type LayoutRequest } from '../shared/ui-bridge.ts';
import { BRAND, CHANNEL, VERSION } from '../shared/brand.ts';
import { ENGINE_FAILED_NOTICE, hostEngine, type HostedEngine } from './engineHost.ts';
import { createLauncher } from './launcher.ts';
import { createLog, type Log } from './log.ts';
import { leave } from '../engine/claude/autoContinue/index.ts';
import { claimDataDir, firstTime } from '../engine/dataFolder.ts';
import { loadSettings } from '../engine/settings.ts';
import { system32 } from '../engine/systemTools.ts';
import { readJson, resolveDataDir } from '../engine/util.ts';
import { makeT, rtlText, type Key } from '../renderer/i18n.ts';
import { commandOf, runCommand } from './commands.ts';
import { displayLanguage } from './displayLanguage.ts';
import { readElevation } from './elevation.ts';
import { closeDoors } from './guards.ts';
import { localAppDataDir, programFilesDir, windowsFolder } from './knownFolder.ts';
import { applyLoginItem } from './loginItem.ts';
import { claimPageAddress, PAGE_URL, servePage } from './page.ts';
import { openPlace } from './places.ts';
import { isPrivateCopy } from './privateCopy.ts';
import { loadHoldFile, loadOpenSigned } from './signature.ts';
import { openTerminals, rememberTerminals } from './terminals.ts';
import { ShiftTray } from './tray.ts';
import { netTransport } from './update/fetch.ts';
import { startInstaller, whyByHand } from './update/install.ts';
import { updateSource } from './update/keys.ts';
import { createUpdater } from './update/updater.ts';
import { fullscreenOnAnyDisplay, loadWin32 } from './win32.ts';
import { WidgetWindow } from './widgetWindow.ts';
import { FakePointer, runRealSmoke, runSmoke } from './smoke.ts';
import { copyRefusal, handleUiDispatch, uiActionLog } from './actions.ts';
import { sanitizeRects } from './hitTest.ts';
import { Quitter } from './quit.ts';
import { DEV } from '../shared/build.ts';

/** The engine gives every provider 5 s to stop; one that hangs longer must not keep the app alive. */
const SHUTDOWN_MAX_MS = 10_000;

/** The smoke runs; null in the release build. The only use of the import (see src/shared/build.ts). */
const smokeTools = typeof __SHIFT_DEV__ === 'undefined' || __SHIFT_DEV__ ? { FakePointer, runRealSmoke, runSmoke } : null;

const env = process.env as Record<string, string | undefined>;
// The Windows folder, which every system tool and DLL is taken from (systemTools.ts), and the program folders,
// which AI-Shift starts programs from (trust.ts): from Windows itself, whatever the environment says.
const windows = windowsFolder();
if (windows) env.SystemRoot = env.windir = windows;
const programs = programFilesDir();
if (programs) env.ProgramW6432 = env.ProgramFiles = programs;
const programs32 = programFilesDir('ProgramFilesDir (x86)');
if (programs32) env['ProgramFiles(x86)'] = programs32;

const dataDir = resolveDataDir(env, localAppDataDir());
// Electron's own data under <dataDir>\electron, never %APPDATA%. The single-instance lock is in there too,
// so every channel has its own, and `--user-data-dir` on the command line changes nothing.
app.setPath('userData', join(dataDir, 'electron'));
app.setPath('sessionData', join(dataDir, 'electron'));
app.setAppUserModelId(BRAND.appId);
closeDoors();
claimPageAddress();

// AI-Shift is started from anywhere, often from a project folder, and Windows looks for programs in the
// current folder first. Neither AI-Shift nor what it starts should do that there.
const startDir = process.cwd();
try {
  process.chdir(system32(env));
} catch {
  /* stay */
}

const DIST = join(__dirname, '..');

/** The app's language until the settings hold one. */
const windowsLanguage = displayLanguage();
/** For the messages before the engine runs: the language of the settings file. */
const savedText = () => {
  const lang = loadSettings(readJson(join(dataDir, 'settings.json'), null), windowsLanguage).language;
  return { lang, t: makeT(lang) };
};

const command = commandOf(process.argv);
const elevation = readElevation();
if (command) {
  const notes: unknown[] = [];
  const result = runCommand(command, {
    dataDir,
    requestLock: () => app.requestSingleInstanceLock(),
    releaseLock: () => app.releaseSingleInstanceLock(),
    openTerminals: () => openTerminals(dataDir).map((t) => t.seat),
    leaveClaude: () => leave(env, dataDir, (_level, msg, data) => void notes.push({ msg, data })),
    removeLoginItem: () => void applyLoginItem(app, false),
    sleep: (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    now: () => Date.now(),
  });
  try {
    writeSync(1, `${JSON.stringify({ command, ...result, ...(notes.length ? { notes } : {}) })}\n`);
  } catch {
    /* started without an output */
  }
  app.exit(result.code);
} else if (elevation === 'raised') {
  refuse('start.raised');
} else if (claimDataDir(dataDir) === 'foreign') {
  refuse('start.foreign_folder', { dir: dataDir });
} else if (!app.requestSingleInstanceLock()) {
  createLog(dataDir, 'main')('info', `another ${BRAND.productName} is running, exiting`);
  app.exit(0);
} else {
  void main(createLog(dataDir, 'main'), createLog(dataDir, 'engine'));
}

function refuse(key: Key, params?: Record<string, string>): void {
  const { lang, t } = savedText();
  dialog.showErrorBox(BRAND.productName, rtlText(lang, t(key, params)));
  app.exit(1);
}

/** Explorer does not see the private copy of another app (privateCopy.ts) under the usual path. */
function realPathOf(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
}

async function main(log: Log, engineLog: Log): Promise<void> {
  // A second start shows the widget; the switches of commands.ts make this instance quit.
  // Registered before anything is awaited: a request that comes while AI-Shift is still starting counts too.
  const quit = new Quitter(() => app.quit()); // the log says why
  let showWidget = (): void => undefined;
  let atOnce = false; // the data folder is about to be removed: no check may still work in it
  app.on('second-instance', (_e, argv) => {
    const asked = commandOf(argv);
    if (asked) {
      log('info', 'quit requested by a second instance');
      atOnce ||= asked === 'remove-data';
      quit.now('second-instance');
    } else showWidget();
  });
  let stopping = false;
  let shutDown: () => Promise<void> = async () => undefined;
  app.on('before-quit', (ev) => {
    ev.preventDefault(); // every time: a second request must not end the app while the engine still writes
    if (stopping) return;
    stopping = true;
    log('info', 'quitting', { reason: quit.reason });
    setTimeout(() => {
      log('warn', 'shutdown took too long, exiting');
      app.exit(0);
    }, SHUTDOWN_MAX_MS);
    void shutDown()
      .catch((err) => log('warn', 'engine stop failed', { error: String(err) }))
      .finally(() => app.exit(0));
  });

  await app.whenReady();
  servePage(join(DIST, 'renderer'));
  const dryRun = DEV && env.SHIFT_DRY_RUN === '1';
  log('info', `${BRAND.productName} starting`, { version: VERSION, channel: CHANNEL, dataDir, electron: process.versions.electron, ...(DEV ? { mock: env.SHIFT_MOCK ?? null, dryRun } : {}) });
  const warn = (key: Key): void => {
    const { lang, t } = savedText();
    void dialog.showMessageBox({ type: 'warning', title: BRAND.productName, message: rtlText(lang, t(key)), noLink: true });
  };
  if (elevation === 'always') {
    log('warn', 'running with full administrator rights: this account has no normal mode');
    if (firstTime(dataDir, 'admin')) warn('start.always_raised');
  }
  const privateCopy = isPrivateCopy(dataDir);
  if (privateCopy) {
    log('warn', 'started from inside another app: the data folder is a private copy of that app');
    warn('start.private_copy');
  }

  const launcher = rememberTerminals(createLauncher({ env, log, dryRun, openExternal: (url) => shell.openExternal(url) }), dataDir, log);
  const win32 = loadWin32(log);
  // the user's presence; the engine retries an automatic continue only while the user is away
  // (locked, or idle >= 300 s with no fullscreen app in front: idle time does not move for a gamepad or
  // a film). fullscreen = the foreground window is fullscreen on ANY display (D3D / presentation
  // states included); without the win32 helper it is unknown (undefined = the idle rule alone).
  // A smoke run never reports away.
  const presence = DEV && env.SHIFT_SMOKE
    ? () => null
    : () => ({
        idleSec: powerMonitor.getSystemIdleTime(),
        locked: powerMonitor.getSystemIdleState(1) === 'locked',
        fullscreen: fullscreenOnAnyDisplay(win32, widgetHwnd()),
      });
  let widgetHwnd: () => bigint | null = () => null;
  const openSigned = loadOpenSigned(log);
  const hosted: HostedEngine = await hostEngine({ dataDir, env, log, engineLog, launcher, engineDir: join(DIST, 'engine'), presence, openSigned, language: windowsLanguage });
  const engine = hosted.engine;
  shutDown = () => engine.stop(atOnce);
  const realSmoke = DEV && env.SHIFT_SMOKE === 'real';
  // smoke runs (dev builds only): a scripted pointer through the real polling code, never focused, optionally on a secondary monitor
  const pointer = DEV && smokeTools && (realSmoke || env.SHIFT_SMOKE === '1') ? new smokeTools.FakePointer() : null;

  let state: AppState = engine.getState();
  // the first-run card, once; a smoke run checks the bar itself
  const welcome = !(DEV && env.SHIFT_SMOKE) && firstTime(dataDir, 'welcome');
  const info: HostInfo = { host: 'electron', mock: hosted.mock, frozen: false, welcome };

  const widget = new WidgetWindow({
    preload: join(DIST, 'preload', 'preload.cjs'),
    log,
    win32,
    display: () => state.settings.display,
    pollPointer: true,
    ...(DEV && pointer ? { input: pointer, allowFocus: false, smokeMonitor: env.SHIFT_SMOKE_MONITOR === 'secondary' } : {}),
    async load(w: BrowserWindow) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await w.loadURL((DEV && env.SHIFT_RENDERER_URL) || PAGE_URL);
          return;
        } catch (err) {
          log('warn', 'renderer load failed', { attempt, error: String(err) });
          await new Promise((r) => setTimeout(r, 400 * attempt));
        }
      }
    },
  });
  widgetHwnd = () => widget.ownHwnd(); // the fullscreen check never counts AI-Shift itself
  const mine = (e: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => e.sender === widget.win.webContents;

  // New versions (src/main/update/). A build that has no address to look at has no updater either: no timer, no
  // request, and the page shows nothing about it.
  const source = updateSource();
  const byHand = source && whyByHand({ packaged: app.isPackaged, exe: process.execPath, name: BRAND.exeName, privateCopy });
  if (byHand) log('info', 'update: this copy cannot be updated from the app', { reason: byHand });
  let welcomeOpen = welcome; // the page opens the first-run card with its first layout
  const updater = source && createUpdater({
    source,
    version: VERSION,
    dataDir,
    installDir: dirname(process.execPath),
    env,
    request: netTransport(net, session.fromPartition('update', { cache: false }), BRAND.productName), // in memory: no "persist:"
    hold: byHand ? null : loadHoldFile(log) ?? null,
    start: (file) => startInstaller(file, env),
    state: () => engine.getState(),
    fullscreen: () => fullscreenOnAnyDisplay(win32, widgetHwnd()),
    welcome: () => welcomeOpen,
    show(s) {
      if (!stopping && !widget.win.isDestroyed()) widget.win.webContents.send('shift:update-state', s);
    },
    log,
  });

  ipcMain.handle('shift:getState', (e) => (mine(e) ? engine.getState() : null));
  ipcMain.handle('shift:info', (e) => (mine(e) ? info : null));
  ipcMain.handle('shift:displays', (e): DisplayInfo[] => {
    if (!mine(e)) return [];
    const primary = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().map((d) => ({
      id: d.id,
      label: `${Math.round(d.size.width * d.scaleFactor)}x${Math.round(d.size.height * d.scaleFactor)}`,
      primary: d.id === primary,
      width: d.size.width,
      height: d.size.height,
      scale: d.scaleFactor,
    }));
  });
  // whitelist, one INFO line `ui action` per action, `ui` stripped, the engine's answer returned
  // (task.copy_prompt): handleUiDispatch in actions.ts (unit-tested)
  ipcMain.handle('shift:dispatch', (e, action: unknown) => (mine(e) ? handleUiDispatch(action, { dispatch: (a) => engine.dispatch(a), log }) : undefined));
  ipcMain.handle('shift:layout', (e, req: LayoutRequest) => {
    if (!mine(e) || !req || !Number.isFinite(req.width) || !Number.isFinite(req.height)) return;
    if (!req.panelOpen) welcomeOpen = false;
    widget.layout({ width: req.width, height: req.height, focusable: !!req.focusable, panelOpen: !!req.panelOpen, solids: sanitizeRects(req.solids) });
  });
  ipcMain.handle('shift:copy', (e, text: string) => {
    // Only on a click in the UI ("copy prompt"); AI-Shift never touches the clipboard by itself.
    if (!mine(e)) return;
    // a refused text rejects the call, so the button says "Not copied" instead of "Copied"
    const refused = copyRefusal(text);
    if (refused) throw new Error(refused);
    clipboard.writeText(text);
  });

  // the page names a place, never a path or an address: openPlace in places.ts (unit-tested)
  ipcMain.handle('shift:open', async (e, what: unknown) => {
    if (!mine(e)) return;
    await openPlace(what, {
      dataDir: () => realPathOf(dataDir),
      licence: () => [join(dirname(process.execPath), 'LICENSE.txt'), join(DIST, '..', 'LICENSE')].find((p) => existsSync(p)) ?? DIST,
      openPath: (path) => shell.openPath(path),
      openExternal: (url) => shell.openExternal(url),
    });
  });
  // one word of the page, and nothing with it: `act` in updater.ts (unit-tested)
  ipcMain.handle('shift:update', (e, verb: unknown) => (mine(e) ? (updater ? updater.act(verb) : NO_UPDATES) : null));

  const tray = new ShiftTray({
    show: () => widget.showCommand('show'),
    settings: () => widget.showCommand('settings'),
    setAuto: (enabled) => {
      const action: UiAction = { type: 'settings.patch', patch: { transfer: { ...state.settings.transfer, enabled } } };
      log('info', 'ui action', uiActionLog(action, 'tray'));
      void engine.dispatch(action);
    },
    pauseContinue: (paused) => {
      const action: UiAction = { type: 'continue.pause', paused };
      log('info', 'ui action', uiActionLog(action, 'tray'));
      void engine.dispatch(action);
    },
    quit: () => quit.now('tray'),
  }, elevation === 'always');
  tray.update(state);
  showWidget = () => widget.showCommand('show');
  shutDown = async () => {
    widget.allowClose(); // from here on a close is AI-Shift's own
    if (!widget.win.isDestroyed()) widget.win.hide(); // it goes with the tray icon, a running check may still take a moment
    tray.destroy();
    await Promise.all([engine.stop(atOnce), updater?.stop()]);
  };

  // "Start with Windows": the entry follows the setting, at start and when it changes. The settings of an
  // engine that failed to start are only defaults: they say nothing about what the user chose.
  let loginItem: boolean | null = null;
  const followLoginItem = (s: AppState): void => {
    const wanted = s.settings.startWithWindows;
    if (wanted === loginItem || s.notices.some((n) => n.id === ENGINE_FAILED_NOTICE)) return;
    loginItem = wanted;
    try {
      const change = applyLoginItem(app, wanted);
      if (change !== 'unchanged') log('info', 'start with Windows', { wanted, change });
    } catch (err) {
      log('warn', 'start with Windows could not be changed', { wanted, error: String(err) });
    }
  };
  followLoginItem(state);

  let lastDisplayKey = JSON.stringify(state.settings.display.monitor);
  engine.subscribe((s) => {
    if (stopping) return; // the tray icon is gone already
    state = s;
    followLoginItem(s);
    updater?.look();
    if (!widget.win.isDestroyed()) widget.win.webContents.send('shift:state', s);
    tray.update(s);
    const k = JSON.stringify(s.settings.display.monitor);
    if (k !== lastDisplayKey) {
      lastDisplayKey = k;
      widget.place();
    }
  });

  app.on('window-all-closed', () => quit.now('window-closed'));

  if (DEV && smokeTools && pointer) {
    const outDir = env.SHIFT_SMOKE_OUT ? resolve(startDir, env.SHIFT_SMOKE_OUT) : join(DIST, '..', 'shots');
    mkdirSync(outDir, { recursive: true });
    const tag = env.SHIFT_SMOKE_TAG ?? (realSmoke ? 'real' : undefined);
    const onTop: 'only' | 'also' | null = env.SHIFT_SMOKE_ONTOP === 'only' ? 'only' : env.SHIFT_SMOKE_ONTOP === '1' ? 'also' : null;
    const opts = { widget, win32, openSigned, log, outDir, pointer, getState: () => engine.getState(), hideDelayMs: state.settings.display.hideDelayMs, tag, scenario: hosted.mock, onTop };
    void (realSmoke ? smokeTools.runRealSmoke(opts) : smokeTools.runSmoke(opts))
      .then((report) => {
        writeFileSync(join(outDir, `electron-smoke${tag ? `-${tag}` : ''}.json`), JSON.stringify(report, null, 2));
        for (const n of report.notes) log('info', `smoke: ${n}`);
        log('info', 'smoke done', { ok: report.ok, failed: report.checks.filter((c) => !c.pass).map((c) => c.name) });
      })
      .catch((e) => log('error', 'smoke failed', { error: e instanceof Error ? e.stack : String(e) }))
      .finally(() => quit.now('smoke'));
  }
}
