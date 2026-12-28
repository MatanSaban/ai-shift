// ONE reader of `<default home>\.codex-global-state.json` (it can be several MB) shared by the
// task catalog and the draft-send watcher, so a change of the file is read and parsed once, not twice.
//
// Read-only: a plain async read of the file, never a temp file in the Codex home. Gated by the file's
// stat (size + mtime): an unchanged file is never read again. The parsed JSON is NOT kept: only a small
// digest of the keys AI-Shift uses survives the read (no prompt text, no drafts, nothing else of the file).
//
// Send signal: when the user sends a hand-over prompt in the Codex app, the text lands in
// `electron-persisted-atom-state` -> `prompt-history` -> `<scope>`
// (`chatgpt-global` for Work / Chat sends, `global` or a thread id for Codex-mode sends) as a string
// or as an object with a `markdown` string. The text holds the brief's path; only the brief's
// BASENAME is matched (the path can appear with doubled backslashes), and every hand-over has its own
// (`briefFileName`: time stamp + task id8).
import { readFile, stat } from 'node:fs/promises';
import { MAX_GLOBAL_STATE_BYTES } from './linkMode.ts';

/** Scope kinds of `prompt-history` (the scope key itself is never kept: it can be a thread id). */
export type PromptScopeKind = 'global' | 'chatgpt-global' | 'thread' | 'other';

export interface GlobalStateDigest {
  /** `size:mtimeMs` of the file this digest was made from */
  key: string;
  /** `chatgpt:<account>:<user>` host ids from `settings-workspace-owner-v1` (catalog: current Work owner) */
  owners: string[];
  /** `thread-workspace-root-hints` (thread id -> folder) */
  hints: Record<string, unknown>;
  /** `thread-project-assignments` (thread id -> { projectId }) */
  assignments: Record<string, unknown>;
  /** values of `local-projects` */
  projects: unknown[];
  /** brief file basenames found in prompt-history -> scope kind of the first entry that holds it */
  sentBriefs: Map<string, PromptScopeKind>;
}

/** A brief file name as `briefFileName` writes it: `YYYYMMDD-HHMMSS-<id8>.md`. */
const BRIEF_NAME = /\d{8}-\d{6}-[A-Za-z0-9]{1,8}\.md/g;
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function scopeKind(scope: string): PromptScopeKind {
  if (scope === 'global' || scope === 'chatgpt-global') return scope;
  return THREAD_ID.test(scope) ? 'thread' : 'other';
}

/** Brief basenames in one prompt-history entry (a string, or an object with a `markdown` string). */
function entryNames(entry: unknown): string[] {
  const text = typeof entry === 'string' ? entry
    : entry && typeof entry === 'object' && typeof (entry as { markdown?: unknown }).markdown === 'string' ? (entry as { markdown: string }).markdown
      : null;
  return text ? text.match(BRIEF_NAME) ?? [] : [];
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** The digest of a parsed global-state object (pure; exported for the tests). */
export function digestGlobalState(state: unknown, key: string): GlobalStateDigest {
  const s = obj(state);
  const atoms = obj(s['electron-persisted-atom-state']);
  const owners = Object.keys(obj(atoms['settings-workspace-owner-v1'])).flatMap((k) => {
    try { const a = JSON.parse(k); return Array.isArray(a) && a.length >= 2 ? [`chatgpt:${a[0]}:${a[1]}`] : []; } catch { return []; }
  });
  const sentBriefs = new Map<string, PromptScopeKind>();
  for (const [scope, list] of Object.entries(obj(atoms['prompt-history']))) {
    if (!Array.isArray(list)) continue;
    const kind = scopeKind(scope);
    for (const entry of list) for (const name of entryNames(entry)) if (!sentBriefs.has(name)) sentBriefs.set(name, kind);
  }
  return {
    key,
    owners: [...new Set(owners)],
    hints: obj(s['thread-workspace-root-hints']),
    assignments: obj(s['thread-project-assignments']),
    projects: Object.values(obj(s['local-projects'])),
    sentBriefs,
  };
}

export interface GlobalStateReaderOptions {
  /** files above this are not read (default: MAX_GLOBAL_STATE_BYTES, 32 MB) */
  maxBytes?: number;
  /** test seam: called after each real read + parse */
  onRead?: () => void;
}

export class GlobalStateReader {
  readonly file: string;
  private digest: GlobalStateDigest | null = null;
  private inFlight: Promise<GlobalStateDigest | null> | null = null;
  private readonly maxBytes: number;
  private readonly onRead?: () => void;
  /** number of real reads + parses (tests, diagnosis) */
  reads = 0;

  constructor(file: string, opts: GlobalStateReaderOptions = {}) {
    this.file = file;
    this.maxBytes = opts.maxBytes ?? MAX_GLOBAL_STATE_BYTES;
    this.onRead = opts.onRead;
  }

  /** The last digest (null before the first read or when the file is missing / unreadable). */
  current(): GlobalStateDigest | null {
    return this.digest;
  }

  /** `size:mtimeMs` of the file now, or '' when it is missing. */
  async stamp(): Promise<string> {
    try { const s = await stat(this.file); return `${s.size}:${s.mtimeMs}`; } catch { return ''; }
  }

  /**
   * The digest of the file as it is now: read and parsed only when its stat changed since the last
   * read; concurrent callers share one read. Missing / too big / unparsable = null (the last good
   * digest is dropped only when the file is gone).
   */
  read(): Promise<GlobalStateDigest | null> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      let size = 0, key = '';
      try { const s = await stat(this.file); size = s.size; key = `${s.size}:${s.mtimeMs}`; } catch { this.digest = null; return null; }
      if (this.digest && this.digest.key === key) return this.digest;
      if (size > this.maxBytes) return this.digest;
      try {
        const text = await readFile(this.file, 'utf8');
        // the parse is the one synchronous step (about 15-35 ms for 3.6 MB); the parsed object is dropped at once
        this.digest = digestGlobalState(JSON.parse(text), key);
        this.reads++;
        this.onRead?.();
      } catch {
        // being rewritten by the app: keep the last good digest, the next stat change retries
      }
      return this.digest;
    })().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }
}
