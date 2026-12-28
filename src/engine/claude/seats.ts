// CLI seats: seat A = the default CLI login (~/.claude); every other account gets its own
// CLAUDE_CONFIG_DIR at <dataDir>\seats\claude-<account8>, signed in once by the user in the official
// login. A non-default seat shares the "brain" of ~/.claude through junctions (folders) and what seatSettings.ts
// puts there (files) that AI-Shift creates INSIDE the seat dir only. Never shared: sessions, credentials,
// .claude.json. AI-Shift never reads credentials: the seat's account is checked with `claude auth status`.
//
// The one thing AI-Shift writes into the user's ~/.claude: a folder that a link needs and that is not there yet
// (LINK_DIRS) is made there, empty. Without it the seat would grow a real folder of that name, and what the
// account's sessions save under it (the conversations in `projects`; a new agent, skill, command, rule, hook
// script, plugin, workflow or output style; what a subagent remembers) would exist only in the seat, which goes
// when the account is removed. `MakeFolders` says when it is made. Whether a seat may be used: seatGate.ts.
import fs from 'node:fs';
import path from 'node:path';
import { BRAND } from '../../shared/brand.ts';
import { isInside, id8 } from '../util.ts';
import { cleanClaudeEnv, KEEP_CONVERSATIONS, type ProbeRunner } from './probe.ts';
import { syncSettings } from './seatSettings.ts';

/**
 * The folders of ~/.claude that hold what the user made or what sessions keep for later, by the documentation of
 * Claude Code (code.claude.com/docs/en/claude-directory). `themes` and `keybindings.json` are how it looks and
 * feels to one account: they stay with the account, and README.md says so.
 */
export const LINK_DIRS = ['projects', 'agents', 'skills', 'hooks', 'rules', 'commands', 'plugins', 'agent-memory', 'workflows', 'output-styles'];
export const NEVER_LINK = new Set(['sessions', '.credentials.json', '.claude.json']);

export function seatDirFor(dataDir: string, account: string): string {
  return path.join(dataDir, 'seats', `claude-${id8(account)}`);
}

export interface LinkReport {
  ok: boolean;
  /** folders made in the user's Claude folder, because a link needs them */
  made: string[];
  created: string[];
  fixed: string[];
  conflicts: string[];
  skipped: string[];
}

/**
 * Which folders that a link needs may be made in the user's ~/.claude:
 *   all     ~/.claude itself and every folder that is missing in it: the user signs in, or moves a conversation here
 *   inside  only in a ~/.claude that is there: the start of the app, and its checks. One that is gone was moved away
 *           by the user, and a new one would be in the way of what the user puts there next.
 *   none    a dry run, or a user whose Claude folder is another one (`movedAway` in seatGate.ts)
 */
export type MakeFolders = 'all' | 'inside' | 'none';

export function samePath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function lstatOrNull(p: string): fs.Stats | null {
  try { return fs.lstatSync(p); } catch { return null; }
}

function removeLink(p: string): void {
  try { fs.unlinkSync(p); } catch { fs.rmdirSync(p); }
}

/**
 * Is there a folder for a link to lead to? Makes it, empty, when nothing at all has its name. Whatever else is
 * there (a file, a link that leads nowhere) stays as it is: no folder.
 */
function targetFolder(target: string, make: MakeFolders, made: () => void): boolean {
  try { return fs.statSync(target).isDirectory(); } catch { /* nothing there, or a link that leads nowhere */ }
  if (make === 'none' || lstatOrNull(target)) return false;
  // 'inside': without `recursive` this fails by itself when ~/.claude is not there
  try { fs.mkdirSync(target, { recursive: make === 'all' }); } catch { return false; }
  made();
  return true;
}

/**
 * Create or repair the links of a seat to the shared settings. Writes inside `seatDir` (asserted per entry), and into
 * `homeClaudeDir` only the empty folders that are missing there (see above). Re-run before each launch, at
 * engine start and before each periodic seat check: Claude replaces settings.json with a new file
 * on save, which silently detaches an old hard link.
 */
export function ensureSharedBrain(seatDir: string, homeClaudeDir: string, now: number = Date.now(), make: MakeFolders = 'all'): LinkReport {
  const rep: LinkReport = { ok: true, made: [], created: [], fixed: [], conflicts: [], skipped: [] };
  if (isInside(seatDir, homeClaudeDir) || isInside(homeClaudeDir, seatDir)) {
    rep.ok = false;
    rep.conflicts.push('seat_dir_overlaps_home');
    return rep;
  }
  fs.mkdirSync(seatDir, { recursive: true });

  for (const name of LINK_DIRS) {
    if (NEVER_LINK.has(name)) continue;
    const target = path.join(homeClaudeDir, name);
    const link = path.join(seatDir, name);
    if (!isInside(link, seatDir) || samePath(link, seatDir)) { rep.conflicts.push(name); continue; }
    if (!targetFolder(target, make, () => rep.made.push(name))) {
      // without `projects` the conversations of this seat have no place in the user's folder: not a detail
      (name === 'projects' ? rep.conflicts : rep.skipped).push(name);
      continue;
    }
    const st = lstatOrNull(link);
    try {
      if (!st) {
        fs.symlinkSync(target, link, 'junction');
        rep.created.push(name);
      } else if (st.isSymbolicLink()) {
        let cur = '';
        try { cur = fs.readlinkSync(link); } catch { /* broken */ }
        if (!cur || !samePath(cur, target)) {
          removeLink(link);
          fs.symlinkSync(target, link, 'junction');
          rep.fixed.push(name);
        }
      } else if (st.isDirectory() && fs.readdirSync(link).length === 0) {
        fs.rmdirSync(link);
        fs.symlinkSync(target, link, 'junction');
        rep.created.push(name);
      } else {
        rep.conflicts.push(name); // a real, non-empty folder: leave it alone
      }
    } catch {
      rep.conflicts.push(name);
    }
  }

  const files = syncSettings(seatDir, homeClaudeDir, now);
  rep.created.push(...files.created);
  rep.fixed.push(...files.fixed);
  rep.conflicts.push(...files.missing);
  rep.skipped.push(...files.skipped);
  rep.ok = rep.conflicts.length === 0;
  return rep;
}

export interface SeatStatus {
  loggedIn: boolean;
  orgId8: string | null;
  subscriptionType: string | null;
  planTier: string | null;
  verifiedAt: number;
  error: string | null;
}

/**
 * Parse `claude auth status --json`. The email field is never copied out of this function.
 * The answer has no account id, so seats are matched by orgId (8-char prefix stored).
 */
export function parseAuthStatus(stdout: string, now: number): SeatStatus {
  let j: Record<string, unknown> | null = null;
  try {
    const s = stdout.trim();
    j = JSON.parse(s.slice(s.indexOf('{')));
  } catch {
    return { loggedIn: false, orgId8: null, subscriptionType: null, planTier: null, verifiedAt: now, error: 'seat.auth_status_unreadable' };
  }
  const o = j as Record<string, unknown>;
  return {
    loggedIn: o.loggedIn === true,
    orgId8: typeof o.orgId === 'string' && o.orgId ? id8(o.orgId) : null,
    subscriptionType: typeof o.subscriptionType === 'string' ? o.subscriptionType : null,
    planTier: typeof o.planTier === 'string' ? o.planTier : null,
    verifiedAt: now,
    error: null,
  };
}

/** The check says nothing about the sign-in: it did not run, or it was ended because it took too long. */
export type NoAnswer = 'not_run' | 'timeout';

export async function verifySeat(
  probe: ProbeRunner,
  cliPath: string,
  env: Record<string, string | undefined>,
  configDir: string | null,
  now: number,
): Promise<SeatStatus | NoAnswer> {
  try {
    // the setting stands before the command: behind it, Claude Code calls it an unknown option
    const r = await probe(cliPath, [...KEEP_CONVERSATIONS, 'auth', 'status', '--json'], { env: cleanClaudeEnv(env, configDir), timeoutMs: 30_000 });
    if (r.notRun) return 'not_run';
    const st = parseAuthStatus(r.stdout, now);
    return st.error && r.timedOut ? 'timeout' : st;
  } catch {
    return 'not_run';
  }
}

/** Human plan label from auth status fields ("max_20x" -> "Max 20x"). */
export function planLabel(st: SeatStatus | null): string | null {
  if (!st || !st.loggedIn) return null;
  const raw = st.planTier ?? st.subscriptionType;
  if (!raw) return null;
  return raw.replace(/_/g, ' ').replace(/\b([a-z])/g, (c) => c.toUpperCase());
}
