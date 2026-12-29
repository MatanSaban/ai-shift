// Looks for a new version of AI-Shift, and installs it after a click.
//
//   idle -> checking -> current | available | failed
//   available, after the click: downloading -> waiting (for a move, or a fullscreen app) -> installing
//   and in the next start of the app: updated | failed
//
// - It looks once a day, and once an hour after a try that failed. A tick every hour only asks whether it is time, so
//   sleep and restarts change nothing. With the switch in About off there is no request at all, and one that is under
//   way ends; a click on "Check now" is a request of its own, at most one in CLICK_PAUSE_MS.
// - The newest version that a valid manifest ever named stays known, also over restarts. The signature of an old one is
//   good for ever, so somebody could play it back: an older version is never offered, and never counts as the latest.
// - Nothing begins while a fullscreen app is in front, and no card comes up. It goes on when that ends.
// - AI-Shift does not quit by itself: the installer asks it to (commands.ts), so whatever goes wrong before leaves it
//   running. The installer file stays held until AI-Shift is gone (install.ts), or the installer is.
// - The page says one word (`act`) and gets an `UpdateState`. It never names an address, a version or a file, and what
//   it shows of a release is the version and the size out of the signed manifest.
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from '../../engine/util.ts';
import { BRAND } from '../../shared/brand.ts';
import type { AppState } from '../../shared/contract.ts';
import { NO_UPDATES, type UpdateFailure, type UpdatePhase, type UpdateState, type UpdateVerb } from '../../shared/ui-bridge.ts';
import { ENGINE_FAILED_NOTICE } from '../engineHost.ts';
import type { Log } from '../log.ts';
import type { HoldFile } from '../signature.ts';
import { fetchSmall, type FetchOptions, type Transport } from './fetch.ts';
import { checkRoom, getInstaller, roomPlaces, sweepInstallers, UPDATE_FOLDER, type ReadyInstaller, type RunningInstaller } from './install.ts';
import { installerUrl, manifestUrl, type Source } from './keys.ts';
import { isNewer, isVersion, MAX_MANIFEST, readManifest, UpdateError, type Manifest } from './manifest.ts';

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
/** From the start of the app to the first look, and from one look to the next while something speaks against it. */
export const FIRST_LOOK_MS = 5 * 60_000;
/** How soon the end of a fullscreen app is noticed while something waits for it. */
export const LOOK_MS = 5_000;
/** From one click that asks GitHub to the next one that does: "Check now", and the one that installs, each for itself. */
export const CLICK_PAUSE_MS = 10_000;
/** An installer that by then has neither asked AI-Shift to quit nor ended is not getting on: AI-Shift ends it. */
export const HUNG_MS = 10 * 60_000;

/**
 * Is a conversation on its way? Then the installer is not started: a restart loses sight of a move that runs, and a
 * countdown that lapsed in the meantime is not carried out. 'pending' and 'awaiting_user' wait for the user, and are
 * still there after a restart. This is the one place for the question: a step that is added to a move goes in here.
 */
export const moveInFlight = (s: AppState): boolean => s.transfers.some((t) => t.state === 'running' || t.state === 'countdown');

/** Notices that say: the settings could not be read. What is in force then is the default, not what the user chose. */
const UNREAD = ['notice.settings_unread', 'notice.settings_reset'];
const unreadNotices = (s: AppState): string[] => s.notices.filter((n) => n.id === ENGINE_FAILED_NOTICE || UNREAD.includes(n.text)).map((n) => n.id);

/** What stays over a restart, in state.json. Times and versions only: nothing in a file says what is deleted or started. */
interface Memory {
  /** the last check, and the last one with a valid answer */
  triedAt?: number;
  okAt?: number;
  /** the newest version that a valid manifest ever named. Not what ran: that can be a build that never came out */
  newest?: string;
  /** written right before an installer starts; the next start of the app looks what became of it */
  from?: string;
  to?: string;
}

function readMemory(file: string): Memory {
  const m = readJson<Record<string, unknown> | null>(file, null);
  const time = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const version = (v: unknown): string | undefined => (isVersion(v) ? v : undefined);
  return { triedAt: time(m?.triedAt), okAt: time(m?.okAt), newest: version(m?.newest), from: version(m?.from), to: version(m?.to) };
}

/** The newer one of two versions, or the one that is known. */
const newerOf = (a: string | undefined, b: string | undefined): string | undefined => (a === undefined || (b !== undefined && isNewer(b, a)) ? b : a);

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export interface UpdaterOptions {
  source: Source;
  /** of the running app */
  version: string;
  dataDir: string;
  /** the folder AI-Shift is installed in */
  installDir: string;
  env: Record<string, string | undefined>;
  request: Transport;
  /** null = this installation cannot replace itself (`whyByHand`): the page offers the download page */
  hold: HoldFile | null;
  /** `startInstaller`: a parameter, so that no test starts one */
  start(file: string): Promise<RunningInstaller>;
  state(): AppState;
  /** is a fullscreen app in front? On whichever display it is. undefined = not known, which counts as no */
  fullscreen(): boolean | undefined;
  /** is the first-run card open? It tells the user about the daily look, so that one waits */
  welcome(): boolean;
  /** the page gets every new state */
  show(state: UpdateState): void;
  log: Log;
  // the clock and the disk, for the tests
  now?(): number;
  after?(ms: number, f: () => void): () => void;
  free?(dir: string): Promise<number>;
}

export interface Updater {
  /** One word of the page. Whatever is no `UpdateVerb` does nothing. Answers with the state. */
  act(verb: unknown): UpdateState;
  /** The state of the app changed: a move may be over, or the switch off. */
  look(): void;
  /** Before the app quits. An installer that was started goes on: it is the one that asked. */
  stop(): Promise<void>;
}

/** Only for a build that has a `source` (keys.ts). Without one nothing of this exists. */
export function createUpdater(o: UpdaterOptions): Updater {
  const now = o.now ?? Date.now;
  const after = o.after ?? ((ms: number, f: () => void) => {
    const t = setTimeout(f, ms);
    return () => clearTimeout(t);
  });
  const { log } = o;
  const file = join(o.dataDir, ...UPDATE_FOLDER, 'state.json');
  let memory = readMemory(file);
  let state: UpdateState = { ...NO_UPDATES, supported: true, byHand: !o.hold, checkedAt: memory.okAt ?? null };

  /** The signed manifest behind `available`, and the only thing that is ever installed. */
  let offer: Manifest | null = null;
  let checking: { byClick: boolean; stop: AbortController } | null = null;
  /** for CLICK_PAUSE_MS after a click that asked GitHub: on "Check now", and on the button that installs */
  const pauses = { checkPause: false, installPause: false };
  let installing: { stop: AbortController; done: Promise<void> } | null = null;
  /** installers that were given up (HUNG_MS) and are not gone yet: their files stay held */
  let hung = 0;
  /** the version that "Not now" was said to; the next start of the app offers it again */
  let notNow: string | null = null;
  /** the failure, or the update that is done, still has its card */
  let news = false;
  let stopped = false;
  let stopTick = (): void => undefined;
  let stopSoon = (): void => undefined;
  let stopHung = (): void => undefined;
  let wake: (() => void) | null = null;

  const fullscreen = (): boolean => o.fullscreen() === true;

  function remember(more: Memory): void {
    memory = { ...memory, ...more };
    try {
      writeJsonAtomic(file, memory);
    } catch (e) {
      log('warn', 'update: state.json could not be written', { error: errText(e) });
    }
  }

  // ---- what the page sees ----------------------------------------------------------------------------

  /** The current phase deserves a card. */
  const worthACard = (): boolean => {
    if (state.phase === 'available') return state.version !== notNow;
    if (state.phase === 'failed' || state.phase === 'updated') return news;
    return state.phase === 'downloading' || state.phase === 'waiting' || state.phase === 'installing';
  };

  function publish(): void {
    if (stopped) return;
    // no card comes up over a fullscreen app; the one of an update that the user started is there already
    const card = worthACard() && (installing !== null || !fullscreen());
    if (!card && worthACard()) soon();
    state = { ...state, ...pauses, card };
    o.show(state);
  }

  /** A new phase starts without what belonged to the one before. */
  function go(phase: UpdatePhase, more: Partial<UpdateState> = {}): void {
    state = { ...state, version: null, size: null, percent: 0, waitingFor: null, failure: null, ...more, phase };
    publish();
  }

  // ---- looking ---------------------------------------------------------------------------------------

  /** Set once the settings could not be read: what the switch shows since then, and nobody chose. */
  let unread: { on: boolean } | null = null;
  /** The notices about it that were there when the user moved the switch: they are answered. */
  let answered: string[] = [];

  /**
   * May AI-Shift look by itself? Only when the switch is on, and that is known to be the choice of the user. Once a
   * notice said that the settings could not be read, his choice may have been "off", and closing the notice does not
   * change that. So there is no look for the rest of this run, until he moves the switch.
   * Has to see every state of the app (`look`), or such a notice could come and go unnoticed.
   */
  function mayLook(): boolean {
    const s = o.state();
    const on = s.settings.updates.check;
    const notices = unreadNotices(s);
    if (unread && unread.on !== on) {
      unread = null;
      answered = notices;
    }
    if (!unread && notices.some((id) => !answered.includes(id))) unread = { on };
    return on && !unread;
  }

  const options = (signal: AbortSignal): FetchOptions => ({ request: o.request, feed: o.source.feed ? o.source.url : null, signal });

  async function check(byClick: boolean): Promise<void> {
    const job = (checking = { byClick, stop: new AbortController() });
    const before = state;
    remember({ triedAt: now() });
    if (byClick || state.phase !== 'available') go('checking'); // else the offer stays on the page meanwhile
    try {
      const raw = await fetchSmall(manifestUrl(o.source), MAX_MANIFEST, options(job.stop.signal));
      job.stop.signal.throwIfAborted();
      const read = (than: string): Manifest | null => readManifest(raw, o.source.keys, { app: BRAND.appId, installerName: BRAND.installerName, version: than });
      const found = read(o.version);
      const version = found?.version ?? o.version;
      const { newest } = memory;
      if (newest !== undefined && isNewer(newest, version)) {
        // Played back, or that release was taken back. What was found before stays on offer; without it nothing is
        // known about the latest version, as if nobody had answered. `okAt` stays, so the next look is in an hour.
        if (!offer) throw new UpdateError('network', `the answer is older than ${newest}, which was there before`);
        log('warn', 'update: an older release than before was not taken', { version, newest, byClick: job.byClick });
        checking = null;
        go('available', { version: offer.version, size: offer.size });
        return;
      }
      checking = null;
      offer = found;
      remember({ okAt: now(), newest: newerOf(newest, (found ?? read('0.0.0'))?.version) }); // also one that is not newer than what runs
      log('info', found ? 'update: there is a new version' : 'update: this is the latest version', { version, byClick: job.byClick });
      if (found) go('available', { version: found.version, size: found.size, checkedAt: now() });
      else go('current', { checkedAt: now() });
    } catch (e) {
      checking = null;
      if (job.stop.signal.aborted) {
        if (state.phase === 'checking') go(before.phase, before);
        return;
      }
      const failure: UpdateFailure = e instanceof UpdateError ? e.failure : 'network';
      log('warn', 'update: the check did not work', { failure, error: errText(e), byClick: job.byClick });
      if (!job.byClick && state.phase === 'available') return; // what was found earlier is still true
      offer = null;
      news = job.byClick;
      go('failed', { failure });
    }
  }

  /** Is the last check old enough? A time that lies ahead was written under a wrong clock. */
  function due(): boolean {
    const { triedAt, okAt } = memory;
    if (triedAt === undefined || triedAt > now()) return true;
    return now() - triedAt >= (okAt !== undefined && okAt >= triedAt ? DAY_MS : HOUR_MS);
  }

  function sweep(): void {
    try {
      sweepInstallers(o.dataDir, BRAND.installerName);
    } catch (e) {
      log('warn', 'update: the download folder could not be cleaned up', { error: errText(e) });
    }
  }

  function tick(): void {
    if (!installing && !hung) sweep();
    const notNowPlease = o.welcome() || fullscreen();
    if (!notNowPlease && !checking && !installing && mayLook() && due()) void check(false);
    stopTick = after(notNowPlease ? FIRST_LOOK_MS : HOUR_MS, tick);
  }

  // ---- installing ------------------------------------------------------------------------------------

  /** Something waits for the end of a move or of a fullscreen app. */
  function soon(): void {
    stopSoon();
    stopSoon = after(LOOK_MS, look);
  }

  function look(): void {
    if (stopped) return;
    const allowed = mayLook();
    if (checking && !checking.byClick && !allowed) checking.stop.abort();
    if (wake) wake();
    else if (!state.card && worthACard()) publish();
  }

  /** What the installer has to wait for. */
  const inTheWay = (): UpdateState['waitingFor'] => (moveInFlight(o.state()) ? 'move' : fullscreen() ? 'fullscreen' : null);

  async function install(m: Manifest, hold: HoldFile, signal: AbortSignal): Promise<void> {
    const about = { version: m.version, size: m.size };
    /** Until the next look. */
    const pause = async (why: UpdateState['waitingFor']): Promise<void> => {
      if (state.phase !== 'waiting' || state.waitingFor !== why) go('waiting', { ...about, waitingFor: why });
      soon();
      await new Promise<void>((ok) => (wake = ok));
      wake = null;
      signal.throwIfAborted();
    };
    let ready: ReadyInstaller | null = null;
    try {
      while (fullscreen()) await pause('fullscreen');
      go('downloading', about);
      await checkRoom(roomPlaces(o.env, o.dataDir, o.installDir), o.free);
      ready = await getInstaller(installerUrl(o.source, m.version, m.file), m, {
        dataDir: o.dataDir,
        hold,
        fetch: options(signal),
        progress(percent) {
          if (percent === state.percent || signal.aborted) return;
          state = { ...state, percent };
          publish();
        },
      });
      for (let why = inTheWay(); why; why = inTheWay()) await pause(why);
      signal.throwIfAborted();
      // from that last look to the start nothing is awaited: no move can begin in between
      go('installing', about);
      remember({ from: o.version, to: m.version });
      const running = await o.start(ready.path).catch((e: unknown) => {
        throw new UpdateError('start', errText(e));
      });
      log('info', 'update: the installer was started', { from: o.version, to: m.version });
      // It asks AI-Shift to quit, and that ends the wait here. When it ends first, it did not install anything.
      const code = await Promise.race([running.ended, new Promise<'hung'>((ok) => (stopHung = after(HUNG_MS, () => ok('hung'))))]);
      stopHung();
      if (code !== 'hung') throw new UpdateError('installer', `the installer ended with ${code}`);
      // Left alone it could still get on, and close AI-Shift at any moment. It would also keep the next try from
      // installing: only one of them runs at a time. The file is let go of when it is gone.
      const { drop } = ready;
      ready = null;
      hung++;
      void running.ended.then(() => {
        hung--;
        drop();
      });
      running.kill();
      throw new UpdateError('installer', 'the installer did not ask AI-Shift to quit, and was ended');
    } catch (e) {
      ready?.drop();
      installing = null;
      remember({ from: undefined, to: undefined });
      if (signal.aborted) {
        notNow = m.version; // "Cancel": the offer stays in About
        go('available', about);
        return;
      }
      const failure: UpdateFailure = e instanceof UpdateError ? e.failure : 'damaged';
      log('warn', 'update: not installed', { version: m.version, failure, error: errText(e) });
      news = true;
      go('failed', { ...about, failure });
    }
  }

  // ---- the words of the page -------------------------------------------------------------------------

  /**
   * This click asks GitHub. The next one like it asks nobody for a while, and the page has its button off until then.
   * It is a timer that ends this, not the time of day: a clock can be set back.
   */
  function startPause(click: keyof typeof pauses): void {
    pauses[click] = true;
    after(CLICK_PAUSE_MS, () => {
      pauses[click] = false;
      publish();
    });
  }

  const verbs: Record<UpdateVerb, () => void> = {
    get: () => undefined,
    check() {
      if (installing) return;
      if (checking) {
        checking.byClick = true;
        go('checking');
        return;
      }
      if (pauses.checkPause) return;
      startPause('checkPause');
      void check(true);
    },
    install() {
      if (installing || !offer || !o.hold || state.version !== offer.version || pauses.installPause) return;
      startPause('installPause');
      checking?.stop.abort();
      const stop = new AbortController();
      installing = { stop, done: Promise.resolve() };
      installing.done = install(offer, o.hold, stop.signal);
    },
    cancel() {
      if (!installing || (state.phase !== 'downloading' && state.phase !== 'waiting')) return; // too late: it runs
      installing.stop.abort();
      look();
    },
    later() {
      if (state.phase === 'available') notNow = state.version;
      else news = false;
      publish();
    },
  };

  // What became of the last update. The installer has started this version, or it gave up and left the old one.
  const { from, to } = memory;
  if (from !== undefined && to !== undefined) {
    remember({ from: undefined, to: undefined });
    news = true;
    if (o.version === to) go('updated', { version: to });
    else if (o.version === from) {
      log('warn', 'update: the last one was not completed', { from, to });
      go('failed', { failure: 'installer' });
    }
  }
  sweep();
  mayLook(); // a notice about the settings is there from the start
  stopTick = after(FIRST_LOOK_MS, tick);

  return {
    act(verb) {
      if (!stopped && typeof verb === 'string' && Object.hasOwn(verbs, verb)) verbs[verb as UpdateVerb]();
      return state;
    },
    look,
    stop() {
      stopped = true;
      stopTick();
      stopSoon();
      stopHung();
      checking?.stop.abort();
      if (!installing || state.phase === 'installing') return Promise.resolve();
      installing.stop.abort();
      wake?.();
      return installing.done;
    },
  };
}
