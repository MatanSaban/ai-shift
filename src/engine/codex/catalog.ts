// Official app metadata, read-only. SQLite + WAL are copied before opening: SQLite must never
// create a shared-memory file, recover a journal or acquire a write lock in the user's Codex home.
// The refresh runs in the Electron main process, so it is asynchronous (file copies, stats,
// path checks and the global-state read go through the thread pool) and yields to the event loop
// between the two databases and the JSON parse; only opening + querying a copy and the JSON parse
// stay synchronous. It reads only when a source file changed (stat), at most once a minute.
import { copyFile, mkdir, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { TaskState } from '../../shared/contract.ts';
import { deleteFile, filesOf, ownFolder } from '../ownFiles.ts';
import { GlobalStateReader, type GlobalStateDigest } from './globalState.ts';

export interface CodexTaskRecord {
  task: TaskState;
  kind: 'local' | 'work';
  hostId: string;
  rolloutPath: string | null;
  createdAt: number;
  /** Work only, the newest `active_chat_turns` observation (the 5 min expiry is applied without a re-read) */
  activeAt?: number | null;
}
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const stamp = async (p: string): Promise<string> => { try { const s = await stat(p); return `${s.size}:${s.mtimeMs}`; } catch { return ''; } };
const exists = async (p: string): Promise<boolean> => { try { await stat(p); return true; } catch { return false; } };
/** let timers, IPC and the renderer's messages run between the heavy steps */
const yieldLoop = (): Promise<void> => new Promise((r) => setImmediate(r));

/** A non-forced refresh reads at most this often (and only when a source file changed). */
export const CATALOG_MIN_READ_MS = 60_000;
/** Forced refreshes (panel refresh, start) are coalesced to one read per this time. */
export const CATALOG_FORCE_COALESCE_MS = 5_000;
/** A Work thread counts as running this long after its last `active_chat_turns` observation. */
const ACTIVE_MS = 5 * 60_000;

/** Copy names this module gives its database copies (`<uuid>.sqlite` plus SQLite's side files). */
export const COPY_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.sqlite(?:-wal|-shm|-journal)?$/i;

/** Where the copies and the extracts live, below the data folder. */
export const CACHE_FOLDER = ['cache', 'codex-tasks'] as const;
/**
 * The files of this process that are being worked with, and since when: a sweep leaves them alone. Not for longer
 * than IN_USE_MS, so that one that was forgotten goes too.
 */
const inUse = new Map<string, number>();
const IN_USE_MS = 10 * 60_000;

export async function readDatabase<T>(source: string, cacheDir: string, read: (db: DatabaseSync) => T): Promise<T | null> {
  if (!(await exists(source))) return null;
  await mkdir(cacheDir, { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    const name = `${randomUUID()}.sqlite`;
    const copy = path.join(cacheDir, name);
    let db: DatabaseSync | undefined;
    inUse.set(name, Date.now());
    try {
      const before = (await stamp(source)) + '|' + (await stamp(source + '-wal'));
      await copyFile(source, copy);
      if (await exists(source + '-wal')) await copyFile(source + '-wal', copy + '-wal');
      if (before !== (await stamp(source)) + '|' + (await stamp(source + '-wal'))) continue;
      db = new DatabaseSync(copy);
      db.exec('PRAGMA query_only = ON');
      return read(db);
    } catch {
      // A concurrent checkpoint can invalidate a copy; retry from both source files.
    } finally {
      try { db?.close(); } catch { /* its files go all the same */ }
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        try { await unlink(copy + suffix); } catch { /* no file, or held by another program: the next sweep */ }
      }
      inUse.delete(name);
    }
  }
  return null;
}

/** Working copies of conversations (`Provider.prepareTranscript`): `<thread uuid>.<8 hex>.jsonl`; without the middle part, and with a temp name behind it: from older versions. */
export const PREPARED_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.[0-9a-f]{8})?\.jsonl(?:\.\d+\.[0-9a-f]+)?(?:\.tmp)?$/i;

/** Writes a working copy and answers its path. It stays until `dropExtract` (its brief is written). */
export async function writeExtract(cacheDir: string, threadId: string, rows: unknown[]): Promise<string> {
  await mkdir(cacheDir, { recursive: true });
  // a name of its own: a brief for the copy button and a move may read the same conversation at the same time
  const file = path.join(cacheDir, `${threadId}.${randomUUID().slice(0, 8)}.jsonl`);
  inUse.set(path.basename(file), Date.now());
  try {
    await writeFile(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { encoding: 'utf8', flag: 'wx' });
  } catch (e) {
    dropExtract(file);
    throw e;
  }
  return file;
}

/** Only what `writeExtract` made: any other path is left alone. */
export function dropExtract(file: string): void {
  if (inUse.delete(path.basename(file))) deleteFile(file);
}

/**
 * Copies of the databases and of conversations that nothing works with any more: a crash left them behind, or another
 * program held them when they were to go. At start, on a timer, and with `all` at exit, when nothing is read any more.
 */
export function sweepCache(dataDir: string, all = false): { copies: number; transcripts: number } {
  const out = { copies: 0, transcripts: 0 };
  const dir = ownFolder(dataDir, ...CACHE_FOLDER);
  if (!dir) return out;
  for (const kind of ['copies', 'transcripts'] as const) {
    for (const f of filesOf(dir, kind === 'copies' ? COPY_NAME : PREPARED_NAME)) {
      const since = inUse.get(f.name.replace(/-(?:wal|shm|journal)$/i, ''));
      if (!all && since !== undefined && Date.now() - since < IN_USE_MS) continue;
      if (deleteFile(f.path)) out[kind]++;
    }
  }
  return out;
}

async function projectCwd(row: Record<string, any>, state: GlobalStateDigest | null): Promise<string | null> {
  if (typeof row.cwd === 'string' && row.cwd) return row.cwd;
  const hint = state?.hints[row.thread_id];
  if (typeof hint === 'string') return hint;
  const assignment = state?.assignments[row.thread_id] as { projectId?: unknown } | undefined;
  for (const project of (state?.projects ?? []) as any[]) {
    if (project?.id === assignment?.projectId || (row.project_id && project?.chatGptBacking?.projectId === row.project_id)) {
      for (const p of Array.isArray(project.rootPaths) ? project.rootPaths : []) if (typeof p === 'string' && await exists(p)) return p;
    }
  }
  return null;
}
async function inHome(file: string, realHome: string | null): Promise<boolean> {
  if (!realHome || !/^rollout-.+\.jsonl(?:\.zst)?$/i.test(path.basename(file))) return false;
  try {
    const rel = path.relative(realHome, await realpath(file));
    return /^(sessions|archived_sessions)[\\/]/.test(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch { return false; }
}

async function rolloutFile(stored: unknown, home: string, realHome: string | null, id: string): Promise<string | null> {
  if (typeof stored !== 'string') return null;
  const match = /(?:^|[\\/])((?:sessions|archived_sessions)[\\/].+)$/.exec(stored);
  const candidates = [stored];
  if (match) {
    const pieces = match[1].split(/[\\/]/);
    if (pieces.every(s => s && s !== '..' && s !== '.' && !s.includes(':'))) candidates.push(path.join(home, ...pieces));
  }
  for (const file of candidates.flatMap(p => p.endsWith('.jsonl') ? [p, p + '.zst'] : [p])) {
    if (path.basename(file).includes(id) && await inHome(file, realHome)) return file;
  }
  return null;
}

export class CodexCatalog {
  private records: CodexTaskRecord[] = [];
  private signature = '';
  /** when the last read started (0 = never) */
  private readAt = 0;
  readonly home: string;
  readonly cacheDir: string;
  readonly accountId: string;
  readonly desktop: boolean;
  /** the shared reader of the home's global state (desktop catalog only) */
  readonly globalState: GlobalStateReader | null;
  /** number of reads (tests, diagnosis) */
  reads = 0;
  constructor(home: string, cacheDir: string, accountId: string, desktop: boolean, globalState?: GlobalStateReader | null) {
    this.home = home; this.cacheDir = cacheDir; this.accountId = accountId; this.desktop = desktop;
    this.globalState = desktop ? globalState ?? new GlobalStateReader(path.join(home, '.codex-global-state.json')) : null;
  }
  current(): CodexTaskRecord[] { return this.records; }
  find(id: string): CodexTaskRecord | null { return this.records.find(r => r.task.id === id) ?? null; }

  /** A Work thread whose last activity marker is older than 5 min is idle again (no re-read needed). */
  private expire(now: number): void {
    for (const r of this.records) {
      if (r.kind === 'work' && r.task.status === 'running' && (r.activeAt == null || now - r.activeAt >= ACTIVE_MS)) r.task = { ...r.task, status: 'idle' };
    }
  }

  /**
   * Read only when a source file's stat changed AND at least CATALOG_MIN_READ_MS passed since
   * the last read; `force` reads even without a change, but at
   * most once per CATALOG_FORCE_COALESCE_MS. Callers serialize (the provider keeps one refresh in flight).
   */
  async refresh(force = false, now = Date.now()): Promise<void> {
    const stateFile = path.join(this.home, 'state_5.sqlite');
    const appFile = path.join(this.home, 'sqlite', 'codex.db');
    const sources = [stateFile, stateFile + '-wal', ...(this.desktop ? [appFile, appFile + '-wal', path.join(this.home, '.codex-global-state.json')] : [])];
    const signature = (await Promise.all(sources.map(stamp))).join('|');
    const since = now - this.readAt;
    if (force ? this.readAt !== 0 && since < CATALOG_FORCE_COALESCE_MS : signature === this.signature || since < CATALOG_MIN_READ_MS) {
      this.expire(now);
      return;
    }
    this.readAt = now;
    this.reads++;
    const records: CodexTaskRecord[] = [];
    let failed = false;
    const local = await readDatabase(stateFile, this.cacheDir, db => db.prepare(
      "SELECT * FROM threads WHERE archived = 0 AND source IN ('cli', 'vscode', 'exec', 'atlas', 'chatgpt') ORDER BY updated_at DESC LIMIT 500",
    ).all() as Record<string, any>[]);
    if (!local && await exists(stateFile)) failed = true;
    await yieldLoop();
    let realHome: string | null = null;
    try { realHome = await realpath(this.home); } catch { realHome = null; }
    for (const row of local ?? []) {
      // (the table does not say reliably whether a user wrote in a thread)
      if (!UUID.test(row.id) || (row.agent_path && row.agent_path !== '/root') || row.attached_thread_parent_id) continue;
      const rolloutPath = await rolloutFile(row.rollout_path, this.home, realHome, row.id);
      records.push({ kind: 'local', hostId: 'local', rolloutPath, createdAt: row.created_at_ms ?? row.created_at * 1000,
        task: { id: row.id, accountId: this.accountId, title: row.name || row.title || row.preview || 'Codex', cwd: row.cwd || null,
          model: row.model ?? null, permissionMode: row.approval_mode ?? null, lastActivityAt: row.updated_at_ms ?? row.updated_at * 1000,
          status: 'idle', limit: null, transfer: null, transferable: !!rolloutPath, note: rolloutPath ? null : 'codex.transcript_unavailable' } });
    }
    if (this.desktop) {
      await yieldLoop();
      const work = await readDatabase(appFile, this.cacheDir, db => {
        const rows = db.prepare("SELECT * FROM local_thread_catalog WHERE source_kind = 'chatgpt' AND conversation_origin = 'tpp' AND missing_candidate = 0 ORDER BY source_updated_at DESC LIMIT 100").all() as Record<string, any>[];
        const active = new Map((db.prepare('SELECT thread_id, MAX(observed_at_ms) AS at FROM active_chat_turns WHERE observed_at_ms >= ? GROUP BY thread_id').all(now - ACTIVE_MS) as any[]).map(r => [r.thread_id, Number(r.at)]));
        return { rows, active };
      });
      if (!work && await exists(appFile)) failed = true;
      await yieldLoop();
      const state = await this.globalState!.read();
      // Never combine cached histories of different signed-in accounts. Current renderer scope
      // contains account/user pairs. If it is ambiguous, retain only local Codex conversations.
      const hosts = state?.owners ?? [];
      if (hosts.length === 1) for (const row of work?.rows ?? []) {
        if (!UUID.test(row.thread_id) || row.host_id !== hosts[0]) continue;
        const activeAt = work!.active.get(row.thread_id) ?? null;
        records.push({ kind: 'work', hostId: row.host_id, rolloutPath: null, createdAt: row.source_created_at * 1000, activeAt,
          task: { id: row.thread_id, accountId: this.accountId, title: row.display_title || 'Work', cwd: await projectCwd(row, state),
            model: null, permissionMode: null, lastActivityAt: row.source_updated_at * 1000,
            status: activeAt !== null && now - activeAt < ACTIVE_MS ? 'running' : 'idle', limit: null, transfer: null,
            transferable: false, note: 'codex.work_open_only' } });
      }
    }
    if (failed) return; // Keep the last complete snapshot during a checkpoint or an unreadable DB.
    this.records = records.sort((a, b) => b.task.lastActivityAt - a.task.lastActivityAt);
    this.signature = signature;
  }
}

export function taskUrl(record: CodexTaskRecord): string {
  if (!UUID.test(record.task.id)) throw new Error('transfer.task_missing');
  const url = new URL(`codex://threads/${record.task.id}`);
  if (record.kind === 'work') url.searchParams.set('hostId', record.hostId);
  return url.toString();
}
