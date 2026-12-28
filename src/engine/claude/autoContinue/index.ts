// The automatic continue in the running AI-Shift (what it is: src/shared/autoContinue.ts). It is switched on and off
// here, and here is decided whether a hook gets its yes. A request to continue lives in memory only, is good for three
// minutes and for one use. The ceilings, the pause and what the user agreed to are in ledger.ts.
//
// What a user has to be able to rely on:
//   - Nothing is written into Claude Code before `enable`, and that is the button of the consent card.
//   - `disable`, `leave` and an interrupted `enable` take everything out again (places.ts).
//   - Whatever goes wrong or cannot be told ends in a no.
import fs from 'node:fs';
import path from 'node:path';
import { CONTINUE_LIMITS as LIMITS, CONTINUE_MIN_CLAUDE, type ContinueRoute } from '../../../shared/autoContinue.ts';
import { BRAND } from '../../../shared/brand.ts';
import { continuePipe, type ContinueQuestion } from '../../../shared/continuePipe.ts';
import type { ContinuePause, ContinueProblem, ContinueRefusal, ContinueView } from '../../../shared/contract.ts';
import { compareVersions, errText, id8 } from '../../util.ts';
import type { ProbeRunner } from '../probe.ts';
import type { WakeResult } from '../wake.ts';
import { policyBlocks, readPolicies, userSwitchedOff } from './claudeSide.ts';
import { asks, turnAfter, works, type ConversationFiles } from './conversation.ts';
import { programPath } from './entries.ts';
import { openLedger, type Consent } from './ledger.ts';
import { createPipe } from './pipe.ts';
import { claudeFolder, placeIn, PlaceProblem, removeEverywhere, type ContinuePlace } from './places.ts';
import { selfTest } from './selfTest.ts';
import { SettingsProblem } from './settingsText.ts';

type Env = Record<string, string | undefined>;
type Log = (level: 'info' | 'warn', msg: string, data?: unknown) => void;

export interface ContinueDeps extends ConversationFiles {
  now(): number;
  route: ContinueRoute;
  dataDir: string;
  env: Env;
  log: Log;
  /** something that the interface shows has changed */
  onChange(): void;
  probe: ProbeRunner;
  /** the program that runs now */
  program: string;
  /** the newest Claude Code in the Claude app of this account; null = none was found */
  appVersion(account: string): string | null;
  /** the same of every account, and of what is installed for the terminal (it reads the same settings file) */
  versions(): Promise<{ apps: string[]; terminal: string[] }>;
  sleep?(ms: number): Promise<void>;
}

/** One request to continue. started = a hook got its yes, a turn has to follow; woke = it did; over = see `why`. */
export interface Ring {
  account: string;
  state: 'ringing' | 'started' | 'woke' | 'over';
  why: ContinueRefusal | null;
}

export interface AutoContinue {
  view(): ContinueView;
  on(): boolean;
  start(): Promise<void>;
  stop(): void;
  /** Looks whether everything is in place. Only reads. */
  check(): Promise<void>;
  /** The button of the consent card. */
  enable(): Promise<void>;
  disable(): Promise<void>;
  repair(): Promise<void>;
  pause(paused: boolean): void;
  allowBypass(allow: boolean): void;
  /** Rings for this conversation in this account (full ids, lower case); the reason when that is not possible. */
  ring(session: string, account: string): ContinueRefusal | null;
  ringOf(session: string, account: string): Ring | null;
  /** Takes a request back. */
  drop(session: string, account: string): void;
}

/** What the Claude provider offers of it to the engine's moves (src/engine/continueFlow.ts); accounts by their id in AI-Shift. */
export interface ContinueSide extends Omit<AutoContinue, 'start' | 'stop' | 'ring' | 'ringOf' | 'drop'> {
  ringOf(accountId: string, taskId: string): Ring | null;
  drop(accountId: string, taskId: string): void;
  /** Rings for a conversation that waits in this account, and opens it when nothing answers (../wake.ts). */
  startAgain(accountId: string, taskId: string, how: { stillOk(): boolean; sleep(ms: number): Promise<void> }): Promise<WakeResult>;
}

interface OpenRing extends Ring {
  /** by both clocks: one can be set by the user, the other stands still while a test runs */
  at: number;
  ticks: number;
  /** a hook asked for this conversation, whatever the answer was */
  asked: boolean;
}

const TICK_MS = 1000;
const MODE_POLL_MS = 500;
/** requests that are over are kept for a while, for whoever asks how they ended */
const KEEP_RINGS = 50;

class Failed extends Error {
  code: ContinueProblem;
  constructor(code: ContinueProblem, message: string = code) {
    super(message);
    this.code = code;
  }
}

const codeOf = (e: unknown): ContinueProblem => (e instanceof Failed || e instanceof PlaceProblem ? e.code : e instanceof SettingsProblem ? 'unreadable' : 'write');

const samePath = (a: string, b: string): boolean => path.relative(a, b) === '';

const newEnough = (version: string | null): boolean => version !== null && compareVersions(version, CONTINUE_MIN_CLAUDE) >= 0;

/**
 * Everything of it out of Claude Code, for a program that does not run the feature: `--remove-data`, `--remove-hook`,
 * and a build that does not offer it (any more). The paths of what is still there.
 */
export function leave(env: Env, dataDir: string, log: Log): string[] {
  const ledger = openLedger(dataDir);
  const { consent } = ledger.now;
  const left = removeEverywhere(env, dataDir, consent, (msg, data) => log('warn', msg, data));
  if (consent) {
    try {
      ledger.save({ consent: left.length ? { ...consent, done: false } : null });
    } catch (e) {
      log('warn', 'automatic continue: the record could not be written', errText(e));
    }
  }
  return left;
}

/** Did the user ever switch it on, on this PC? Then a build that does not offer it has something to take away. */
export const wasSwitchedOn = (dataDir: string): boolean => openLedger(dataDir).now.consent !== null;

export function createAutoContinue(d: ContinueDeps): AutoContinue {
  const ledger = openLedger(d.dataDir);
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms).unref(); }));
  const rings = new Map<string, OpenRing>();
  let place: ContinuePlace | null = null;
  let problem: ContinueProblem | null = null;
  let failed: ContinueProblem | null = null;
  /** the version that is too old, for the text */
  let oldVersion: string | null = null;
  let left: string[] = [];
  let busy = false;
  let timer: NodeJS.Timeout | null = null;
  /** the one conversation of the self-test: it does not exist, and gets one yes */
  let test: { session: string; account: string } | null = null;

  const pipe = createPipe({
    name: continuePipe(d.env),
    answer,
    log: d.log,
    onChange: () => (problem === 'taken' && pipe.state() === 'listening' ? set(null) : d.onChange()), // it got the name after all
  });

  const on = (): boolean => ledger.now.consent?.done === true && ledger.now.consent.route === d.route;
  const here = (): ContinuePlace => placeIn(claudeFolder(d.env, d.dataDir), d.route, d.env);
  const passed = (r: OpenRing, ms: number): boolean => Math.abs(d.now() - r.at) >= ms || performance.now() - r.ticks >= ms;

  /** The record. false = it could not be written. */
  function save(change: Parameters<typeof ledger.save>[0]): boolean {
    try {
      ledger.save(change);
      return true;
    } catch (e) {
      d.log('warn', 'automatic continue: the record could not be written', errText(e));
      return false;
    }
  }

  // ---- one request ---------------------------------------------------------------------------

  /** Takes in the bell of a conversation, or all of them. */
  function quiet(session?: string): void {
    try {
      (place ??= here()).quiet(session);
    } catch { /* a bell without a request gets a no */ }
  }

  function end(session: string, r: OpenRing, why: ContinueRefusal): void {
    if (r.state === 'ringing') quiet(session);
    r.state = 'over';
    r.why = why;
    d.log('info', 'automatic continue: did not start it', { task: id8(session), why });
    save({ refusals: [...ledger.now.refusals, { at: d.now(), session, account: r.account, why }] });
    d.onChange();
  }

  /** One more ring without an answer, or start without a turn. After three in a row it pauses itself. */
  function another(count: 'silentRings' | 'silentStarts', pause: ContinuePause): void {
    const n = ledger.now[count] + 1;
    save({ [count]: n, ...(n >= LIMITS[count] && !ledger.now.paused ? { paused: pause } : {}) });
    if (ledger.now.paused === pause) {
      d.log('warn', 'automatic continue: paused itself', { why: pause });
      dropAll('paused');
    }
  }

  function dropAll(why: ContinueRefusal): void {
    for (const [session, r] of rings) if (r.state === 'ringing') end(session, r, why);
  }

  /**
   * What stands against starting this conversation in this account now. Asked before AI-Shift rings, and again when
   * the hook asks (`ring`): then a mode that is not known counts as one that works without asking.
   */
  function against(session: string, account: string, ring?: OpenRing): ContinueRefusal | null {
    if (!on()) return 'off';
    if (ledger.now.paused) return 'paused';
    if (problem) return 'problem';
    if (!newEnough(d.appVersion(account))) return 'too_old';
    if (works(d, session, ring?.at)) return 'working';
    const known = asks(d, session, account);
    if (!ledger.now.allowBypass && known !== true && (ring || known === false)) return 'mode';
    return ledger.ceiling(session, d.now());
  }

  function ring(session: string, account: string): ContinueRefusal | null {
    const now = (place = here());
    if (on() && !busy) see(now.state());
    const why = against(session, account);
    if (why) {
      d.log('info', 'automatic continue: did not ring', { task: id8(session), why });
      save({ refusals: [...ledger.now.refusals, { at: d.now(), session, account, why }] });
      return why;
    }
    rings.delete(session); // an earlier request is over with this
    try {
      now.ring(session);
    } catch (e) {
      d.log('warn', 'automatic continue: could not ring', errText(e));
      return 'problem';
    }
    rings.set(session, { account, state: 'ringing', why: null, at: d.now(), ticks: performance.now(), asked: false });
    for (const old of rings.keys()) if (rings.size > KEEP_RINGS) rings.delete(old);
    timer ??= setInterval(tick, TICK_MS);
    timer.unref();
    d.log('info', 'automatic continue: rang', { task: id8(session) });
    return null;
  }

  function drop(session: string, account: string): void {
    const r = rings.get(session);
    if (r?.account !== account) return;
    if (r.state === 'ringing') quiet(session);
    rings.delete(session);
  }

  /** The question of a hook. What is refused here is refused for good: the request is over. */
  async function answer(q: ContinueQuestion): Promise<boolean> {
    if (test && test.session === q.session && test.account === q.account) {
      test = null;
      return true;
    }
    const r = rings.get(q.session);
    const no = (why: string): false => {
      d.log('info', 'automatic continue: a hook got a no', { task: id8(q.session), event: q.event, why });
      return false;
    };
    if (r?.state !== 'ringing') return no(r ? 'the request is over' : 'nobody rang');
    r.asked = true;
    if (ledger.now.silentRings) save({ silentRings: 0 });
    // the original copy asks too when it is open; the request stays, it is for the other account
    if (q.account !== r.account) return no('another account');
    // a copy that the app only just made may not have its mode yet
    for (let ms = 0; ms < LIMITS.modeWaitMs && r.state === 'ringing' && !ledger.now.allowBypass && asks(d, q.session, r.account) === null; ms += MODE_POLL_MS) await sleep(MODE_POLL_MS);
    // nothing below waits, so no second question can come in between
    if (r.state !== 'ringing' || passed(r, LIMITS.validMs)) return no('too late');
    const why = against(q.session, r.account, r);
    if (why) {
      end(q.session, r, why);
      return no(why);
    }
    // used and counted before it is answered: what cannot be counted is not started
    if (!save({ starts: [...ledger.now.starts, { at: d.now(), session: q.session, account: r.account, turn: null }] })) {
      end(q.session, r, 'problem');
      return no('not counted');
    }
    quiet(q.session);
    Object.assign(r, { state: 'started', at: d.now(), ticks: performance.now() } satisfies Partial<OpenRing>);
    d.log('info', 'automatic continue: a hook got its yes', { task: id8(q.session), event: q.event });
    d.onChange();
    return true;
  }

  function sawTurn(session: string, at: number, turn: boolean): void {
    save({ ...(turn ? { silentStarts: 0 } : {}), starts: ledger.now.starts.map((s) => (s.session === session && s.at === at ? { ...s, turn } : s)) });
  }

  function tick(): void {
    for (const [session, r] of rings) {
      if (r.state === 'ringing' && passed(r, LIMITS.validMs)) {
        end(session, r, 'silent');
        if (!r.asked) another('silentRings', 'silent');
      } else if (r.state === 'started' && turnAfter(d, session, r.at)) {
        r.state = 'woke';
        sawTurn(session, r.at, true);
        d.log('info', 'automatic continue: it goes on', { task: id8(session) });
        d.onChange();
      } else if (r.state === 'started' && passed(r, LIMITS.turnMs)) {
        sawTurn(session, r.at, false);
        end(session, r, 'no_turn');
        another('silentStarts', 'no_turn');
      }
    }
    if (timer && ![...rings.values()].some((r) => r.state === 'ringing' || r.state === 'started')) {
      clearInterval(timer);
      timer = null;
    }
  }

  // ---- in place? ------------------------------------------------------------------------------

  /** A problem that was not there before, or one that is gone. */
  function set(next: ContinueProblem | null): void {
    if (next === problem) return;
    problem = next;
    d.log(next ? 'warn' : 'info', 'automatic continue: problem', { problem: next });
    d.onChange();
  }

  /** What the files say, without the slower questions. */
  function see(state: ReturnType<ContinuePlace['state']>): void {
    if (state === 'foreign' || state === 'unreadable') set(state);
    else if (on() && state !== 'ok') set('repair');
    else if (problem === 'foreign' || problem === 'unreadable' || problem === 'repair') set(null);
  }

  async function findProblem(): Promise<ContinueProblem | null> {
    place = here();
    oldVersion = null;
    if (!samePath(path.join(d.env.LOCALAPPDATA ?? '', programPath(BRAND)), d.program)) return 'not_installed';
    const folder = claudeFolder(d.env, d.dataDir);
    if (!fs.existsSync(folder)) return 'no_folder';
    const { apps, terminal } = await d.versions();
    if (!apps.length) return 'no_version';
    // P is a folder that an old version does not look at, so the newest counts here, and each account when it rings.
    // S is in the settings that all of them read, and an old one would open a shell there
    const counts = d.route === 'P' ? apps.sort(compareVersions).at(-1)! : [...apps, ...terminal].sort(compareVersions)[0];
    if (!newEnough(counts)) {
      oldVersion = counts;
      return 'too_old';
    }
    if ((await readPolicies(d.env, d.probe)).some((p) => policyBlocks(p, d.route))) return 'policy';
    const off = userSwitchedOff(folder, d.route);
    if (off) return off;
    const state = place.state();
    if (state === 'foreign' || state === 'unreadable') return state;
    if (!on()) return null;
    if (state !== 'ok' || !samePath(ledger.now.consent!.folder, folder)) return 'repair';
    return (await pipe.start()) ? null : 'taken';
  }

  // ---- on and off -----------------------------------------------------------------------------

  /** Whatever changes something runs one after the other. */
  let line: Promise<void> = Promise.resolve();
  const inTurn = (job: () => Promise<void>): Promise<void> => (line = line.then(job, job));
  const check = (): Promise<void> => inTurn(async () => {
    try {
      set(await findProblem());
    } catch (e) {
      d.log('warn', 'automatic continue: could not look', errText(e));
    }
  });

  /** ... and the interface shows that it is at it. */
  const change = (job: () => Promise<void>): Promise<void> => inTurn(async () => {
    busy = true;
    failed = null;
    d.onChange();
    try {
      await job();
    } catch (e) {
      failed = codeOf(e);
      d.log('warn', 'automatic continue: did not work', { problem: failed, error: errText(e) });
    } finally {
      busy = false;
      test = null;
      d.onChange();
    }
  });

  /** Writes it and tries it. `made` of an earlier try stays: it is still ours to take away. */
  async function install(at: number): Promise<void> {
    const folder = claudeFolder(d.env, d.dataDir);
    const now = (place = here());
    const before = ledger.now.consent;
    const same = before?.route === d.route && samePath(before.folder, folder) ? before : null;
    const consent: Consent = { at, route: d.route, folder, made: [...new Set([...(same?.made ?? []), ...now.willMake()])], done: false };
    // the record first: if this is interrupted, the next start knows what to take away
    ledger.save({ consent });
    now.install();
    if (!await pipe.start()) throw new Failed('taken');
    const wrong = await selfTest(now, d.env, (session, account) => { test = { session, account }; });
    if (wrong) throw new Failed('self_test', wrong);
    ledger.save({ consent: { ...consent, done: true } });
  }

  function takeOut(): void {
    dropAll('off');
    pipe.stop();
    const { consent } = ledger.now;
    if (consent) save({ consent: { ...consent, done: false } });
    left = removeEverywhere(d.env, d.dataDir, consent, (msg, data) => d.log('warn', msg, data));
    save({ consent: left.length && consent ? { ...consent, done: false } : null });
    if (left.length) d.log('warn', 'automatic continue: something is still in the Claude Code folder', { n: left.length });
  }

  return {
    on,
    view: () => ({
      route: d.route,
      on: on(),
      paused: ledger.now.paused,
      problem,
      failed,
      place: (place ??= here()).shown,
      claudeVersion: oldVersion,
      today: ledger.today(d.now()),
      allowBypass: ledger.now.allowBypass,
      busy,
      left,
    }),

    async start() {
      const { consent } = ledger.now;
      if (consent && !on()) takeOut(); // it was interrupted, or an earlier build used the other route
      if (!on()) return;
      quiet();
      await pipe.start();
      await check();
    },

    stop() {
      for (const [session, r] of [...rings]) drop(session, r.account);
      pipe.stop();
      if (timer) clearInterval(timer);
      timer = null;
    },

    check,

    enable: () => change(async () => {
      if (on()) return;
      const p = await findProblem();
      set(p);
      if (p) throw new Failed(p);
      try {
        // the card says that such conversations are left alone, so that is how it begins
        ledger.save({ paused: null, allowBypass: false, silentRings: 0, silentStarts: 0 });
        await install(d.now());
        left = [];
        d.log('info', 'automatic continue: switched on', { route: d.route });
      } catch (e) {
        takeOut();
        throw e;
      }
    }),

    disable: () => change(async () => {
      takeOut();
      set(null);
      d.log('info', 'automatic continue: switched off');
    }),

    repair: () => change(async () => {
      const { consent } = ledger.now;
      if (!consent || !on()) return;
      const p = await findProblem();
      if (p && p !== 'repair' && p !== 'taken') {
        set(p);
        throw new Failed(p);
      }
      if (!samePath(consent.folder, claudeFolder(d.env, d.dataDir))) takeOut(); // the user moved the Claude Code folder
      try {
        await install(consent.at);
        d.log('info', 'automatic continue: repaired');
      } finally {
        // it stays switched on also when that did not work: the row says what is wrong
        if (ledger.now.consent) save({ consent: { ...ledger.now.consent, done: true } });
        set(await findProblem());
      }
    }),

    pause(paused) {
      if (!save({ paused: paused ? 'user' : null, ...(paused ? {} : { silentRings: 0, silentStarts: 0 }) })) return;
      if (paused) dropAll('paused');
      d.log('info', 'automatic continue: paused', { paused });
      d.onChange();
    },

    allowBypass(allow) {
      if (save({ allowBypass: allow })) d.onChange();
    },

    ring,
    ringOf(session, account) {
      const r = rings.get(session);
      return r && r.account === account ? { account, state: r.state, why: r.why } : null;
    },
    drop,
  };
}
