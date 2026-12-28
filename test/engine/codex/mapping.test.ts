import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  blockedUntilFromWindows, bucketsFromReadResult, healthFromWindows, mapBuckets, mergeRateLimitsUpdate,
  normalizeRolloutSnapshot, normalizeWireSnapshot, planFromBuckets, toEpochMs,
} from '../../../src/engine/codex/mapping.ts';
import type { NormBucket } from '../../../src/engine/codex/mapping.ts';

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const FUTURE_S = Math.floor(NOW / 1000) + 3 * 86400;

function bucket(p: Partial<NormBucket>): NormBucket {
  return { limitId: 'codex', limitName: null, primary: null, secondary: null, planType: null, reachedType: null, ...p };
}

test('main bucket with only a weekly window (rollout snake_case)', () => {
  const b = normalizeRolloutSnapshot({
    limit_id: 'codex', limit_name: null,
    primary: { used_percent: 80, window_minutes: 10080, resets_at: FUTURE_S },
    secondary: null, credits: { has_credits: false, unlimited: false, balance: '0' },
    individual_limit: null, spend_control_reached: null, plan_type: 'plus', rate_limit_reached_type: null,
  });
  assert.ok(b);
  const w = mapBuckets([b], NOW);
  assert.deepEqual(w, [{ id: 'codex:10080', kind: 'weekly', model: null, windowMinutes: 10080, usedPercent: 80, resetsAt: FUTURE_S * 1000, exhausted: false }]);
  assert.equal(healthFromWindows(w), 'warn');
  assert.equal(planFromBuckets([b]), 'plus');
});

test('main bucket with 5 h + weekly: labels come from window length, not from primary/secondary', () => {
  // weekly in primary, 5 h in secondary: still session + weekly
  const w = mapBuckets([bucket({
    primary: { usedPercent: 30, windowMinutes: 10080, resetsAt: NOW + 86400_000 },
    secondary: { usedPercent: 60, windowMinutes: 300, resetsAt: NOW + 3600_000 },
  })], NOW);
  assert.deepEqual(w.map((x) => [x.id, x.kind]), [['codex:10080', 'weekly'], ['codex:300', 'session']]);
  assert.equal(healthFromWindows(w), 'ok');
});

test('per-model bucket: weekly_model + other with the model name', () => {
  const w = mapBuckets([bucket({
    limitId: 'codex_second', limitName: 'GPT-5.3-Codex-Spark',
    primary: { usedPercent: 10, windowMinutes: 300, resetsAt: NOW + 3600_000 },
    secondary: { usedPercent: 20, windowMinutes: 10080, resetsAt: NOW + 86400_000 },
  })], NOW);
  assert.deepEqual(w.map((x) => [x.id, x.kind, x.model]), [
    ['codex:codex_second:300', 'other', 'GPT-5.3-Codex-Spark'],
    ['codex:codex_second:10080', 'weekly_model', 'GPT-5.3-Codex-Spark'],
  ]);
});

test('unusual window length becomes other; near-values are tolerated', () => {
  const w = mapBuckets([bucket({
    primary: { usedPercent: 1, windowMinutes: 1440, resetsAt: null },
    secondary: { usedPercent: 2, windowMinutes: 10079, resetsAt: null },
  })], NOW);
  assert.deepEqual(w.map((x) => [x.id, x.kind]), [['codex:1440', 'other'], ['codex:10079', 'weekly']]);
});

test('exhausted from used_percent >= 100 (clamped) and from the reached-type field', () => {
  const a = mapBuckets([bucket({ primary: { usedPercent: 120, windowMinutes: 10080, resetsAt: NOW + 1000 } })], NOW);
  assert.equal(a[0].usedPercent, 100);
  assert.equal(a[0].exhausted, true);
  assert.equal(healthFromWindows(a), 'exhausted');
  assert.equal(blockedUntilFromWindows(a), NOW + 1000);
  const b = mapBuckets([bucket({ reachedType: 'workspace_member_usage_limit_reached', primary: { usedPercent: 50, windowMinutes: 10080, resetsAt: NOW + 5000 } })], NOW);
  assert.equal(b[0].exhausted, true);
});

test('bucket without windows: skipped, unless it reports a reached limit', () => {
  assert.deepEqual(mapBuckets([bucket({ limitId: 'premium' })], NOW), []);
  const w = mapBuckets([bucket({ limitId: 'premium', reachedType: 'rate_limit_reached' })], NOW);
  assert.deepEqual(w, [{ id: 'codex:premium', kind: 'other', model: 'premium', windowMinutes: null, usedPercent: null, resetsAt: null, exhausted: true }]);
});

test('a window whose reset passed reports unknown numbers', () => {
  const w = mapBuckets([bucket({ primary: { usedPercent: 99, windowMinutes: 10080, resetsAt: NOW - 1 } })], NOW);
  assert.deepEqual(w[0], { id: 'codex:10080', kind: 'weekly', model: null, windowMinutes: 10080, usedPercent: null, resetsAt: null, exhausted: false });
  assert.equal(healthFromWindows(w), 'unknown');
});

test('health thresholds: 74 ok, 75 warn, none unknown', () => {
  const mk = (p: number) => mapBuckets([bucket({ primary: { usedPercent: p, windowMinutes: 10080, resetsAt: null } })], NOW);
  assert.equal(healthFromWindows(mk(74)), 'ok');
  assert.equal(healthFromWindows(mk(75)), 'warn');
  assert.equal(healthFromWindows([]), 'unknown');
});

test('toEpochMs accepts seconds and ms', () => {
  assert.equal(toEpochMs(1796800000), 1796800000000);
  assert.equal(toEpochMs(1796800000000), 1796800000000);
  assert.equal(toEpochMs(null), null);
  assert.equal(toEpochMs(0), null);
});

test('wire read result: rateLimitsByLimitId plus top-level, no duplicates', () => {
  const res = {
    rateLimits: { limitId: 'codex', primary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: FUTURE_S }, planType: 'pro' },
    rateLimitsByLimitId: {
      codex: { limitId: 'codex', primary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: FUTURE_S } },
      other_model: { limitName: 'Other', primary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: FUTURE_S } },
    },
  };
  const b = bucketsFromReadResult(res);
  assert.deepEqual(b.map((x) => x.limitId), ['codex', 'other_model']);
  const w = mapBuckets(b, NOW);
  assert.deepEqual(w.map((x) => [x.id, x.kind, x.model]), [['codex:10080', 'weekly', null], ['codex:other_model:10080', 'weekly_model', 'Other']]);
  // top-level only
  const onlyTop = bucketsFromReadResult({ rateLimits: { primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: FUTURE_S } } });
  assert.equal(onlyTop.length, 1);
  assert.equal(onlyTop[0].limitId, 'codex');
  assert.equal(normalizeWireSnapshot(null), null);
});

test('sparse update merges into the last full read without losing fields', () => {
  const full = {
    rateLimits: { limitId: 'codex', primary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: FUTURE_S }, planType: 'pro' },
    rateLimitsByLimitId: {
      codex: { limitId: 'codex', primary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: FUTURE_S } },
      spark: { limitId: 'spark', primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: FUTURE_S } },
    },
    accountId: 'abc',
  };
  const m1 = mergeRateLimitsUpdate(full, { rateLimits: { limitId: 'codex', primary: { usedPercent: 91 }, secondary: null } }) as typeof full;
  assert.equal(m1.rateLimits.primary.usedPercent, 91);
  assert.equal(m1.rateLimits.primary.windowDurationMins, 10080);
  assert.equal(m1.rateLimits.primary.resetsAt, FUTURE_S);
  assert.equal(m1.rateLimits.planType, 'pro');
  assert.equal(m1.rateLimitsByLimitId.codex.primary.usedPercent, 91);
  assert.equal(m1.rateLimitsByLimitId.spark.primary.usedPercent, 10);
  assert.equal(full.rateLimits.primary.usedPercent, 42, 'input not mutated');
  // update without limitId goes to the top-level bucket
  const m2 = mergeRateLimitsUpdate(full, { rateLimits: { primary: { usedPercent: 50 } } }) as typeof full;
  assert.equal(m2.rateLimits.primary.usedPercent, 50);
  // update for a per-model bucket
  const m3 = mergeRateLimitsUpdate(full, { rateLimits: { limitId: 'spark', primary: { usedPercent: 77 } } }) as typeof full;
  assert.equal(m3.rateLimitsByLimitId.spark.primary.usedPercent, 77);
  assert.equal(m3.rateLimitsByLimitId.spark.primary.windowDurationMins, 300);
  assert.equal(m3.rateLimits.primary.usedPercent, 42);
  // garbage update: unchanged
  assert.equal(mergeRateLimitsUpdate(full, { nope: 1 }), full);
});
