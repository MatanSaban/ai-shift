import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyLimit, parseResetTime, zonedTimeToEpoch } from '../../../src/engine/claude/limits.ts';

const TZ = 'Asia/Jerusalem';

test('classifyLimit: session / weekly / per-model / spend / other; non-limit errors are null', () => {
  assert.deepEqual(classifyLimit("You've hit your session limit · resets 3:45pm (Asia/Jerusalem)"), { kind: 'session', model: null });
  assert.deepEqual(classifyLimit("You've hit your weekly limit · resets Nov 24, 10am (Asia/Jerusalem)"), { kind: 'weekly', model: null });
  assert.deepEqual(classifyLimit("You've hit your monthly spend limit · raise it at claude.ai/settings/usage?from=cc_cli_limit_message · your weekly limit resets 7am (Asia/Jerusalem)"), { kind: 'spend', model: null });
  assert.deepEqual(classifyLimit("You've hit your monthly spend limit · raise it at claude.ai/settings/usage?from=cc_cli_limit_message"), { kind: 'spend', model: null });
  assert.deepEqual(classifyLimit("You've reached your Fable limit. Switch to another model, or manage usage credits"), { kind: 'model', model: 'Fable' });
  assert.deepEqual(classifyLimit("You've reached your Fable 5 limit. Run /usage-credits to continue"), { kind: 'model', model: 'Fable 5' });
  assert.deepEqual(classifyLimit("You've reached your usage limit."), { kind: 'other', model: null });
  assert.equal(classifyLimit("API Error: This request would exceed your account's rate limit. Please try again later."), null);
  assert.equal(classifyLimit('API Error: 529 Overloaded'), null);
  assert.equal(classifyLimit("API Error: Fable 5's safeguards flagged this message"), null);
  assert.equal(classifyLimit('getaddrinfo ENOTFOUND api.anthropic.com'), null);
  assert.equal(classifyLimit(''), null);
  assert.equal(classifyLimit(null), null);
});

test('zonedTimeToEpoch handles winter and summer time', () => {
  assert.equal(new Date(zonedTimeToEpoch(2026, 12, 9, 8, 0, TZ)).toISOString(), '2026-12-09T06:00:00.000Z'); // UTC+2
  assert.equal(new Date(zonedTimeToEpoch(2026, 7, 1, 9, 30, TZ)).toISOString(), '2026-07-01T06:30:00.000Z'); // UTC+3
});

test('parseResetTime: "Mon D, Hpm (Zone)" forms relative to the message time', () => {
  const ref = Date.parse('2026-11-19T10:00:00Z');
  assert.equal(parseResetTime("You've hit your weekly limit · resets Nov 24, 10am (Asia/Jerusalem)", ref), Date.parse('2026-11-24T08:00:00Z'));
  assert.equal(parseResetTime('resets Dec 9, 7:30am (Asia/Jerusalem)', Date.parse('2026-12-05T12:00:00Z')), Date.parse('2026-12-09T05:30:00Z'));
  assert.equal(parseResetTime('resets Jul 14, 11am (Asia/Jerusalem)', Date.parse('2026-07-10T10:00:00Z')), Date.parse('2026-07-14T08:00:00Z'));
  // a January date seen in late December belongs to the next year
  assert.equal(parseResetTime('resets Jan 2, 9am (Asia/Jerusalem)', Date.parse('2026-12-30T10:00:00Z')), Date.parse('2027-01-02T07:00:00Z'));
});

test('parseResetTime: time-only forms are the next occurrence', () => {
  const ref = Date.parse('2026-10-05T09:00:00Z'); // 12:00 in the zone: today's 7am has passed
  assert.equal(parseResetTime('· your weekly limit resets 7am (Asia/Jerusalem)', ref), Date.parse('2026-10-06T04:00:00Z'));
  assert.equal(parseResetTime('resets 3:45pm (Asia/Jerusalem)', Date.parse('2026-12-05T10:00:00Z')), Date.parse('2026-12-05T13:45:00Z'));
  // without a zone the default (machine) zone is used
  assert.equal(parseResetTime('resets 3:45pm', Date.parse('2026-12-05T10:00:00Z'), TZ), Date.parse('2026-12-05T13:45:00Z'));
  assert.equal(parseResetTime('resets 3:45pm', Date.parse('2026-12-05T10:00:00Z'), 'UTC'), Date.parse('2026-12-05T15:45:00Z'));
  assert.equal(parseResetTime('resets 12am (Asia/Jerusalem)', Date.parse('2026-12-05T10:00:00Z')), Date.parse('2026-12-05T22:00:00Z'));
  assert.equal(parseResetTime('resets 21:30 (Asia/Jerusalem)', Date.parse('2026-12-05T10:00:00Z')), Date.parse('2026-12-05T19:30:00Z'));
});

test('parseResetTime: relative and unparseable forms', () => {
  const ref = Date.parse('2026-12-05T10:00:00Z');
  assert.equal(parseResetTime('resets in 2h 30m', ref), ref + 150 * 60_000);
  assert.equal(parseResetTime("You've hit your monthly spend limit · raise it at claude.ai/settings/usage", ref), null);
  assert.equal(parseResetTime('resets soon', ref), null);
  assert.equal(parseResetTime('resets 5', ref), null);
  assert.equal(parseResetTime(null, ref), null);
});
