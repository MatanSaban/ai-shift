// Claude desktop session records (<profile>\claude-code-sessions\<account>\<org>\local_*.json)
// and task status detection.
import type { TaskStatus } from '../../shared/contract.ts';
import { classifyLimit, type LimitKind } from './limits.ts';

export interface SessionInfo {
  sessionId: string;          // local_<uuid>
  cliSessionId: string;       // transcript id = task id
  title: string;
  cwd: string | null;
  originCwd: string | null;   // the folder it was started from; for a worktree of the app: the project it was made of
  model: string | null;
  permissionMode: string | null;
  createdAt: number;
  lastActivityAt: number;
  archived: boolean;
  turnOpenAt: number | null;
  error: string | null;
  errorAt: number | null;
  lastTurnEdgeAt: number | null;
  latestUserFrameAt: number | null;
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** Parse one session json; null when it is not a usable session record. */
export function parseSessionRecord(raw: unknown, fileMtimeMs: number): SessionInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const j = raw as Record<string, unknown>;
  const cli = str(j.cliSessionId) ?? str(j.lastAssistantCliSessionId);
  if (!cli) return null;
  const folder = j.folderPlace as { cwd?: unknown; origin?: { cwd?: unknown } | null } | undefined;
  return {
    sessionId: str(j.sessionId) ?? '',
    cliSessionId: cli,
    title: str(j.title) ?? '',
    cwd: str(j.cwd) ?? str(folder?.cwd) ?? str(j.originCwd),
    originCwd: str(j.originCwd) ?? str(folder?.origin?.cwd),
    model: str(j.model),
    permissionMode: str(j.permissionMode),
    createdAt: num(j.createdAt) ?? fileMtimeMs,
    lastActivityAt: num(j.lastActivityAt) ?? fileMtimeMs,
    archived: j.isArchived === true,
    turnOpenAt: num(j.turnOpenAt),
    error: str(j.error),
    errorAt: num(j.errorAt),
    lastTurnEdgeAt: num(j.lastTurnEdgeAt),
    latestUserFrameAt: num(j.latestUserFrameAt),
  };
}

export interface StatusResult {
  status: TaskStatus;
  limit: { message: string; kind: LimitKind; model: string | null; at: number } | null;
}

/** Slack between errorAt and the turn-edge stamp written with the same stop. */
const EDGE_SLACK_MS = 5000;

/**
 * `turnOpenAt` present = running; `error` with a usage-limit message (with `errorAt`) and no later
 * turn activity = limit_stopped; otherwise idle. "Later turn activity" uses the turn stamps
 * (lastTurnEdgeAt, latestUserFrameAt), not lastActivityAt, which also moves on focus / title changes.
 */
export function detectStatus(s: SessionInfo): StatusResult {
  if (s.turnOpenAt !== null) return { status: 'running', limit: null };
  if (s.error && s.errorAt !== null) {
    const info = classifyLimit(s.error);
    if (info) {
      const later = Math.max(s.lastTurnEdgeAt ?? 0, s.latestUserFrameAt ?? 0);
      if (later <= s.errorAt + EDGE_SLACK_MS) {
        return { status: 'limit_stopped', limit: { message: s.error, kind: info.kind, model: info.model, at: s.errorAt } };
      }
    }
  }
  return { status: 'idle', limit: null };
}
