// Transcript files (~/.claude/projects/<encoded cwd>/<cliSessionId>.jsonl): locate them and read
// only their tail (importFolder alone reads a whole one). The projects folder can hold many GB: never scan file
// contents broadly.
import fs from 'node:fs';
import path from 'node:path';

export const TAIL_BYTES = 256 * 1024;

/** Claude Code's folder name for a cwd: every character outside [A-Za-z0-9] becomes '-'. */
export function encodeProjectDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

export class TranscriptLocator {
  projectsDir: string;
  private cache = new Map<string, string>();
  /** ids not found by the full scan, with the time of that scan (re-scanned after 5 min) */
  private misses = new Map<string, number>();

  constructor(projectsDir: string) {
    this.projectsDir = projectsDir;
  }

  /** Path of a session transcript, or null. Checks the encoded cwd folder first, then each top-level folder. */
  find(cliSessionId: string, cwd: string | null): string | null {
    if (!/^[0-9a-fA-F-]{8,64}$/.test(cliSessionId)) return null;
    const cached = this.cache.get(cliSessionId);
    if (cached && fs.existsSync(cached)) return cached;
    const name = `${cliSessionId}.jsonl`;
    const tries: string[] = [];
    if (cwd) tries.push(path.join(this.projectsDir, encodeProjectDir(cwd), name));
    for (const p of tries) {
      if (fs.existsSync(p)) {
        this.cache.set(cliSessionId, p);
        return p;
      }
    }
    const missAt = this.misses.get(cliSessionId);
    if (missAt !== undefined && Date.now() - missAt < 5 * 60_000) return null;
    let dirs: string[] = [];
    try {
      dirs = fs.readdirSync(this.projectsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return null;
    }
    for (const d of dirs) {
      const p = path.join(this.projectsDir, d, name);
      if (fs.existsSync(p)) {
        this.cache.set(cliSessionId, p);
        this.misses.delete(cliSessionId);
        return p;
      }
    }
    this.misses.set(cliSessionId, Date.now());
    return null;
  }
}

/** Last `maxBytes` of a file split into complete lines (the first, possibly cut, line is dropped). */
export function readTailLines(file: string, maxBytes: number = TAIL_BYTES): string[] {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    let text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    if (size > len) lines.shift();
    return lines.filter((l) => l.length > 0);
  } catch {
    return [];
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/**
 * The folder the Claude app puts a conversation into when it takes it over by its transcript: the one of the newest
 * `relocated` line of this conversation, else the first folder in it. That can be another one than the conversation
 * works in now, for example when its worktree was made anew. All of the file is read (it can have many MB), in the
 * background and piece by piece, until `stop` ends it. null = no folder in it, or the file was not read to its end.
 */
export async function importFolder(file: string, cliSessionId: string, stop?: AbortSignal): Promise<string | null> {
  let first: string | null = null;
  let relocated: string | null = null;
  const look = (lines: Buffer): void => {
    for (const [key, wanted] of [['"cwd"', () => first === null], ['"relocatedCwd"', () => true]] as const) {
      for (let at = lines.indexOf(key); at >= 0 && wanted();) {
        const end = lines.indexOf(10, at);
        try {
          const j = JSON.parse(lines.toString('utf8', lines.lastIndexOf(10, at) + 1, end < 0 ? undefined : end)) as Record<string, unknown>;
          if (key === '"cwd"') {
            if (typeof j.cwd === 'string' && path.isAbsolute(j.cwd)) first = j.cwd;
          } else if (j.type === 'relocated' && j.sessionId === cliSessionId && typeof j.relocatedCwd === 'string' && j.relocatedCwd) relocated = j.relocatedCwd;
        } catch { /* a line that is being written */ }
        at = end < 0 ? -1 : lines.indexOf(key, end);
      }
    }
  };
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(file, 'r');
    let rest: Buffer[] = []; // the pieces of a line that has no end yet
    for (;;) {
      if (stop?.aborted) return null;
      const { bytesRead, buffer } = await fh.read(Buffer.allocUnsafe(1024 * 1024), 0, 1024 * 1024, null);
      if (!bytesRead) break;
      const end = buffer.lastIndexOf(10, bytesRead - 1) + 1;
      if (end) {
        look(Buffer.concat([...rest, buffer.subarray(0, end)]));
        rest = [];
      }
      rest.push(buffer.subarray(end, bytesRead));
    }
    look(Buffer.concat(rest));
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
  return relocated ?? first;
}

/**
 * Time of the newest message (the user's or Claude's) in the tail of a transcript; null = none in it. Other lines
 * do not count: the app also writes into the file when the user only looks at the conversation. All of the tail is
 * read, because a message can be written after a newer one.
 */
export function newestMessageAt(file: string): number | null {
  let newest: number | null = null;
  for (const line of readTailLines(file)) {
    if (!/"type":\s*"(?:user|assistant)"/.test(line)) continue;
    try {
      const j = JSON.parse(line) as { type?: unknown; timestamp?: unknown };
      const at = typeof j.timestamp === 'string' ? Date.parse(j.timestamp) : NaN;
      if ((j.type === 'user' || j.type === 'assistant') && at > (newest ?? -Infinity)) newest = at;
    } catch { /* a line that is being written */ }
  }
  return newest;
}

/** a transcript written this recently means a turn is running even without turnOpenAt */
export const TRANSCRIPT_ACTIVE_MS = 90_000;
/** an agent transcript of the session written this recently also means running */
export const AGENT_ACTIVE_MS = 180_000;

/**
 * Did the conversation of this transcript get a message a moment ago, or did one of its background agents write?
 * Only what is later than `since` counts. When there is no message in the tail, the time of the file does.
 */
export function writtenLately(file: string, since: number | null, now: number): boolean {
  const lately = (at: number, ms: number): boolean => at > (since ?? 0) && now - at <= ms;
  if (lately(newestAgentWrite(file), AGENT_ACTIVE_MS)) return true;
  const message = newestMessageAt(file);
  if (message !== null) return lately(message, TRANSCRIPT_ACTIVE_MS);
  try { return lately(fs.statSync(file).mtimeMs, TRANSCRIPT_ACTIVE_MS); } catch { return false; }
}

export interface QuotaInfo {
  resetsAt: number | null;      // epoch ms
  rateLimitType: string | null; // 'five_hour' | 'seven_day' | ...
  at: number | null;            // timestamp of the line
  text: string | null;          // the limit message on that line
}

function lineText(j: Record<string, unknown>): string | null {
  if (typeof j.text === 'string') return j.text;
  const msg = j.message as { content?: unknown } | undefined;
  if (msg && Array.isArray(msg.content)) {
    for (const b of msg.content as Array<{ type?: string; text?: string }>) if (b?.type === 'text' && typeof b.text === 'string') return b.text;
  }
  return null;
}

/** The newest limit-stop line (quotaLimits / rate_limit_info) in the given tail lines. */
export function findQuotaInfo(lines: string[]): QuotaInfo | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l.includes('quotaLimits') && !l.includes('rate_limit_info')) continue;
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(l);
    } catch {
      continue;
    }
    const q = (j.quotaLimits ?? (j.apiErrorParams as { rate_limit_info?: unknown } | undefined)?.rate_limit_info) as
      | { resetsAt?: unknown; rateLimitType?: unknown }
      | undefined;
    if (!q || typeof q !== 'object') continue;
    const r = typeof q.resetsAt === 'number' && Number.isFinite(q.resetsAt) ? q.resetsAt : null;
    const ts = typeof j.timestamp === 'string' ? Date.parse(j.timestamp) : NaN;
    return {
      // resetsAt is in seconds in every sample seen; accept ms too
      resetsAt: r === null ? null : r < 1e12 ? r * 1000 : r,
      rateLimitType: typeof q.rateLimitType === 'string' ? q.rateLimitType : null,
      at: Number.isFinite(ts) ? ts : null,
      text: lineText(j),
    };
  }
  return null;
}

/** Cached tail lookups keyed by size + mtime, so a stopped session's tail is read once. */
export class QuotaTailCache {
  private cache = new Map<string, { key: string; info: QuotaInfo | null }>();

  get(file: string): QuotaInfo | null {
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      return null;
    }
    const key = `${st.size}:${st.mtimeMs}`;
    const c = this.cache.get(file);
    if (c && c.key === key) return c.info;
    const info = findQuotaInfo(readTailLines(file));
    this.cache.set(file, { key, info });
    return info;
  }
}

/**
 * Newest write among the session's own agent transcripts, or 0. A background agent keeps a
 * conversation working while its main transcript is quiet (an agent can write for 15 min while
 * the main transcript and the session record show nothing, and AI-Shift would call the task idle).
 * Layout: next to `<projects>\<slug>\<sessionId>.jsonl`:
 *   <slug>\<sessionId>\subagents\agent-*.jsonl
 *   <slug>\<sessionId>\subagents\workflows\<wf_id>\agent-*.jsonl
 * Only stats, never reads.
 */
export function newestAgentWrite(transcriptPath: string): number {
  const base = transcriptPath.replace(/\.jsonl$/i, '');
  const sub = path.join(base, 'subagents');
  let newest = 0;
  const scanDir = (dir: string) => {
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      if (!/^agent-.*\.jsonl$/i.test(n)) continue;
      try { const m = fs.statSync(path.join(dir, n)).mtimeMs; if (m > newest) newest = m; } catch { /* gone */ }
    }
  };
  scanDir(sub);
  let wfs: string[] = [];
  try { wfs = fs.readdirSync(path.join(sub, 'workflows')); } catch { wfs = []; }
  for (const wf of wfs) scanDir(path.join(sub, 'workflows', wf));
  return newest;
}
