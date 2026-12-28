// What the automatic continue remembers: <data folder>\claude-continue.json. What the user agreed to, whether it is
// paused, and every start and refusal of the last days (time, conversation, account, result; no text). The ceilings
// are counted here. A request to continue is NOT in it: that lives in memory only, and a restart of AI-Shift ends it.
import path from 'node:path';
import { CONTINUE_LIMITS as LIMITS } from '../../../shared/autoContinue.ts';
import { isUuid } from '../../../shared/continuePipe.ts';
import type { ContinuePause } from '../../../shared/contract.ts';
import { readJson, writeJsonAtomic } from '../../util.ts';
import type { Installed } from './places.ts';

/** `done` false = it was being installed or taken away and that did not finish: the next start takes the rest away. */
export interface Consent extends Installed {
  at: number;
  done: boolean;
}

interface Entry {
  at: number;
  session: string;
  account: string;
}
/** `turn` null = the turn was not seen yet. */
export interface StartEntry extends Entry {
  turn: boolean | null;
}
export interface RefusalEntry extends Entry {
  why: string;
}

export interface ContinueRecord {
  v: 1;
  consent: Consent | null;
  paused: ContinuePause | null;
  /** the separate permission for conversations that work without asking */
  allowBypass: boolean;
  /** rings in a row that no hook answered; starts in a row that no turn followed */
  silentRings: number;
  silentStarts: number;
  /** kept apart, so that no number of refusals can push out what the ceilings count */
  starts: StartEntry[];
  refusals: RefusalEntry[];
}

const KEEP = 200;
const FRESH: ContinueRecord = { v: 1, consent: null, paused: null, allowBypass: false, silentRings: 0, silentStarts: 0, starts: [], refusals: [] };

/** A file that was damaged or edited: what does not fit counts as not there, and without a consent nothing works. */
function load(file: string): ContinueRecord {
  const raw = readJson<Partial<ContinueRecord> | null>(file, null);
  if (!raw || typeof raw !== 'object') return structuredClone(FRESH);
  const c = raw.consent;
  const entries = <T extends Entry>(v: T[] | undefined): T[] => (Array.isArray(v) ? v.filter((e) => e && Number.isFinite(e.at) && isUuid(e.session) && isUuid(e.account)) : []);
  const count = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0);
  return {
    v: 1,
    consent: c && (c.route === 'P' || c.route === 'S') && typeof c.folder === 'string' && path.isAbsolute(c.folder)
      ? { at: Number(c.at) || 0, route: c.route, folder: c.folder, made: Array.isArray(c.made) ? c.made.filter((m) => m === 'skills' || m === 'settings') : [], done: c.done === true }
      : null,
    paused: raw.paused === 'user' || raw.paused === 'silent' || raw.paused === 'no_turn' ? raw.paused : null,
    allowBypass: raw.allowBypass === true,
    silentRings: count(raw.silentRings),
    silentStarts: count(raw.silentStarts),
    starts: entries(raw.starts),
    refusals: entries(raw.refusals),
  };
}

export type Ceiling = 'conversation_ceiling' | 'gap' | 'total_ceiling';

export interface Ledger {
  readonly now: ContinueRecord;
  /** Throws when it cannot be written: then nothing may be started, because nothing would count it. */
  save(change: Partial<ContinueRecord>): void;
  /** starts in the last 24 hours */
  today(at: number): number;
  /** which ceiling stands against one more start of this conversation at this time */
  ceiling(session: string, at: number): Ceiling | null;
}

export const RECORD_FILE = 'claude-continue.json';

export function openLedger(dataDir: string): Ledger {
  const file = path.join(dataDir, RECORD_FILE);
  let record = load(file);
  // a clock that was set back must not empty the ceilings: an entry whose time is still to come counts, however far off
  const counted = (at: number, ms: number): StartEntry[] => record.starts.filter((s) => at - s.at < ms);
  return {
    get now() {
      return record;
    },
    save(change) {
      const next = { ...record, ...change };
      next.starts = next.starts.slice(-KEEP);
      next.refusals = next.refusals.slice(-KEEP);
      writeJsonAtomic(file, next);
      record = next;
    },
    today: (at) => counted(at, LIMITS.windowMs).length,
    ceiling(session, at) {
      const all = counted(at, LIMITS.windowMs);
      const own = all.filter((s) => s.session === session);
      if (all.length >= LIMITS.total) return 'total_ceiling';
      if (own.length >= LIMITS.perConversation) return 'conversation_ceiling';
      return own.some((s) => at - s.at < LIMITS.gapMs) ? 'gap' : null;
    },
  };
}
