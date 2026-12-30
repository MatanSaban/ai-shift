// Claude provider: desktop profiles, accounts, tasks, usage layers, seats, hand-offs.
// Reads only files written by the official apps; starts things only through ctx.launcher;
// read-only probes (`--version`, `auth status`, `/usage`, `reg query`) go through a ProbeRunner.
import fs from 'node:fs';
import path from 'node:path';
import type {
  AccountState,
  HandoffRequest,
  HandoffResult,
  LaunchHandle,
  LaunchSpec,
  ProgramFound,
  Provider,
  ProviderContext,
  Surface,
  TaskState,
  UsageSnapshot,
  UsageWindow,
  WindowKind,
} from '../../shared/contract.ts';
import { DEV } from '../../shared/build.ts';
import { compareVersions, id8, readJson, writeJsonAtomic, errKey, errText, ensureDir, folderExists, folderGone, isInside, lateNote, onDrive, QUIT_GRACE_MS } from '../util.ts';
import { requireSeatFolder } from '../dataFolder.ts';
import { deleteSeatFolder } from '../seatFolders.ts';
import { conversationTitle, signInTitle } from '../texts.ts';
import { discoverProfiles, type ClaudeProfile } from './paths.ts';
import { resolveDesktopExe as resolveDesktop } from './desktop.ts';
import { parseSessionRecord, detectStatus, type SessionInfo } from './sessions.ts';
import { createOpenTurns } from './openTurns.ts';
import { parsePlanUsageHistory, newestSample, historyWindow, type HistorySample } from './history.ts';
import { parseResetTime } from './limits.ts';
import { TranscriptLocator, QuotaTailCache, importFolder, newestAgentWrite, writtenLately, AGENT_ACTIVE_MS, TRANSCRIPT_ACTIVE_MS } from './transcript.ts';
import { bundledClis, CliResolver, type CliBinary } from './binary.ts';
import { CliUsagePoller, limitReexhausted, limitSuperseded, type CliUsageSeat, type FreshUsage } from './cliUsage.ts';
import { execProbe, TRY_AGAIN_MS, type ProbeResult, type ProbeRunner } from './probe.ts';
import { ringAndOpen, type WakeResult } from './wake.ts';
import { CONTINUE_ROUTE, type ContinueRoute } from '../../shared/autoContinue.ts';
import { createAutoContinue, leave, wasSwitchedOn, type AutoContinue, type ContinueSide } from './autoContinue/index.ts';
import type { Copy } from './autoContinue/conversation.ts';
import { claudeFolder } from './autoContinue/places.ts';
import { seatDirFor, ensureSharedBrain, verifySeat, planLabel, type LinkReport, type MakeFolders, type SeatStatus } from './seats.ts';
import { movedAway, namedFolder, seatProblem } from './seatGate.ts';
import { chooseSettings, folderPeriod, keepPeriod, settingsBroken, settingsState, waitsForAnswer, type SettingsState } from './seatSettings.ts';
import {
  desktopLinkAction,
  desktopOpenAction,
  resumeUrl,
  openSessionUrl,
  cliResumeSpec,
  seatLoginSpec,
  packageFamilyFromExe,
} from './launch.ts';
import { cliPrompt } from '../handoff/prompt.ts';
import { powershellExe, regExe } from '../systemTools.ts';
import { createTrust, holdProgram, NOT_WANTED, type ProgramTrust, type Refusal } from '../trust.ts';
import {
  loadAdded,
  saveAdded,
  existingProfileSuffixes,
  nextAddedId,
  launchDirFor,
  placeholderId,
  addedLabel,
  type AddedFile,
  type AddedProfile,
} from './added.ts';

export interface ClaudeProviderOptions {
  profiles?: ClaudeProfile[];       // override discovery (tests)
  homeClaudeDir?: string;           // default %USERPROFILE%\.claude
  probe?: ProbeRunner;
  trust?: ProgramTrust;             // override the check of program files (tests)
  desktopExe?: string | null;       // override registry resolution (tests)
  watch?: boolean;                  // fs.watch on session folders (default true)
  pollMs?: number;                  // mtime poll safety net (default 12 s)
  /** enabled (default true): the source exists; live (default true): run `/usage`; live false = only the persisted last snapshot */
  cliUsage?: { enabled: boolean; live?: boolean; intervalMs?: number };
  verifySeats?: boolean;            // run `claude auth status` (default true)
  taskDays?: number;                // default 7
  taskCap?: number;                 // default 40
  /** profile rediscovery: every `idleMs` (default 60 s), every `pendingMs` (default 5 s) while an added profile is pending */
  profileScan?: { idleMs?: number; pendingMs?: number };
  /** how long the folder of a conversation may take to answer (tests) */
  folderAnswerMs?: number;
  /** how long it may take to find out whether the app will ask for a folder (tests) */
  folderQuestionMs?: number;
  /** the automatic continue in tests: another route than the build's, another program than the one that runs */
  autoContinue?: { route: ContinueRoute | null; program?: string; sleep?: (ms: number) => Promise<void> };
}

/** Extras the engine (and cli.ts) may use; not part of the shared contract. */
export interface ClaudeProviderExtras {
  ready(): Promise<void>;
  /** exit code of a finished claude_cli hand-off (null while running / unknown) */
  handoffExitCode(transferId: string): number | null;
  /** the engine passes the user's account names (id -> label) for the titles of windows AI-Shift opens */
  setAccountLabels(labels: Record<string, string>): void;
  /** open the copy of a task that this account lists */
  openTaskOf(accountId: string, taskId: string): Promise<void>;
  /** null = this build does not offer the automatic continue */
  autoContinue: ContinueSide | null;
  /** turn activity of a conversation over all its copies */
  turnActivity(cliSessionId: string): { open: boolean; lastTurnAt: number | null };
  /** a moment ago a message newer than `since` was written into the conversation, or by one of its agents */
  stillWriting(cliSessionId: string, since: number | null): boolean;
  debugInfo(): Record<string, unknown>;
}

interface FolderInfo {
  profile: ClaudeProfile;
  account: string;   // full uuid
  org: string;       // full uuid
  dir: string;
  newest: number;    // newest local_*.json mtime
  dirMtime: number;  // the folder's own mtime (orders folders of a profile without any session yet)
}

interface TaskMeta {
  profileId: string;
  sessionId: string;
  cwd: string | null;
  account: string;
}

interface AccountEntry {
  uuid: string;
  id: string;
  org: string | null;            // active org of the account
  profile: ClaudeProfile | null; // profile where it is the current account
  added: AddedProfile | null;    // the profile was created through account.add
}

interface SeatFile {
  version: 1;
  seats: Record<string, SeatStatus>; // by account8
}

const DAY = 24 * 3600_000;
const SEAT_RECHECK_MS = 30 * 60_000;
/** app-history samples count as fresh for 45 min (the app samples every 15 min while allowed) */
const HISTORY_FRESH_MS = 45 * 60_000;
const HISTORY_MISMATCH_POINTS = 15;
/** Remembered lifts of limit stops older than this are dropped (a 7-day window plus a day). */
const LIFT_KEEP_MS = 8 * 24 * 3600_000;
/** agent folders are only looked at for sessions active within this window */
const AGENT_RECENT_MS = 24 * 3600_000;
/** A move waits this long at most for the answer whether the app will ask for a folder; the transcript can be long, or on a slow disk. */
const FOLDER_QUESTION_MS = 15_000;

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'x';
}

function listDirs(p: string): string[] {
  try {
    return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

/** The automatic continue looks this often whether everything of it is still in place. */
const CONTINUE_CHECK_MS = 5 * 60_000;

function isUuid(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

export function createClaudeProvider(ctx: ProviderContext, opts: ClaudeProviderOptions = {}): Provider & ClaudeProviderExtras {
  const env = ctx.env;
  const home = env.USERPROFILE || env.HOME || '';
  const homeClaudeDir = opts.homeClaudeDir ?? path.join(home, '.claude');
  const rawProbe = opts.probe ?? execProbe;
  let probeCount = 0;
  const trust: ProgramTrust = opts.trust ?? ctx.trust ?? createTrust({ env });
  /** ends the running probes at stop(): nothing of AI-Shift works on a seat after AI-Shift has quit */
  const quitting = new AbortController();
  /** what runs on a seat right now, or is just being checked for that: deleting its sign-in ends the runs of that seat, stop() gives all of them a moment */
  const onSeat = new Map<AbortController, { dir: string; run: Promise<ProbeResult> }>();
  const probe: ProbeRunner = (file, args, o) => {
    const own = new AbortController();
    const run = runProbe(file, args, { ...o, signal: AbortSignal.any([quitting.signal, own.signal]) });
    const dir = o.env.CLAUDE_CONFIG_DIR;
    if (dir) {
      onSeat.set(own, { dir, run });
      void run.finally(() => onSeat.delete(own)).catch(() => {});
    }
    return run;
  };
  async function runProbe(file: string, args: string[], o: Parameters<ProbeRunner>[2] & { signal: AbortSignal }): Promise<ProbeResult> {
    const none = (stderr: string): ProbeResult => ({ code: null, stdout: '', stderr, timedOut: false, notRun: true });
    if (stopped) return none('quitting');
    if (file === regExe(env) || file === powershellExe(env)) return rawProbe(file, args, o);
    // checked again right before it runs: the file may have been replaced since it was found
    const program = await holdProgram(trust, file, 'claude');
    if (!program) return none('program not trusted');
    let run: Promise<ProbeResult>;
    try {
      if (stopped || o.signal.aborted) return none('ended');
      probeCount++;
      run = rawProbe(program.file, args, o); // not awaited: it has started, that is what it was held for
    } finally {
      program.release();
    }
    const r = await run;
    return o.signal.aborted ? none('ended') : r; // cut off by AI-Shift itself: what came out is no answer
  }
  const taskDays = opts.taskDays ?? 7;
  const taskCap = opts.taskCap ?? 40;
  const pollMs = Math.max(2000, opts.pollMs ?? 12_000);
  const seatsFile = path.join(ctx.dataDir, 'claude-seats.json');

  let profiles: ClaudeProfile[] = [];
  let folders: FolderInfo[] = [];
  /** `turnOpenAt` = what the record says; `info` has it only as long as it counts (openTurns.ts) */
  const sessionCache = new Map<string, { mtime: number; info: SessionInfo | null; turnOpenAt: number | null }>();
  const lookAtApp = createOpenTurns({ dataDir: ctx.dataDir, now: ctx.now, log: ctx.log });
  const historyCache = new Map<string, { mtime: number; samples: HistorySample[] }>();
  let accounts: AccountEntry[] = [];
  let snapshot: AccountState[] = [];
  let signature = '';
  const taskMeta = new Map<string, TaskMeta>();
  const taskMetaOf = new Map<string, TaskMeta>(); // `${accountId}|${taskId}`
  const locator = new TranscriptLocator(path.join(homeClaudeDir, 'projects'));
  const quotaCache = new QuotaTailCache();
  const resolver = new CliResolver(env, probe, trust, () => profiles.map((p) => p.dataDir));
  let desktopExe: string | null = opts.desktopExe === undefined ? null : opts.desktopExe;
  let desktopSource: string | null = opts.desktopExe ? 'option' : null;
  let desktopFamily: string | null = null;
  let desktopRefused: Refusal | null = null;
  let lastDesktopResolve = 0;
  /** the first search for the Claude app is over, whatever it found */
  let searched = opts.desktopExe !== undefined;
  let seatData: SeatFile = readJson<SeatFile>(seatsFile, { version: 1, seats: {} });
  if (!seatData || typeof seatData !== 'object' || !seatData.seats) seatData = { version: 1, seats: {} };
  delete (seatData as { default?: unknown }).default; // the default login is never a seat
  let added: AddedFile = loadAdded(ctx.dataDir);
  let duplicates = new Map<string, string>(); // added profile id (lower case) -> account uuid another profile already holds
  let accountLabels: Record<string, string> = {};
  let profileTimer: NodeJS.Timeout | null = null;
  const profileIdleMs = Math.max(1000, opts.profileScan?.idleMs ?? 60_000);
  const profilePendingMs = Math.max(200, opts.profileScan?.pendingMs ?? 5_000);
  const exitCodes = new Map<string, number | null>();
  const handles = new Map<string, LaunchHandle>();
  const watchers: fs.FSWatcher[] = [];
  let watchedDirs = new Set<string>();
  let pollTimer: NodeJS.Timeout | null = null;
  let scanTimer: NodeJS.Timeout | null = null;
  let seatPollTimer: NodeJS.Timeout | null = null;
  let lastSeatCheck = 0;
  /** accounts whose seat was not whole, or whose `auth status` gave no answer, and when such ones were last looked at */
  const notChecked = new Set<string>();
  let lastTryAgain = 0;
  /** how often in a row the `auth status` of an account took too long */
  const late = new Map<string, number>();
  let stopped = false;
  let readyResolve: () => void = () => {};
  const readyPromise = new Promise<void>((r) => { readyResolve = r; });

  const cliUsage = new CliUsagePoller({
    enabled: opts.cliUsage?.enabled ?? true,
    live: opts.cliUsage?.live ?? true,
    intervalMs: opts.cliUsage?.intervalMs,
    dataDir: ctx.dataDir,
    env,
    probe,
    now: ctx.now,
    log: ctx.log,
    resolveCli: () => {
      const c = resolver.get();
      return c ? { path: c.path, version: c.version } : null;
    },
    onUpdate: () => rebuild(),
    accept: (key, windows) => acceptUsage(key, windows),
    confirm: (key) => confirmSeat(key),
    prepare: (key) => { const acc = accountById(key); if (acc) syncSeatLinks(acc); return !!acc && !seatTrouble(acc); },
  });

  // ---- scanning ----------------------------------------------------------------------------

  function scanFolders(): void {
    const out: FolderInfo[] = [];
    const now = ctx.now();
    const minMtime = now - taskDays * DAY;
    for (const profile of profiles) {
      const root = path.join(profile.dataDir, 'claude-code-sessions');
      const app = lookAtApp(profile.dataDir);
      for (const account of listDirs(root)) {
        if (!isUuid(account)) continue;
        for (const org of listDirs(path.join(root, account))) {
          if (!isUuid(org)) continue;
          const dir = path.join(root, account, org);
          let newest = 0;
          let names: string[] = [];
          try { names = fs.readdirSync(dir); } catch { continue; }
          for (const n of names) {
            if (!n.startsWith('local_') || !n.endsWith('.json')) continue;
            const file = path.join(dir, n);
            let mtime = 0;
            try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
            if (mtime > newest) newest = mtime;
            if (mtime < minMtime) continue; // cannot hold recent activity
            const c = sessionCache.get(file);
            if (c && c.mtime === mtime) continue;
            app.written();
            let info = c?.info ?? null;
            let turnOpenAt = c?.turnOpenAt ?? null;
            try {
              info = parseSessionRecord(JSON.parse(fs.readFileSync(file, 'utf8')), mtime);
              turnOpenAt = info?.turnOpenAt ?? null;
            } catch { /* half written: what it said before */ }
            sessionCache.set(file, { mtime, info, turnOpenAt });
          }
          let dirMtime = 0;
          try { dirMtime = fs.statSync(dir).mtimeMs; } catch { /* gone */ }
          out.push({ profile, account, org, dir, newest, dirMtime });
        }
      }
      // asked at every scan: the app can end without a word in its records
      for (const [file, { mtime, info, turnOpenAt }] of sessionCache) {
        if (!info || turnOpenAt === null || !isInside(file, root)) continue;
        info.turnOpenAt = app.isOpen(turnOpenAt, () => Math.max(mtime, lastWriteOf(info))) ? turnOpenAt : null;
      }
    }
    folders = out;
  }

  /** When something was last written into the transcript of a conversation or into those of its agents; 0 = there is none. */
  function lastWriteOf(info: SessionInfo): number {
    const file = locator.find(info.cliSessionId, info.cwd);
    if (!file) return 0;
    let at = 0;
    try { at = fs.statSync(file).mtimeMs; } catch { /* gone */ }
    return Math.max(at, newestAgentWrite(file));
  }

  function historyFor(profile: ClaudeProfile): HistorySample[] {
    const file = path.join(profile.dataDir, 'plan-usage-history.json');
    let mtime = 0;
    try { mtime = fs.statSync(file).mtimeMs; } catch { return []; }
    const c = historyCache.get(file);
    if (c && c.mtime === mtime) return c.samples;
    let samples: HistorySample[] = [];
    try { samples = parsePlanUsageHistory(fs.readFileSync(file, 'utf8')); } catch { samples = c?.samples ?? []; }
    historyCache.set(file, { mtime, samples });
    return samples;
  }

  function addedRecord(profile: ClaudeProfile): AddedProfile | null {
    if (profile.original) return null;
    const k = profile.id.toLowerCase();
    return added.profiles.find((r) => r.id.toLowerCase() === k) ?? null;
  }

  /**
   * One account per profile = its current account (newest session activity; a profile without any
   * session yet: its newest account folder). Accounts are keyed by <account8>, so an account that two
   * profiles hold is claimed by ONE of them, deterministically and without depending on activity:
   * detected profiles first (main, then by id), then profiles added in AI-Shift, oldest
   * record first. An added profile whose account is already claimed stays a placeholder with
   * seat.detail `account.duplicate`; a detected one is skipped.
   */
  function computeAccounts(): AccountEntry[] {
    const out: AccountEntry[] = [];
    const dup = new Map<string, string>();
    const detected = profiles.filter((p) => !addedRecord(p));
    const own = profiles
      .filter((p) => !!addedRecord(p))
      .sort((a, b) => (addedRecord(a)!.createdAt - addedRecord(b)!.createdAt) || a.id.localeCompare(b.id));
    for (const profile of [...detected, ...own]) {
      let mine = folders.filter((f) => f.profile === profile && f.newest > 0);
      let key = (f: FolderInfo) => f.newest;
      if (!mine.length) {
        // signed in, no Code session yet: the account folder alone identifies the account
        mine = folders.filter((f) => f.profile === profile);
        key = (f: FolderInfo) => f.dirMtime;
      }
      if (!mine.length) continue;
      mine.sort((a, b) => key(b) - key(a) || a.account.localeCompare(b.account));
      const uuid = mine[0].account; // current account = newest activity
      const rec = addedRecord(profile);
      if (out.some((a) => a.uuid === uuid)) {
        if (rec) dup.set(rec.id.toLowerCase(), uuid);
        continue;
      }
      out.push({ uuid, id: `claude:${id8(uuid)}`, org: mine[0].org, profile, added: rec });
    }
    duplicates = dup;
    // remember which account an added profile got (informational, survives restarts with the record)
    let changed = false;
    for (const a of out) {
      if (a.added && a.added.account8 !== id8(a.uuid)) { a.added.account8 = id8(a.uuid); changed = true; }
    }
    if (changed) persistAdded();
    return out;
  }

  function persistAdded(): void {
    try { saveAdded(ctx.dataDir, added); } catch (err) { ctx.log('warn', 'could not save claude-added.json', errText(err)); }
  }

  /** Added records that have no real account yet (each shows as a pending placeholder). */
  function pendingRecords(): AddedProfile[] {
    return added.profiles.filter((r) => !accounts.some((a) => a.added === r));
  }

  function placeholderState(rec: AddedProfile): AccountState {
    const dupOf = duplicates.has(rec.id.toLowerCase());
    const detail = dupOf ? 'account.duplicate' : 'account.pending_claude';
    const label = addedLabel(rec.id);
    return {
      id: placeholderId(rec.id),
      provider: 'claude',
      label,
      defaultLabel: label,
      receiveMethod: null, // filled by the engine
      origin: 'added',
      pending: true,
      removable: true,
      plan: null,
      health: 'unknown',
      blockedUntil: null,
      usage: { windows: [], source: 'none', dataAt: null, stale: false, note: detail },
      surfaces: [
        { kind: 'claude_desktop', ready: false, detail: 'account.pending_claude' },
        { kind: 'claude_cli', ready: false, detail: 'surface.no_seat' },
      ],
      seat: { connected: false, detail },
      tasks: [],
    };
  }

  function recordForPlaceholder(accountId: string): AddedProfile | null {
    return pendingRecords().find((r) => placeholderId(r.id) === accountId) ?? null;
  }

  function sessionsOf(account: string): Array<{ info: SessionInfo; profile: ClaudeProfile }> {
    const out = new Map<string, { info: SessionInfo; profile: ClaudeProfile }>();
    for (const f of folders) {
      if (f.account !== account) continue;
      for (const [file, c] of sessionCache) {
        if (!c.info || path.dirname(file) !== f.dir) continue;
        const prev = out.get(c.info.cliSessionId);
        if (!prev || c.info.lastActivityAt > prev.info.lastActivityAt) out.set(c.info.cliSessionId, { info: c.info, profile: f.profile });
      }
    }
    return [...out.values()];
  }

  function limitResetsAt(info: SessionInfo, message: string, at: number): { resetsAt: number | null; rateLimitType: string | null } {
    const tp = locator.find(info.cliSessionId, info.cwd);
    if (tp) {
      const q = quotaCache.get(tp);
      if (q && q.resetsAt !== null && (q.at === null || Math.abs(q.at - at) < 15 * 60_000 || q.text === message)) {
        return { resetsAt: q.resetsAt, rateLimitType: q.rateLimitType };
      }
    }
    return { resetsAt: parseResetTime(message, at), rateLimitType: null };
  }

  const limitTypes = new Map<string, string | null>(); // taskId -> rateLimitType from the transcript

  /**
   * After a desktop hand-over the same conversation id is listed under two accounts (the
   * original record stays in the source profile, the app writes `local_<cliSessionId>.json` in the
   * target) while the transcript is ONE shared file. Per id held by more than one account: the account
   * whose own record is the live one (`turnOpenAt` present, else the newest `lastActivityAt`).
   */
  function liveOwners(all: Map<string, Array<{ info: SessionInfo; profile: ClaudeProfile }>>): Map<string, string> {
    const best = new Map<string, { uuid: string; open: boolean; at: number; n: number }>();
    for (const [uuid, list] of all) {
      for (const { info } of list) {
        const open = info.turnOpenAt !== null;
        const prev = best.get(info.cliSessionId);
        if (!prev) { best.set(info.cliSessionId, { uuid, open, at: info.lastActivityAt, n: 1 }); continue; }
        prev.n++;
        if ((open && !prev.open) || (open === prev.open && info.lastActivityAt > prev.at)) Object.assign(prev, { uuid, open, at: info.lastActivityAt });
      }
    }
    const out = new Map<string, string>();
    for (const [id, b] of best) if (b.n > 1) out.set(id, b.uuid);
    return out;
  }

  function buildTasks(acc: AccountEntry, sessions: Array<{ info: SessionInfo; profile: ClaudeProfile }>, owners: Map<string, string>): TaskState[] {
    const now = ctx.now();
    const recent = sessions
      .filter((s) => !s.info.archived && s.info.lastActivityAt >= now - taskDays * DAY)
      .sort((a, b) => b.info.lastActivityAt - a.info.lastActivityAt)
      .slice(0, taskCap);
    const tasks: TaskState[] = [];
    for (const { info, profile } of recent) {
      const st = detectStatus(info);
      // the shared transcript (and its agent files) only speaks for the live copy; the other
      // account's copy keeps its record-based status
      const owner = owners.get(info.cliSessionId);
      if (st.status === 'idle' && (owner === undefined || owner === acc.uuid)) {
        // turnOpenAt is not always written (e.g. a turn started by a background notification):
        // a transcript written within the last 90 s also means running (one stat, no read)
        const tp = locator.find(info.cliSessionId, info.cwd);
        if (tp) {
          let mt = 0;
          try { mt = fs.statSync(tp).mtimeMs; } catch { /* gone */ }
          if (mt && now - mt <= TRANSCRIPT_ACTIVE_MS) st.status = 'running';
          // a background agent of this session wrote recently (only for recently active sessions)
          else if (Math.max(mt, info.lastActivityAt) >= now - AGENT_RECENT_MS && now - newestAgentWrite(tp) <= AGENT_ACTIVE_MS) st.status = 'running';
        }
      }
      let limit: TaskState['limit'] = null;
      if (st.limit) {
        const r = limitResetsAt(info, st.limit.message, st.limit.at);
        limitTypes.set(info.cliSessionId, r.rateLimitType);
        limit = { message: st.limit.message, kind: st.limit.kind === 'model' && st.limit.model ? `model:${st.limit.model}` : st.limit.kind, at: st.limit.at, resetsAt: r.resetsAt };
      }
      const meta: TaskMeta = { profileId: profile.id, sessionId: info.sessionId, cwd: info.cwd, account: acc.uuid };
      taskMeta.set(info.cliSessionId, meta);
      taskMetaOf.set(`${acc.id}|${info.cliSessionId}`, meta); // per (account, task)
      tasks.push({
        id: info.cliSessionId,
        accountId: acc.id,
        title: info.title || (info.cwd ? path.basename(info.cwd) : info.cliSessionId.slice(0, 8)),
        cwd: info.cwd,
        model: info.model,
        permissionMode: info.permissionMode,
        lastActivityAt: info.lastActivityAt,
        status: st.status,
        limit,
        transfer: null,
      });
    }
    return tasks;
  }

  // ---- seats -------------------------------------------------------------------------------
  // Every account has its own seat <dataDir>\seats\claude-<account8>. The default ~/.claude login is
  // never used: with two desktop profiles ~/.claude.json is shared and rewritten by Code sessions of
  // BOTH instances, so the identity `auth status` prints there may not match the numbers `/usage`
  // returns (the two may belong to different accounts).
  // Inside a seat dir the CLI keeps its own private .claude.json, so `auth status` is reliable there.

  function seatOf(acc: AccountEntry): { configDir: string; status: SeatStatus | null } {
    return { configDir: seatDirFor(ctx.dataDir, acc.uuid), status: seatData.seats[id8(acc.uuid)] ?? null };
  }

  /** Newest app-history sample for the account's org, if at most HISTORY_FRESH_MS old. */
  function freshHistory(acc: AccountEntry): HistorySample | null {
    if (!acc.profile) return null;
    const smp = newestSample(historyFor(acc.profile), acc.org);
    return smp && ctx.now() - smp.t <= HISTORY_FRESH_MS ? smp : null;
  }

  /**
   * Second identity guard: a seat whose weekly percent is far from the app's own fresh figure is another account.
   * true = they are close, false = too far apart, null = there is nothing to compare. That is also so when a week ended
   * between the two: the same account has 80 % before that moment and 1 % after it.
   */
  function fitsHistory(acc: AccountEntry, windows: UsageWindow[]): boolean | null {
    const h = freshHistory(acc);
    const w = windows.find((x) => x.id === 'seven_day');
    if (!h || h.sd === null || !w || w.usedPercent === null) return null;
    if (w.resetsAt !== null && (h.t >= w.resetsAt || h.t < w.resetsAt - 7 * DAY)) return null;
    return Math.abs(w.usedPercent - h.sd) <= HISTORY_MISMATCH_POINTS;
  }

  /**
   * Seats that gave a reading that did not fit. They are still asked, but nothing of them is shown until a reading does
   * fit: one that failed, or that there is nothing to compare with, does not clear them.
   */
  const strangers = new Set<string>();

  function orgMatches(acc: AccountEntry): boolean {
    const st = seatOf(acc).status;
    return !!(st && st.loggedIn && acc.org && st.orgId8 === id8(acc.org));
  }

  function seatConnected(acc: AccountEntry): boolean {
    if (!orgMatches(acc) || strangers.has(acc.id)) return false;
    const cu = cliUsage.get(acc.id);
    return !(cu && cu.windows.length && fitsHistory(acc, cu.windows) === false);
  }

  function seatState(acc: AccountEntry): AccountState['seat'] {
    const st = seatOf(acc).status;
    if (!st) return { connected: false, detail: null };
    if (!st.loggedIn) return { connected: false, detail: st.error ?? 'seat.not_signed_in' };
    if (!orgMatches(acc)) return { connected: false, detail: 'seat.wrong_account' };
    if (!seatConnected(acc)) return { connected: false, detail: 'seat.wrong_account' };
    return { connected: true, detail: 'seat.connected' };
  }

  function anySeatDir(): boolean {
    return accounts.some((a) => fs.existsSync(seatDirFor(ctx.dataDir, a.uuid)));
  }

  const dryRun = DEV && env.SHIFT_DRY_RUN === '1';
  /** The seat folder must be a plain one that really lies in the data folder: asked before anything is written there or signed in. */
  const checkDir = (dir: string, log: ProviderContext['log'] = ctx.log): void => requireSeatFolder(ctx.dataDir, dir, [homeClaudeDir], log);
  const named = namedFolder(env.CLAUDE_CONFIG_DIR);
  /**
   * The user's Claude folder is another one than ~/.claude (seatGate.ts). Nothing runs on a seat then. So nothing is
   * made in ~/.claude for one either, and nothing is asked about its settings.
   */
  const moved = (): boolean => movedAway(named, homeClaudeDir, ctx.dataDir);
  /** `ensureSharedBrain` for one seat; the log says what it made in the user's Claude folder (nothing in a dry run). */
  function linkSeat(dir: string, make: MakeFolders): LinkReport {
    checkDir(dir, make === 'all' ? ctx.log : () => {}); // the checks look every minute: `syncSeatLinks` and `seatTrouble` log what changed
    const rep = ensureSharedBrain(dir, homeClaudeDir, ctx.now(), dryRun || moved() ? 'none' : make);
    if (rep.made.length) ctx.log('info', 'empty folders made in the Claude folder, for the links of a seat', { folders: rep.made });
    return rep;
  }

  /** The last conflict or error logged per account, so a lasting one is not repeated every 10 min. */
  const linkTrouble = new Map<string, string>();

  /**
   * Repair the shared-settings links of a seat at engine start and before each periodic seat check: with that
   * only at a sign-in or a terminal hand-off a seat could keep old copies. Only a seat dir that exists: an
   * account that was never connected gets none. Never throws, so one bad seat stops neither the others nor the
   * start. Logs one line per seat at start, later only what changed. SHIFT_DRY_RUN=1 writes nothing.
   * A Claude session running in the seat is not detected: the engine has no reliable signal for one.
   */
  function syncSeatLinks(acc: AccountEntry, atStart = false): void {
    const dir = seatDirFor(ctx.dataDir, acc.uuid);
    if (!fs.existsSync(dir)) return;
    if (dryRun) {
      if (atStart) ctx.log('info', 'launcher dry run: seat links', { seat: acc.id });
      return;
    }
    let trouble = '';
    try {
      const { created, fixed, conflicts } = linkSeat(dir, 'inside');
      trouble = conflicts.join();
      if (atStart || created.length || fixed.length || (trouble && trouble !== linkTrouble.get(acc.id))) {
        ctx.log(trouble ? 'warn' : 'info', trouble ? 'seat links incomplete' : 'seat links', { seat: acc.id, created, fixed, conflicts });
      }
    } catch (err) {
      trouble = errText(err);
      if (atStart || trouble !== linkTrouble.get(acc.id)) ctx.log('warn', 'seat links check failed', { seat: acc.id, error: trouble });
    }
    linkTrouble.set(acc.id, trouble);
  }

  /** the last answer of `seatTrouble` per account, as it is in the log */
  const troubleLogged = new Map<string, string>();
  /**
   * Why nothing may run on the account's seat right now, as a text key: its sign-in is being deleted, or it is not
   * whole (seatGate.ts); null = it may. Asked right before every start on a seat. One that is not whole is looked at
   * again soon (`verifySeats`).
   */
  function seatTrouble(acc: AccountEntry): string | null {
    if (disconnecting.has(acc.id)) return 'account.disconnect_in_use';
    const p = seatProblem(ctx.dataDir, seatDirFor(ctx.dataDir, acc.uuid), homeClaudeDir, named);
    if (p) notChecked.add(acc.id);
    const line = p ? `${p.what}: ${p.detail}` : '';
    if (line !== (troubleLogged.get(acc.id) ?? '')) {
      troubleLogged.set(acc.id, line);
      ctx.log(p ? 'warn' : 'info', p ? 'seat not whole: nothing runs on it' : 'seat whole again', { seat: acc.id, ...p });
    }
    return p && `surface.cli_${p.what}`;
  }

  /** The settings in this seat folder, for the question to the user (seatSettings.ts). A dry run writes nothing there, so it asks nothing. */
  const settingsIn = (dir: string): SettingsState | null => (dryRun || moved() || !fs.existsSync(dir) ? null : settingsState(dir, homeClaudeDir));

  /**
   * What the user should know about the settings in this account's folder. A main file that changed is put there
   * right away, not only at the next check; while that fails, `verifySeats` tries again. Only for an account that is
   * signed in: nothing runs on another one, and a sign-in puts them there first. Not while the sign-in is being
   * deleted: that can take a moment, and nothing may be made in its folder meanwhile.
   */
  function seatSettings(acc: AccountEntry): SettingsState | null {
    if (!pollTimer || disconnecting.has(acc.id) || !seatConnected(acc)) return null; // (without the timer: start() has not looked at the seats yet)
    const dir = seatDirFor(ctx.dataDir, acc.uuid);
    const s = settingsIn(dir);
    if (s?.state !== 'missing' || notChecked.has(acc.id)) return s;
    syncSeatLinks(acc);
    return settingsIn(dir);
  }

  /**
   * More than `seatTrouble` asks: a conversation does not go to the account while the user has not said which settings
   * count there, and the account lacks something that the main ones say (`waitsForAnswer`); nor while Claude Code cannot
   * read the settings that count there (`settingsBroken`).
   */
  function moveTrouble(acc: AccountEntry): string | null {
    const dir = seatDirFor(ctx.dataDir, acc.uuid);
    const trouble = seatTrouble(acc);
    if (trouble) return trouble;
    if (waitsForAnswer(settingsIn(dir), dir, homeClaudeDir)) return 'surface.cli_settings_choice';
    return settingsBroken(dir) ? 'surface.cli_settings_broken' : null;
  }

  async function chooseSeatSettings(accountId: string, use: 'main' | 'own'): Promise<void> {
    const acc = accountById(accountId);
    if (!acc) throw new Error('transfer.unknown_account');
    if (disconnecting.has(acc.id)) throw new Error('account.disconnect_in_use');
    const dir = seatDirFor(ctx.dataDir, acc.uuid);
    checkDir(dir);
    try {
      if (settingsIn(dir)) chooseSettings(dir, homeClaudeDir, use, ctx.now());
    } catch (err) {
      ctx.log('warn', 'the settings of a seat could not be changed', { seat: acc.id, use, error: errText(err) });
      throw new Error('seat.settings_failed');
    } finally {
      rebuild();
    }
  }

  /**
   * Sign-in terminals opened for a seat that is already connected ("sign in again", e.g. after a
   * plan upgrade), by account8. `open` = how many still run. The seat keeps its status and numbers until the
   * new sign-in shows; the entry goes with the first readable check after the last terminal closed.
   */
  const repeatSignIns = new Map<string, { open: number }>();

  /**
   * One seat's `auth status`. During a repeat sign-in a signed-in status is not replaced by "nobody is signed
   * in" (the CLI may be between the old and the new login) or by a check that failed; once the terminal
   * closed, a readable answer counts whatever it says. A check that could not run, or took too long, says nothing:
   * it is asked again soon (`verifySeats`), and `lateNote` says when the user sees that. false = the last status
   * was kept.
   */
  async function checkSeat(acc: AccountEntry, cliPath: string): Promise<boolean> {
    const key = id8(acc.uuid);
    const dir = seatDirFor(ctx.dataDir, acc.uuid);
    const closed = repeatSignIns.get(key)?.open === 0; // before the check: its answer may be older than the close
    const st = seatTrouble(acc) ? 'not_run' : await verifySeat(probe, cliPath, env, dir, ctx.now());
    if (stopped || disconnecting.has(acc.id) || !fs.existsSync(dir)) return false; // AI-Shift quits, or the sign-in was deleted meanwhile
    if (typeof st === 'string') {
      notChecked.add(acc.id);
      if (st === 'timeout') late.set(acc.id, (late.get(acc.id) ?? 0) + 1);
      return false;
    }
    notChecked.delete(acc.id);
    late.delete(acc.id);
    const repeat = repeatSignIns.get(key);
    if (repeat && !st.loggedIn && (!closed || st.error) && seatData.seats[key]?.loggedIn) return false;
    seatData.seats[key] = st;
    if (closed && repeat?.open === 0) repeatSignIns.delete(key);
    return true;
  }

  /**
   * Whose numbers did this `/usage` run read? During a repeat sign-in the stored status can be up to
   * 10 s older than the login, so the seat is checked again and `acceptUsage` judges the fresh answer.
   */
  async function confirmSeat(key: string): Promise<boolean> {
    const acc = accounts.find((a) => a.id === key);
    if (!acc || !repeatSignIns.has(id8(acc.uuid))) return true;
    const cli = resolver.get();
    return cli ? checkSeat(acc, cli.path) : false;
  }

  /** Accounts whose sign-in is being deleted right now: nothing is started on their seat. */
  const disconnecting = new Set<string>();

  async function verifySeats(force = false): Promise<void> {
    if (opts.verifySeats === false) return;
    if (!anySeatDir()) return; // no seat: no CLI process at all
    const cli = await resolver.forStart();
    if (!cli) return;
    const now = ctx.now();
    const all = force || now - lastSeatCheck >= SEAT_RECHECK_MS;
    if (!all && (!notChecked.size || now - lastTryAgain < TRY_AGAIN_MS)) return;
    if (all) lastSeatCheck = now;
    lastTryAgain = now;
    for (const acc of all ? accounts : accounts.filter((a) => notChecked.has(a.id))) {
      if (disconnecting.has(acc.id) || !fs.existsSync(seatDirFor(ctx.dataDir, acc.uuid))) continue;
      if (!force || notChecked.has(acc.id)) syncSeatLinks(acc); // also for a seat the `/usage` poll leaves out (not signed in)
      await checkSeat(acc, cli.path);
      if (stopped) return;
    }
    try { writeJsonAtomic(seatsFile, seatData); } catch (err) { ctx.log('warn', 'could not save seat state', errText(err)); }
    rebuild();
  }

  /** Also the ones that the second guard holds back: only another reading can show that it was wrong. */
  function usageSeats(): CliUsageSeat[] {
    return accounts.filter((a) => orgMatches(a) && !disconnecting.has(a.id)).map((a) => ({ key: a.id, configDir: seatOf(a).configDir }));
  }

  /** Called by the poller before it shows / persists a run: the numbers must belong to this account. */
  function acceptUsage(key: string, windows: UsageWindow[]): boolean {
    const acc = accounts.find((a) => a.id === key);
    if (!acc || !orgMatches(acc)) return false;
    const fits = fitsHistory(acc, windows) ?? !strangers.has(key);
    if (fits) strangers.delete(key);
    else strangers.add(key);
    return fits;
  }

  // ---- usage -------------------------------------------------------------------------------

  function limitWindow(task: TaskState, now: number): UsageWindow | null {
    const l = task.limit;
    if (!l || task.status !== 'limit_stopped') return null;
    const until = l.resetsAt;
    if (until !== null && until <= now) return null;
    if (until === null && now - l.at > 60 * 60_000) return null; // unknown reset: assume blocked for 1 h only
    const rlt = limitTypes.get(task.id) ?? null;
    let id = 'limit';
    let kind: WindowKind = 'other';
    let model: string | null = null;
    let minutes: number | null = null;
    if (rlt === 'five_hour' || l.kind === 'session') { id = 'five_hour'; kind = 'session'; minutes = 300; }
    else if (rlt === 'seven_day' || l.kind === 'weekly') { id = 'seven_day'; kind = 'weekly'; minutes = 10080; }
    else if (l.kind && l.kind.startsWith('model:')) { model = l.kind.slice(6); id = `seven_day_${slug(model)}`; kind = 'weekly_model'; minutes = 10080; }
    else if (l.kind === 'spend') { id = 'spend'; kind = 'other'; }
    return { id, kind, model, windowMinutes: minutes, usedPercent: 100, resetsAt: until, exhausted: true };
  }

  /**
   * Lifted limit stops, `<task id>@<limit.at>` -> dataAt of the reading that lifted it, persisted in
   * `<dataDir>\claude-limit-lifts.json` so a lift survives a restart, a stale or restored reading and a reading
   * discarded by the identity guard (else the old stop would block again and the rules could start a move for
   * it inside freshnessMin). Undone only by a LATER fresh reading that shows the window full again; a newer
   * stop has another key. Entries of stops older than LIFT_KEEP_MS are dropped at load.
   */
  const liftsFile = path.join(ctx.dataDir, 'claude-limit-lifts.json');
  let lifts: Map<string, number> | null = null;
  /** Stops already logged as "kept: reading not clean" (once per stop). */
  const keptLogged = new Set<string>();
  function liftMap(): Map<string, number> {
    if (lifts) return lifts;
    lifts = new Map();
    const f = readJson<{ lifts?: Record<string, unknown> }>(liftsFile, {});
    const now = ctx.now();
    let dropped = false;
    for (const [k, v] of Object.entries(f.lifts && typeof f.lifts === 'object' ? f.lifts : {})) {
      const at = Number(k.slice(k.lastIndexOf('@') + 1));
      // keys are `<account>|<task>@<stop>`; a key of another shape, a corrupt value or an old stop is dropped
      if (!k.includes('|') || typeof v !== 'number' || !Number.isFinite(v) || !Number.isFinite(at) || now - at > LIFT_KEEP_MS) { dropped = true; continue; }
      lifts.set(k, v);
    }
    if (dropped) saveLifts();
    return lifts;
  }
  function saveLifts(): void {
    try { writeJsonAtomic(liftsFile, { version: 1, lifts: Object.fromEntries(lifts ?? []) }); } catch (err) { ctx.log('warn', 'could not save limit lifts', errText(err)); }
  }

  function buildUsage(acc: AccountEntry, tasks: TaskState[]): UsageSnapshot {
    const now = ctx.now();
    let windows: UsageWindow[] = [];
    let source: UsageSnapshot['source'] = 'none';
    let dataAt: number | null = null;
    let stale = false;
    let note: string | null = null;
    const connected = seatConnected(acc);

    // Layers: verified seat cli_usage > desktop_history (the app's own weekly all-models percent of
    // this org: `sd` matched the app's usage card) > nothing. limit_event overrides below.
    const cu = connected ? cliUsage.get(acc.id) : null;
    const hist = acc.profile ? newestSample(historyFor(acc.profile), acc.org) : null;
    if (cu && cu.dataAt !== null && cu.windows.length) {
      windows = cu.windows.filter((w) => w.resetsAt === null || w.resetsAt > now).map((w) => ({ ...w }));
      source = 'cli_usage';
      dataAt = cu.dataAt;
      stale = cu.restored || now - cu.dataAt > 2.5 * cliUsage.intervalMs;
      if (stale) note = 'usage.last_known';
    } else if (hist) {
      windows = [historyWindow(hist)];
      source = 'desktop_history';
      dataAt = hist.t;
      stale = now - hist.t > HISTORY_FRESH_MS;
      note = 'usage.from_app';
    } else if (!connected) {
      note = 'usage.needs_seat';
    } else {
      note = cliUsage.disabledReason() ? 'usage.unavailable' : 'usage.loading';
    }

    // limit_event overlay: a fresh limit stop means exhausted until its reset, whatever the percent says.
    // Unless a fresh verified /usage reading taken after the stop shows that window lifted (the
    // plan was renewed): then the stop is marked `supersededAt` and blocks nothing (else it would block until
    // the stopped chats run again). A newer stop has a newer limit.at and blocks again.
    const fresh: FreshUsage | null = source === 'cli_usage' && !stale && cu && cu.dataAt !== null
      ? { windows: cu.windows, dataAt: cu.dataAt, startedAt: cu.dataStartedAt ?? null, complete: cu.complete === true }
      : null;
    let overlay = false;
    let limitAt = 0;
    for (const t of tasks) {
      const lw = limitWindow(t, now);
      if (!lw) continue;
      // a lift is remembered (see liftMap) until a later fresh reading shows the window full again;
      // the account is part of the key (the same conversation can be listed under two accounts)
      const k = `${acc.id}|${t.id}@${t.limit!.at}`;
      const lifted = liftMap().get(k);
      if (lifted !== undefined && fresh && fresh.dataAt > lifted && limitReexhausted(lw, fresh, now)) {
        liftMap().delete(k);
        saveLifts();
        ctx.log('info', 'limit stop lift undone: the window is full again', { account: acc.id, task: t.id.slice(0, 8), window: lw.id, limitAt: t.limit!.at, dataAt: fresh.dataAt });
      } else if (lifted !== undefined) {
        t.limit = { ...t.limit!, supersededAt: lifted };
        continue;
      } else if (fresh && limitSuperseded(lw, t.limit!.at, fresh, now)) {
        liftMap().set(k, fresh.dataAt);
        saveLifts();
        t.limit = { ...t.limit!, supersededAt: fresh.dataAt };
        // once per lift: the next rebuild finds it in the map
        ctx.log('info', 'limit stop superseded by fresh usage', { account: acc.id, task: t.id.slice(0, 8), window: lw.id, limitAt: t.limit.at, dataAt: fresh.dataAt });
        continue;
      } else if (fresh && !fresh.complete && !keptLogged.has(k) && limitSuperseded(lw, t.limit!.at, { ...fresh, complete: true }, now)) {
        // kept ONLY because the reading was not clean ("renewed but still blocked"): once per stop
        keptLogged.add(k);
        ctx.log('info', 'limit stop kept: reading not clean', { account: acc.id, task: t.id.slice(0, 8), window: lw.id, limitAt: t.limit!.at, dataAt: fresh.dataAt });
      }
      overlay = true;
      limitAt = Math.max(limitAt, t.limit!.at);
      const same = windows.find((w) => w.id === lw.id);
      if (same) {
        same.exhausted = true;
        same.usedPercent = 100;
        if (lw.resetsAt !== null && (same.resetsAt === null || same.resetsAt < lw.resetsAt)) same.resetsAt = lw.resetsAt;
      } else {
        windows.push(lw);
      }
    }
    if (overlay && source === 'none') { source = 'limit_event'; dataAt = limitAt; stale = false; }
    return { windows, source, dataAt, stale, note };
  }

  function surfaces(acc: AccountEntry): Surface[] {
    const cli = resolver.get();
    const desk: Surface = acc.profile
      // the exe is required for every profile. The registered `claude://` handler is not
      // usable from outside the Claude container (no shell\open\command there).
      ? { kind: 'claude_desktop', ready: !!desktopExe, detail: desktopExe ? acc.profile.id : noDesktop() }
      : { kind: 'claude_desktop', ready: false, detail: 'surface.no_profile' };
    const connected = seatConnected(acc);
    const trouble = cli && connected && !disconnecting.has(acc.id) ? moveTrouble(acc) : null;
    const cliS: Surface = !cli
      ? { kind: 'claude_cli', ready: false, detail: noCli() }
      : connected
        ? { kind: 'claude_cli', ready: !trouble, detail: trouble ?? cli.version }
        : { kind: 'claude_cli', ready: false, detail: 'surface.no_seat' };
    return [desk, cliS];
  }

  function defaultLabelOf(acc: AccountEntry): string {
    return acc.profile ? (acc.profile.original ? 'Claude' : `Claude · ${acc.profile.id}`) : `Claude ${id8(acc.uuid)}`;
  }

  /** The name the user gave the account (via the engine), else its default name. */
  function displayLabel(acc: AccountEntry): string {
    return accountLabels[acc.id] || defaultLabelOf(acc);
  }

  function rebuild(): void {
    if (stopped) return;
    accounts = computeAccounts();
    cliUsage.setSeats(usageSeats());
    const now = ctx.now();
    const all = new Map(accounts.map((acc) => [acc.uuid, sessionsOf(acc.uuid)]));
    const owners = liveOwners(all);
    const next: AccountState[] = accounts.map((acc) => {
      const tasks = buildTasks(acc, all.get(acc.uuid) ?? [], owners);
      const usage = buildUsage(acc, tasks);
      const exhausted = usage.windows.filter((w) => w.exhausted && (w.resetsAt === null || w.resetsAt > now));
      const seat = { ...seatState(acc), ...lateNote(late.get(acc.id) ?? 0) };
      const label = defaultLabelOf(acc);
      const settings = seatSettings(acc); // before `surfaces`: it can put them there
      const st: AccountState = {
        id: acc.id,
        provider: 'claude',
        label,
        defaultLabel: label,
        receiveMethod: null, // filled by the engine
        origin: acc.added ? 'added' : 'detected',
        pending: false,
        removable: false,
        plan: seat.connected ? planLabel(seatOf(acc).status) : null,
        health: exhausted.length ? 'exhausted' : 'unknown', // the engine derives the final value
        blockedUntil: null,
        usage,
        surfaces: surfaces(acc),
        seat,
        tasks,
        disconnectable: fs.existsSync(seatDirFor(ctx.dataDir, acc.uuid)),
      };
      if (acc.added) st.replaces = placeholderId(acc.added.id);
      if (settings) st.seatSettings = settings;
      return st;
    });
    for (const rec of pendingRecords().sort((a, b) => a.createdAt - b.createdAt)) next.push(placeholderState(rec));
    const sig = JSON.stringify(next) + found();
    snapshot = next;
    if (sig !== signature) {
      signature = sig;
      ctx.onChange();
    }
  }

  function found(): ProgramFound {
    if (accounts.length || pendingRecords().length) return 'ok';
    if (desktopExe) return 'no_code'; // the app is there; its Code tab made no session folder yet
    if (!searched) return 'looking';
    return desktopRefused === 'unreadable' ? 'unreadable' : desktopRefused ? 'refused' : 'missing';
  }

  function scan(): void {
    if (stopped) return;
    try {
      scanFolders();
      rebuild();
      if (opts.watch !== false) syncWatchers();
    } catch (err) {
      ctx.log('error', 'claude scan failed', errText(err));
    }
  }

  function scheduleScan(delay = 300): void {
    if (stopped || scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scan();
    }, delay);
    scanTimer.unref?.();
  }

  function syncWatchers(): void {
    // watch the session folders of every account (a handful of folders), never the transcripts
    const want = new Set(folders.map((f) => f.dir));
    const same = want.size === watchedDirs.size && [...want].every((d) => watchedDirs.has(d));
    if (same) return;
    for (const w of watchers.splice(0)) try { w.close(); } catch { /* ignore */ }
    for (const dir of want) {
      try {
        const w = fs.watch(dir, { persistent: false }, () => scheduleScan());
        w.on('error', () => { /* the poll covers it */ });
        watchers.push(w);
      } catch { /* the poll covers it */ }
    }
    watchedDirs = want;
  }

  /** Works outside the Claude container too (see desktop.ts). `fresh` skips the cache file. */
  async function resolveDesktopExe(fresh = false): Promise<void> {
    if (opts.desktopExe !== undefined) return;
    lastDesktopResolve = ctx.now();
    const before = desktopExe;
    try {
      const r = await resolveDesktop({ probe, trust, env, dataDir: ctx.dataDir, skipCache: fresh });
      if (stopped) return;
      desktopExe = r.exe;
      desktopSource = r.source;
      desktopFamily = r.packageFamily;
      desktopRefused = r.refused;
    } catch (err) {
      ctx.log('warn', 'desktop exe resolution failed', errText(err));
    }
    searched = true;
    if (before !== desktopExe) rebuild();
  }

  /** Why there is no Claude app, or no Claude Code, to start: it was not found, or found and refused (../trust.ts). */
  const noDesktop = (notFound = 'surface.no_desktop'): string => (desktopRefused ? `surface.desktop_${desktopRefused}` : notFound);
  const noCli = (): string => (resolver.refused ? `surface.cli_${resolver.refused}` : 'surface.no_cli');

  /** Before every use: an exe that vanished (the app updated and moved) or was replaced is resolved again. */
  async function ensureDesktopExe(): Promise<void> {
    if (opts.desktopExe !== undefined) return;
    if (desktopExe && fs.existsSync(desktopExe) && await trust(desktopExe, 'claude')) return;
    await resolveDesktopExe(true);
  }

  // ---- actions -----------------------------------------------------------------------------

  async function runDesktop(spec: LaunchSpec | null, stillOk?: () => boolean): Promise<boolean> {
    if (!spec) return false;
    await ctx.launcher.launch(spec, stillOk);
    return true;
  }

  function accountById(id: string): AccountEntry | null {
    return accounts.find((a) => a.id === id) ?? null;
  }

  // ---- the automatic continue (autoContinue/) ------------------------------------------------

  /** Every account's record of a conversation, as the files say it now. */
  function copiesOf(cliSessionId: string): Copy[] {
    scanFolders();
    const accountOf = new Map(folders.map((f) => [f.dir, f.account.toLowerCase()]));
    return [...sessionCache].flatMap(([file, { info }]) => {
      const account = accountOf.get(path.dirname(file));
      return account && info?.cliSessionId.toLowerCase() === cliSessionId ? [{ account, info }] : [];
    });
  }

  /** The Claude Code that this profile's app starts new conversations with. */
  const newestIn = (p: ClaudeProfile): string | null => bundledClis([p.dataDir]).map((c) => c.version).sort(compareVersions).at(-1) ?? null;

  function makeAutoContinue(route: ContinueRoute): AutoContinue {
    const transcripts = new TranscriptLocator(path.join(opts.homeClaudeDir ?? claudeFolder(env, ctx.dataDir), 'projects'));
    const terminal = new CliResolver(env, probe, trust, () => []);
    const transcript = (id: string): string | null => transcripts.find(id, copiesOf(id)[0]?.info.cwd ?? null);
    return createAutoContinue({
      route,
      dataDir: ctx.dataDir,
      env,
      now: ctx.now,
      log: ctx.log,
      onChange: ctx.onChange,
      probe,
      program: opts.autoContinue?.program ?? process.execPath,
      sleep: opts.autoContinue?.sleep,
      copies: copiesOf,
      transcript,
      turnActivity,
      stillWriting: (id, since) => {
        const file = transcript(id);
        return file !== null && writtenLately(file, since, ctx.now());
      },
      appVersion: (account) => {
        const p = accounts.find((a) => a.uuid.toLowerCase() === account)?.profile;
        return p ? newestIn(p) : null;
      },
      versions: async () => {
        if (route === 'S') await terminal.refresh();
        return { apps: profiles.flatMap((p) => newestIn(p) ?? []), terminal: [...terminal.versionCache.values()].flatMap((c) => c.version ?? []) };
      },
    });
  }

  const continueRoute = opts.autoContinue ? opts.autoContinue.route : CONTINUE_ROUTE;
  const autoContinue = continueRoute && makeAutoContinue(continueRoute);
  let lastContinueCheck = 0;

  /** The ids of a conversation in an account, as the hooks name them. */
  const hookIds = (accountId: string, taskId: string): [session: string, account: string] => [taskId.toLowerCase(), accountById(accountId)?.uuid.toLowerCase() ?? ''];

  /** What the engine's moves use of it (../continueFlow.ts). */
  const continueSide: ContinueSide | null = autoContinue && {
    ...autoContinue,
    ringOf: (accountId, taskId) => autoContinue.ringOf(...hookIds(accountId, taskId)),
    drop: (accountId, taskId) => autoContinue.drop(...hookIds(accountId, taskId)),
    async startAgain(accountId, taskId, how): Promise<WakeResult> {
      const profile = accountById(accountId)?.profile;
      if (!profile) return { result: 'no_app' };
      await ensureDesktopExe();
      const ids = hookIds(accountId, taskId);
      return ringAndOpen({
        ...how,
        ring: () => autoContinue.ring(...ids),
        ringing: () => autoContinue.ringOf(...ids)?.state === 'ringing',
        drop: () => autoContinue.drop(...ids),
        openLink: (url) => runDesktop(desktopLinkAction(profile, desktopExe, url)),
        resumeUrl: resumeUrl(taskId),
      });
    },
  };

  /**
   * Turn activity of a conversation over EVERY copy (all accounts' records of this
   * cliSessionId): open = a record has `turnOpenAt`; lastTurnAt = the newest turn stamp
   * (lastTurnEdgeAt / latestUserFrameAt / turnOpenAt) of copies that are not stopped by a limit (a
   * limit error on the original is not a continue). Viewing or warming a conversation does not write
   * these stamps (lastActivityAt moves on focus, so it is not used).
   */
  function turnActivity(cliSessionId: string): { open: boolean; lastTurnAt: number | null } {
    let open = false;
    let last: number | null = null;
    for (const [, c] of sessionCache) {
      const info = c.info;
      if (!info || info.cliSessionId !== cliSessionId) continue;
      if (info.turnOpenAt !== null) open = true;
      if (detectStatus(info).status === 'limit_stopped') continue;
      for (const v of [info.lastTurnEdgeAt, info.latestUserFrameAt, info.turnOpenAt]) if (v !== null && (last === null || v > last)) last = v;
    }
    return { open, lastTurnAt: last };
  }

  /** After a limit Claude may go on for a moment to reach a stopping point: was a message newer than `since` written just now? */
  function stillWriting(cliSessionId: string, since: number | null): boolean {
    const tp = locator.find(cliSessionId, taskMeta.get(cliSessionId)?.cwd ?? null);
    return tp !== null && writtenLately(tp, since, ctx.now());
  }

  /**
   * Will the Claude app of this account ask for a folder ("Can't find ...") when it opens this conversation? It does so
   * when it has no record of the conversation yet and the folder it reads out of the transcript is gone from the disk.
   * `origin` = the project folder, by the record of the account the conversation comes from; null = that one is unknown
   * or not there either. null = the app will not ask, or nothing certain says so in time: then the move is like any other.
   */
  async function folderQuestion(to: AccountEntry, task: TaskState): Promise<{ origin: string | null } | null> {
    const stop = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((r) => {
      timer = setTimeout(() => {
        stop.abort(); // nobody reads on for an answer that comes too late
        r(null);
      }, opts.folderQuestionMs ?? FOLDER_QUESTION_MS);
    });
    try {
      return await Promise.race([askForFolder(to, task, stop.signal), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function askForFolder(to: AccountEntry, task: TaskState, stop: AbortSignal): Promise<{ origin: string | null } | null> {
    // the records first: with one of them nobody has to read the whole transcript
    if (!to.profile || await hasRecord(to.profile, to.uuid, task.id, stop)) return null;
    if (stop.aborted) return null; // too late: nothing more is asked of the disk
    const file = locator.find(task.id, task.cwd);
    if (!file || !await folderGone(await importFolder(file, task.id, stop), opts.folderAnswerMs)) return null;
    const from = accountById(task.accountId)?.uuid.toLowerCase();
    const origin = copiesOf(task.id.toLowerCase()).find((c) => c.account === from)?.info.originCwd ?? null;
    return { origin: onDrive(origin) && await folderExists(origin, opts.folderAnswerMs) ? origin : null };
  }

  /** Does the app of this profile have a record of this conversation in this account? Also an old or an archived one counts. */
  async function hasRecord(profile: ClaudeProfile, account: string, cliSessionId: string, stop: AbortSignal): Promise<boolean> {
    const root = path.join(profile.dataDir, 'claude-code-sessions', account);
    for (const org of listDirs(root)) {
      const names = await fs.promises.readdir(path.join(root, org)).catch((): string[] => []);
      if (names.includes(`local_${cliSessionId}.json`)) return true;
      for (const n of names) {
        if (stop.aborted) return false;
        if (!n.startsWith('local_') || !n.endsWith('.json')) continue;
        try {
          if (parseSessionRecord(JSON.parse(await fs.promises.readFile(path.join(root, org, n), 'utf8')), 0)?.cliSessionId === cliSessionId) return true;
        } catch { /* half written, or gone */ }
      }
    }
    return false;
  }

  async function receiveHandoff(toAccountId: string, req: HandoffRequest): Promise<HandoffResult> {
    const acc = accountById(toAccountId);
    if (!acc) return { state: 'failed', detail: 'transfer.unknown_account' };
    try {
      if (req.method === 'claude_desktop') {
        if (!acc.profile) return { state: 'failed', detail: 'surface.no_profile' };
        await ensureDesktopExe();
        const asks = req.task.accountId.startsWith('codex:') ? null : await folderQuestion(acc, req.task);
        if (req.stillOk?.() === false) return { state: 'failed', detail: null };
        if (req.task.accountId.startsWith('codex:')) {
          if (!req.briefPath || !req.continuePrompt) return { state: 'failed', detail: 'handoff.no_brief' };
          // A Codex id is not a Claude session. Open a new draft carrying the brief.
          const q = encodeURIComponent(req.continuePrompt).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
          const url = `claude://code/new?q=${q}`;
          if (req.continuePrompt.length > 6000 || Buffer.byteLength(url) > 20_000) return { state: 'failed', detail: 'continue.prompt_too_long' };
          if (!await runDesktop(desktopLinkAction(acc.profile, desktopExe, url), req.stillOk)) return { state: 'failed', detail: noDesktop() };
          return { state: 'awaiting_user', detail: 'handoff.claude_prefilled', prompt: req.continuePrompt };
        }
        // the automatic continue rings before the link: the hook looks for the bell as soon as the app opens it. Not for a
        // conversation whose folder is gone: it cannot start before the user chooses one
        const ids = hookIds(toAccountId, req.task.id);
        const notStarted = req.wake && autoContinue && !asks ? autoContinue.ring(...ids) : undefined; // null = it rang
        let ok = false;
        try {
          ok = await runDesktop(desktopLinkAction(acc.profile, desktopExe, resumeUrl(req.task.id)), req.stillOk);
        } finally {
          if (!ok && notStarted === null) autoContinue!.drop(...ids);
        }
        if (!ok) return { state: 'failed', detail: noDesktop() };
        const prompt = req.continuePrompt.trim() ? req.continuePrompt : null;
        if (asks) return { state: 'awaiting_user', detail: 'transfer.folder_gone', prompt, originFolder: asks.origin };
        if (notStarted === null) return { state: 'running', detail: 'transfer.auto_continue', prompt };
        return { state: 'awaiting_user', detail: 'transfer.awaiting_takeover', prompt, ...(notStarted ? { notStarted } : {}) };
      }
      if (req.method === 'claude_cli') {
        // asked first and used last: between the checks of the program and of the account's folder and the start nothing may wait
        const there = await folderExists(req.task.cwd, opts.folderAnswerMs);
        const inFolder = there ? await folderPeriod(req.task.cwd) : 0;
        const cli = await resolver.forStart();
        if (req.stillOk?.() === false) return { state: 'failed', detail: null };
        if (!cli) return { state: 'failed', detail: noCli() };
        if (!seatConnected(acc) || disconnecting.has(acc.id)) return { state: 'failed', detail: 'surface.no_seat' };
        const seat = seatOf(acc);
        const fromCodex = req.task.accountId.startsWith('codex:');
        const links = linkSeat(seat.configDir, 'all');
        if (!links.ok) ctx.log('warn', 'seat links incomplete', { conflicts: links.conflicts });
        const trouble = moveTrouble(acc);
        if (trouble) return { state: 'failed', detail: trouble };
        const cwd = req.task.cwd;
        if (!cwd || !there) return { state: 'failed', detail: 'transfer.no_cwd' };
        const spec = cliResumeSpec({
          cliPath: cli.path,
          cliSessionId: req.task.id,
          cwd,
          seatConfigDir: seat.configDir,
          permissionMode: req.permissionMode,
          prompt: req.continuePrompt,
          env,
          title: conversationTitle(language(), req.task.title.slice(0, 40)),
        });
        if (fromCodex) {
          if (!req.briefPath || !req.continuePrompt) return { state: 'failed', detail: 'handoff.no_brief' };
          spec.args = [...(req.permissionMode === 'inherit' ? [] : ['--permission-mode', req.permissionMode]), cliPrompt(req.continuePrompt)];
        }
        spec.args = [...keepPeriod(seat.configDir, homeClaudeDir, inFolder), ...spec.args];
        const handle = await ctx.launcher.launch(spec, req.stillOk);
        handles.set(req.transferId, handle);
        handle.onExit((code) => {
          handles.delete(req.transferId);
          exitCodes.set(req.transferId, code);
          if (code !== 0) ctx.log('info', 'claude_cli hand-off exited', { transferId: req.transferId, code });
          ctx.onHandoffUpdate?.(req.transferId, code === 0 ? 'done' : 'failed', code === 0 ? null : 'transfer.exit_failed');
          ctx.onChange();
        });
        return { state: 'running', detail: null };
      }
      return { state: 'failed', detail: 'transfer.method_unsupported' };
    } catch (err) {
      if (errText(err) === NOT_WANTED) return { state: 'failed', detail: null };
      ctx.log('warn', 'claude hand-off failed', errText(err));
      return { state: 'failed', detail: errKey(err, 'transfer.error') };
    }
  }

  let seatWatchUntil = 0;
  function watchSeatLogin(): void {
    seatWatchUntil = ctx.now() + 10 * 60_000;
    if (seatPollTimer) return;
    seatPollTimer = setInterval(() => {
      if (stopped || ctx.now() > seatWatchUntil) {
        if (seatPollTimer) clearInterval(seatPollTimer);
        seatPollTimer = null;
        return;
      }
      void verifySeats(true);
    }, 10_000);
    seatPollTimer.unref?.();
  }

  const language = (): 'he' | 'en' => ctx.language?.() ?? 'en';

  async function connectSeat(accountId: string): Promise<void> {
    if (recordForPlaceholder(accountId)) throw new Error('account.pending_claude');
    const acc = accountById(accountId);
    if (!acc) throw new Error('transfer.unknown_account');
    const cli = await resolver.forStart();
    if (!cli) throw new Error(noCli());
    if (disconnecting.has(acc.id)) throw new Error('account.disconnect_in_use');
    const dir = seatDirFor(ctx.dataDir, acc.uuid);
    checkDir(dir);
    // a connected seat ("sign in again") keeps its status and numbers until the new sign-in shows
    const repeat = seatConnected(acc);
    if (!repeat) {
      cliUsage.forget(acc.id); // a new sign-in starts from a clean slate
      late.delete(acc.id);
      strangers.delete(acc.id);
      delete seatData.seats[id8(acc.uuid)];
    }
    ensureDir(dir);
    const rep = linkSeat(dir, 'all');
    if (!rep.ok) ctx.log('warn', 'seat links incomplete', { conflicts: rep.conflicts });
    const trouble = seatTrouble(acc);
    if (trouble) throw new Error(trouble);
    const handle = await ctx.launcher.launch(seatLoginSpec(cli.path, dir, env, signInTitle(language(), displayLabel(acc))));
    if (repeat) {
      const entry = repeatSignIns.get(id8(acc.uuid)) ?? { open: 0 };
      entry.open++;
      repeatSignIns.set(id8(acc.uuid), entry);
      handle.onExit(() => {
        entry.open--;
        if (!stopped) void verifySeats(true); // also when it closed after the watch below ended
      });
    }
    watchSeatLogin();
  }

  /**
   * Deletes the sign-in AI-Shift keeps for this account: its seat folder. The account stays in the list, and so do
   * its conversations: they are in the user's own Claude folder, and one that a seat holds itself is kept
   * (../dataFolder.ts); the answer is where, or null. The user's sign-in in the Claude app is another one.
   */
  async function disconnectAccount(accountId: string): Promise<string | null> {
    const acc = accountById(accountId);
    const dir = acc ? seatDirFor(ctx.dataDir, acc.uuid) : null;
    if (!acc || !dir || !fs.existsSync(dir)) throw new Error('account.nothing_to_disconnect');
    if (disconnecting.has(acc.id)) throw new Error('account.disconnect_in_use');
    if (ctx.launcher.terminalOpenOn?.(dir)) throw new Error('account.remove_open'); // a sign-in or a conversation is open there
    checkDir(dir);
    disconnecting.add(acc.id);
    try {
      rebuild(); // takes the account out of the usage polling
      for (const [own, r] of onSeat) if (path.resolve(r.dir) === path.resolve(dir)) own.abort();
      for (let i = 0; cliUsage.current === acc.id && i < 50; i++) await new Promise((r) => setTimeout(r, 100));
      const gone = await deleteSeatFolder(ctx.dataDir, path.basename(dir));
      delete seatData.seats[id8(acc.uuid)];
      repeatSignIns.delete(id8(acc.uuid));
      for (const known of [linkTrouble, troubleLogged, notChecked, late, strangers]) known.delete(acc.id); // it was about the seat that is gone
      cliUsage.forget(acc.id);
      try { writeJsonAtomic(seatsFile, seatData); } catch (err) { ctx.log('warn', 'could not save seat state', errText(err)); }
      ctx.log('info', 'claude sign-in deleted', { account: acc.id, files: gone.files, links: gone.links, conversationsKept: gone.conversations.length });
      return gone.conversations.length ? path.join(dir, gone.conversations[0]) : null;
    } catch (err) {
      // part of the folder may be gone: the next check asks Claude Code whether the sign-in still works
      ctx.log('warn', 'claude sign-in not deleted', { account: acc.id, error: errText(err) });
      throw new Error('account.disconnect_in_use');
    } finally {
      disconnecting.delete(acc.id);
      if (fs.existsSync(dir)) void verifySeats(true);
      rebuild();
    }
  }

  async function openAccount(accountId: string): Promise<void> {
    const rec = recordForPlaceholder(accountId);
    if (rec) {
      // a pending added profile: start its window again (the sign-in happens there)
      await launchAddedProfile(rec);
      return;
    }
    const acc = accountById(accountId);
    if (!acc || !acc.profile) throw new Error('surface.no_profile');
    await ensureDesktopExe();
    const ok = await runDesktop(desktopOpenAction(acc.profile, desktopExe, desktopFamily ?? packageFamilyFromExe(desktopExe), env));
    if (!ok) throw new Error(noDesktop());
  }

  async function openTask(taskId: string): Promise<void> {
    await openMeta(taskMeta.get(taskId));
  }

  /** The copy a given account lists (its own profile and local_ session id). */
  async function openTaskOf(accountId: string, taskId: string): Promise<void> {
    await openMeta(taskMetaOf.get(`${accountId}|${taskId}`) ?? taskMeta.get(taskId));
  }

  async function openMeta(meta: TaskMeta | undefined): Promise<void> {
    if (!meta) throw new Error('transfer.task_missing');
    const profile = profiles.find((p) => p.id === meta.profileId);
    if (!profile) throw new Error('surface.no_profile');
    await ensureDesktopExe();
    const ok = await runDesktop(desktopLinkAction(profile, desktopExe, openSessionUrl(meta.sessionId)));
    if (!ok) throw new Error(noDesktop());
  }

  // ---- added accounts ----------------------------------------------------------------------

  /** Start the desktop app on an added profile: `<exe> --user-data-dir=<%LOCALAPPDATA%\ClaudeProfile-<id>>`. */
  async function launchAddedProfile(rec: AddedProfile): Promise<void> {
    await ensureDesktopExe();
    if (!desktopExe) throw new Error('account.claude_app_missing');
    const profile: ClaudeProfile = { id: rec.id, original: false, dataDir: launchDirFor(env, rec.id), launchUserDataDir: launchDirFor(env, rec.id) };
    const spec = desktopOpenAction(profile, desktopExe, null, env);
    if (!spec) throw new Error('account.claude_app_missing');
    spec.title = addedLabel(rec.id);
    await runDesktop(spec);
  }

  async function addAccount(): Promise<string> {
    await ensureDesktopExe();
    if (!desktopExe) throw new Error(noDesktop('account.claude_app_missing')); // before anything is created
    const id = nextAddedId(existingProfileSuffixes(env), added.profiles);
    const rec: AddedProfile = { id, createdAt: ctx.now() };
    added.profiles.push(rec);
    const drop = () => { added.profiles = added.profiles.filter((r) => r !== rec); persistAdded(); };
    try {
      saveAdded(ctx.dataDir, added);
    } catch (err) {
      ctx.log('warn', 'could not save claude-added.json', errText(err));
      added.profiles = added.profiles.filter((r) => r !== rec);
      throw new Error('account.add_failed');
    }
    try {
      await launchAddedProfile(rec);
    } catch (err) {
      ctx.log('warn', 'could not start the new profile', errText(err));
      drop();
      throw new Error(errText(err) === 'account.claude_app_missing' ? 'account.claude_app_missing' : errKey(err, 'account.add_failed'));
    }
    ctx.log('info', 'claude profile added', { id });
    rebuild();
    scheduleProfileScan(true);
    return placeholderId(id);
  }

  async function removeAccount(accountId: string): Promise<void> {
    const rec = recordForPlaceholder(accountId);
    if (!rec) throw new Error('account.not_removable');
    // only AI-Shift's own record goes: never any Claude profile folder, even one the app created
    added.profiles = added.profiles.filter((r) => r !== rec);
    persistAdded();
    ctx.log('info', 'claude added profile record removed', { id: rec.id });
    rebuild();
  }

  /** Re-run profile discovery; true when the set of profiles changed. A vanished profile is simply dropped. */
  function rescanProfiles(): boolean {
    if (opts.profiles) return false;
    let next: ClaudeProfile[];
    try { next = discoverProfiles(env); } catch (err) { ctx.log('warn', 'profile discovery failed', errText(err)); return false; }
    const sig = (l: ClaudeProfile[]) => l.map((p) => `${p.id}|${p.dataDir}|${p.launchUserDataDir ?? ''}`).join(';');
    if (sig(next) === sig(profiles)) return false;
    ctx.log('info', 'claude profiles changed', { n: next.length }); // (the user names their folders)
    profiles = next;
    return true;
  }

  /** Discovery every 60 s, every 5 s while an added profile is pending (and a scan each time then). */
  function scheduleProfileScan(restart = false): void {
    if (stopped) return;
    if (profileTimer && !restart) return;
    if (profileTimer) clearTimeout(profileTimer);
    const delay = pendingRecords().length ? profilePendingMs : profileIdleMs;
    profileTimer = setTimeout(() => {
      profileTimer = null;
      if (stopped) return;
      const changed = rescanProfiles();
      if (changed || pendingRecords().length) scan();
      scheduleProfileScan();
    }, delay);
    profileTimer.unref?.();
  }

  // ---- lifecycle ---------------------------------------------------------------------------

  async function start(): Promise<void> {
    stopped = false;
    profiles = opts.profiles ?? discoverProfiles(env);
    if (!autoContinue && wasSwitchedOn(ctx.dataDir)) leave(env, ctx.dataDir, ctx.log); // an earlier build offered it
    ctx.log('info', 'claude profiles', { n: profiles.length, original: profiles.some((p) => p.original) });
    scan();
    for (const acc of accounts) syncSeatLinks(acc, true);
    scheduleProfileScan(true);
    pollTimer = setInterval(() => {
      scan();
      cliUsage.tick();
      void verifySeats(false);
      // no desktop exe yet (app not installed / probe failed): try again every 10 min; soon when its file could only not be read
      if (!desktopExe && opts.desktopExe === undefined && ctx.now() - lastDesktopResolve > (desktopRefused === 'unreadable' ? TRY_AGAIN_MS : 10 * 60_000)) void resolveDesktopExe(true);
      // the same for Claude Code; with a seat, `verifySeats` has just looked for it
      if (resolver.refused === 'unreadable' && !anySeatDir()) void resolver.refresh(false);
      if (autoContinue?.on() && ctx.now() - lastContinueCheck >= CONTINUE_CHECK_MS) {
        lastContinueCheck = ctx.now();
        void autoContinue.check();
      }
    }, pollMs);
    pollTimer.unref?.();
    // binaries + seat checks: waited for (bounded) so the first rules pass sees the real surfaces;
    // ready() resolves when they are done even if start() stopped waiting
    const init = (async () => {
      try {
        await Promise.all([resolver.refresh(anySeatDir()), resolveDesktopExe(), autoContinue?.start()]);
        const cli = resolver.get();
        ctx.log('info', 'claude binaries', {
          desktopExe, desktopSource, packageFamily: desktopFamily ?? packageFamilyFromExe(desktopExe),
          cli: cli ? cli.path : null, cliVersion: cli ? cli.version : null,
        });
        await verifySeats(true);
        rebuild();
        cliUsage.tick();
      } catch (err) {
        ctx.log('warn', 'claude background init failed', errText(err));
      } finally {
        readyResolve();
      }
    })();
    await Promise.race([init, new Promise<void>((r) => { const t = setTimeout(r, 8000); t.unref?.(); })]);
  }

  /**
   * A run on a seat may be renewing the sign-in there, and one that is cut off in that moment can lose it. So it
   * gets a moment to end by itself; `atOnce` = the data folder is about to go, nothing may work in it any more.
   */
  async function stop(atOnce = false): Promise<void> {
    stopped = true;
    autoContinue?.stop();
    if (pollTimer) clearInterval(pollTimer);
    if (scanTimer) clearTimeout(scanTimer);
    if (seatPollTimer) clearInterval(seatPollTimer);
    if (profileTimer) clearTimeout(profileTimer);
    pollTimer = scanTimer = seatPollTimer = profileTimer = null;
    for (const w of watchers.splice(0)) try { w.close(); } catch { /* ignore */ }
    watchedDirs = new Set();
    cliUsage.stop();
    readyResolve();
    if (!atOnce && onSeat.size) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.allSettled([...onSeat.values()].map((r) => r.run)), new Promise((r) => { timer = setTimeout(r, QUIT_GRACE_MS); })]);
      clearTimeout(timer);
    }
    quitting.abort();
  }

  async function refresh(accountId?: string): Promise<void> {
    rescanProfiles();
    scan();
    await resolver.refresh(anySeatDir());
    cliUsage.request(accountId);
    if (ctx.now() - lastSeatCheck > 5 * 60_000) await verifySeats(true);
  }

  return {
    id: 'claude',
    start,
    stop,
    accounts: () => snapshot.map((a) => ({ ...a, tasks: a.tasks.map((t) => ({ ...t })) })),
    refresh,
    transcriptPath: (taskId: string) => {
      const meta = taskMeta.get(taskId);
      return locator.find(taskId, meta?.cwd ?? null);
    },
    receiveHandoff,
    connectSeat,
    openAccount,
    openTask,
    openTaskOf,
    autoContinue: continueSide,
    turnActivity,
    stillWriting,
    chooseSettings: chooseSeatSettings,
    addAccount,
    removeAccount,
    disconnectAccount,
    found,
    setAccountLabels: (labels: Record<string, string>) => { accountLabels = labels && typeof labels === 'object' ? { ...labels } : {}; },
    ready: () => readyPromise,
    handoffExitCode: (transferId: string) => exitCodes.get(transferId) ?? null,
    debugInfo: () => ({
      profiles: profiles.map((p) => ({ id: p.id, original: p.original, dataDir: path.basename(p.dataDir) })),
      added: added.profiles.map((r) => ({ id: r.id, createdAt: r.createdAt, account8: r.account8 ?? null, pending: pendingRecords().includes(r) })),
      folders: folders.map((f) => ({ profile: f.profile.id, account: id8(f.account), org: id8(f.org), newest: f.newest ? new Date(f.newest).toISOString() : null })),
      cli: resolver.get() ? { version: (resolver.get() as CliBinary).version, source: (resolver.get() as CliBinary).source } : null,
      desktopExe: desktopExe ? path.basename(path.dirname(path.dirname(desktopExe))) : null,
      desktopSource,
      seats: Object.fromEntries(Object.entries(seatData.seats).map(([k, v]) => [k, { loggedIn: v.loggedIn, org: v.orgId8 }])),
      probes: probeCount,
      cliUsage: { disabled: cliUsage.disabledReason(), states: [...cliUsage.state].map(([k, v]) => ({ k, dataAt: v.dataAt, error: v.error, windows: v.windows.length })) },
    }),
  };
}
