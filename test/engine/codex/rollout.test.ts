import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { RolloutReader, findNewestRollout, readRolloutRateLimits } from '../../../src/engine/codex/rollout.ts';
import { mapBuckets } from '../../../src/engine/codex/mapping.ts';
import { tempDir } from './helpers.ts';

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const RESET_S = Math.floor(NOW / 1000) + 2 * 86400;

function tokenCount(ts: string, rl: unknown): string {
  return JSON.stringify({
    timestamp: ts, type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1 } }, rate_limits: rl },
  });
}

const codexRl = (pct: number) => ({
  limit_id: 'codex', limit_name: null,
  primary: { used_percent: pct, window_minutes: 10080, resets_at: RESET_S },
  secondary: null, credits: { has_credits: false, unlimited: false, balance: '0' },
  individual_limit: null, spend_control_reached: null, plan_type: 'plus', rate_limit_reached_type: null,
});

function makeHome(): { sessions: string; newest: string; older: string; plain: string } {
  const home = tempDir('rollout');
  const sessions = join(home, 'sessions');
  // the newest by mtime sits in an OLDER day folder (a long thread keeps writing into its start day)
  const dOld = join(sessions, '2026', '10', '05');
  const dNew = join(sessions, '2026', '10', '20');
  mkdirSync(dOld, { recursive: true });
  mkdirSync(dNew, { recursive: true });
  const bigLine = JSON.stringify({ timestamp: '2026-10-20T09:00:00.000Z', type: 'response_item', payload: { text: 'x'.repeat(300_000) } });
  const lines = [
    JSON.stringify({ timestamp: '2026-10-20T08:00:00.000Z', type: 'session_meta', payload: {} }),
    tokenCount('2026-10-20T08:01:00.000Z', null),
    tokenCount('2026-10-20T08:02:00.000Z', codexRl(50)),
    'not json at all {"token_count" "rate_limits"',
    bigLine,
    tokenCount('2026-10-20T08:03:00.000Z', {
      limit_id: 'codex_second', limit_name: 'GPT-5.3-Codex-Spark',
      primary: { used_percent: 12, window_minutes: 300, resets_at: RESET_S }, secondary: { used_percent: 30, window_minutes: 10080, resets_at: RESET_S },
      plan_type: 'plus', rate_limit_reached_type: null,
    }),
    tokenCount('2026-10-20T15:30:00.250Z', codexRl(80)),
    JSON.stringify({ timestamp: '2026-10-20T15:31:00.000Z', type: 'event_msg', payload: { type: 'task_complete' } }),
  ];
  const newest = join(dOld, 'rollout-2026-10-05T12-00-00-aaaa.jsonl.zst');
  writeFileSync(newest, zstdCompressSync(Buffer.from(lines.join('\n') + '\n')));
  const older = join(dNew, 'rollout-2026-10-20T11-00-00-bbbb.jsonl.zst');
  writeFileSync(older, zstdCompressSync(Buffer.from(tokenCount('2026-10-20T11:00:00.000Z', codexRl(1)) + '\n')));
  const plain = join(dNew, 'rollout-2026-10-20T10-00-00-cccc.jsonl');
  writeFileSync(plain, tokenCount('2026-10-20T10:00:00.000Z', codexRl(2))); // no trailing newline
  utimesSync(older, new Date(NOW - 3 * 3600_000), new Date(NOW - 3 * 3600_000));
  utimesSync(plain, new Date(NOW - 2 * 3600_000), new Date(NOW - 2 * 3600_000));
  utimesSync(newest, new Date(NOW - 3600_000), new Date(NOW - 3600_000));
  writeFileSync(join(dNew, 'notes.txt'), 'ignored');
  return { sessions, newest, older, plain };
}

test('picks the newest rollout by mtime and keeps the last snapshot per limit id', async () => {
  const h = makeHome();
  const f = await findNewestRollout(h.sessions);
  assert.equal(f?.path, h.newest);
  const r = await readRolloutRateLimits(f!);
  assert.equal(r.dataAt, Date.parse('2026-10-20T15:30:00.250Z'));
  assert.deepEqual(r.buckets.map((b) => [b.limitId, b.primary?.usedPercent]), [['codex', 80], ['codex_second', 12]]);
  const w = mapBuckets(r.buckets, NOW);
  assert.deepEqual(w.map((x) => [x.id, x.kind, x.usedPercent]), [
    ['codex:10080', 'weekly', 80],
    ['codex:codex_second:300', 'other', 12],
    ['codex:codex_second:10080', 'weekly_model', 30],
  ]);
});

test('plain .jsonl is read too; missing folder gives null', async () => {
  const h = makeHome();
  utimesSync(h.plain, new Date(NOW), new Date(NOW));
  const f = await findNewestRollout(h.sessions);
  assert.equal(f?.path, h.plain);
  const r = await readRolloutRateLimits(f!);
  assert.equal(r.buckets[0].primary?.usedPercent, 2);
  assert.equal(await findNewestRollout(join(h.sessions, 'nope')), null);
});

test('RolloutReader rescans at most every 60 s and re-reads only changed files', async () => {
  const h = makeHome();
  let now = NOW;
  const reader = new RolloutReader(h.sessions, () => now);
  const a = await reader.refresh();
  assert.equal(a?.buckets[0].primary?.usedPercent, 80);
  // newer file appears, but within 60 s nothing is rescanned
  utimesSync(h.older, new Date(NOW + 1000), new Date(NOW + 1000));
  now += 30_000;
  assert.equal(await reader.refresh(), a);
  now += 31_000;
  const b = await reader.refresh();
  assert.equal(b?.file.path, h.older);
  assert.equal(b?.buckets[0].primary?.usedPercent, 1);
  // unchanged file on the next scan: same object (no re-read)
  now += 61_000;
  assert.equal(await reader.refresh(), b);
  assert.equal(reader.current(), b);
});
