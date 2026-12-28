// Read-only fallback: the last rate-limit snapshot in the newest Codex rollout of the DEFAULT home.
//
// Files: <home>\sessions\YYYY\MM\DD\rollout-*.jsonl.zst (zstd, Node 24 zlib) or plain .jsonl.
// The newest file is picked by mtime (a thread started days ago keeps writing into its own day
// folder), and only that one file is read, streamed line by line (a file can decompress to
// hundreds of MB, with single lines of several MB). Nothing is ever written under the default home.

import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createZstdDecompress } from 'node:zlib';
import { normalizeRolloutSnapshot } from './mapping.ts';
import type { NormBucket } from './mapping.ts';

export interface RolloutFile { path: string; mtimeMs: number; size: number; }

export interface RolloutRateLimits {
  file: RolloutFile;
  buckets: NormBucket[];         // the last snapshot of every limit id seen in the file
  dataAt: number | null;         // timestamp of the newest token_count line that carried rate limits
}

const ROLLOUT_RE = /^rollout-.*\.jsonl(\.zst)?$/i;

/** Newest rollout under `sessionsDir` by mtime (depth <= 4: YYYY/MM/DD/file). null when none. */
export async function findNewestRollout(sessionsDir: string): Promise<RolloutFile | null> {
  let best: RolloutFile | null = null;
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 4) await walk(p, depth + 1);
      } else if (e.isFile() && ROLLOUT_RE.test(e.name)) {
        try {
          const s = await stat(p);
          if (!best || s.mtimeMs > best.mtimeMs) best = { path: p, mtimeMs: s.mtimeMs, size: s.size };
        } catch {
          // vanished between readdir and stat
        }
      }
    }
  };
  await walk(sessionsDir, 1);
  return best;
}

/** Stream one rollout file and keep the last rate_limits per limit id. */
export async function readRolloutRateLimits(file: RolloutFile): Promise<RolloutRateLimits> {
  const byId = new Map<string, NormBucket>();
  let dataAt: number | null = null;
  const handleLine = (line: string): void => {
    if (!line.includes('"token_count"') || !line.includes('"rate_limits"')) return;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof o !== 'object' || o === null) return;
    const rec = o as { type?: unknown; timestamp?: unknown; payload?: { type?: unknown; rate_limits?: unknown } };
    if (rec.type !== 'event_msg' || rec.payload?.type !== 'token_count') return;
    const b = normalizeRolloutSnapshot(rec.payload.rate_limits);
    if (!b) return;
    byId.set(b.limitId ?? 'codex', b);
    const ts = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
    if (Number.isFinite(ts)) dataAt = ts;
  };

  await new Promise<void>((resolve, reject) => {
    const src = createReadStream(file.path);
    const stream = /\.zst$/i.test(file.path) ? src.pipe(createZstdDecompress()) : src;
    src.on('error', reject);
    stream.on('error', reject);
    stream.setEncoding('utf8');
    let rest = '';
    stream.on('data', (chunk: string) => {
      let start = 0;
      let i = chunk.indexOf('\n');
      if (i < 0) {
        rest += chunk;
        return;
      }
      handleLine(rest + chunk.slice(0, i));
      rest = '';
      start = i + 1;
      while ((i = chunk.indexOf('\n', start)) >= 0) {
        handleLine(chunk.slice(start, i));
        start = i + 1;
      }
      rest = chunk.slice(start);
    });
    stream.on('end', () => {
      if (rest) handleLine(rest);
      resolve();
    });
  });

  return { file, buckets: [...byId.values()], dataAt };
}

/**
 * Caching reader: rescans the folder at most every `scanIntervalMs` and re-reads a file only
 * when its path, mtime or size changed.
 */
export class RolloutReader {
  sessionsDir: string;
  scanIntervalMs: number;
  now: () => number;
  private lastScanAt = -Infinity;
  private last: RolloutRateLimits | null = null;
  private inflight: Promise<RolloutRateLimits | null> | null = null;

  constructor(sessionsDir: string, now: () => number, scanIntervalMs = 60_000) {
    this.sessionsDir = sessionsDir;
    this.now = now;
    this.scanIntervalMs = scanIntervalMs;
  }

  current(): RolloutRateLimits | null {
    return this.last;
  }

  async refresh(force = false): Promise<RolloutRateLimits | null> {
    if (this.inflight) return this.inflight;
    if (!force && this.now() - this.lastScanAt < this.scanIntervalMs) return this.last;
    this.lastScanAt = this.now();
    this.inflight = (async () => {
      const f = await findNewestRollout(this.sessionsDir);
      if (!f) {
        this.last = null;
        return null;
      }
      const prev = this.last?.file;
      if (prev && prev.path === f.path && prev.mtimeMs === f.mtimeMs && prev.size === f.size) return this.last;
      this.last = await readRolloutRateLimits(f);
      return this.last;
    })();
    try {
      return await this.inflight;
    } finally {
      this.inflight = null;
    }
  }
}
