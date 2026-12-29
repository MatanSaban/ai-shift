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

test('parseResetTime: a year in the text counts, whatever the reference is, and is never taken for the hour', () => {
  const ref = Date.parse('2026-12-29T11:00:00Z');
  const at = Date.parse('2027-01-04T19:00:00Z');
  // the lines as Claude Code 2.1.357 printed them
  assert.equal(parseResetTime('Current week (all models): 10% used · day 1 of 7 · resets Jan 4, 2027, 9pm (Asia/Jerusalem)', ref), at);
  assert.equal(parseResetTime('Current week (Fable): 17% used · resets Jan 4, 2027, 9pm (Asia/Jerusalem)', ref), at);
  for (const form of ['Jan 4, 2027 at 9pm', 'Jan 4 2027, 9pm', 'Jan 4 2027 9pm', 'January 4th, 2027, 9:00 PM', 'Jan. 4, 2027, 21:00', 'on Jan 4, 2027, 9pm']) {
    assert.equal(parseResetTime(`resets ${form} (Asia/Jerusalem)`, ref), at, form);
  }
  assert.equal(parseResetTime('resets Jan 4 2027, 9:30pm (Asia/Jerusalem)', ref), at + 30 * 60_000);
  assert.equal(parseResetTime('resets Jan 4, 2027, 9pm', ref, 'UTC'), Date.parse('2027-01-04T21:00:00Z'), 'without a zone: the one of the PC');
  // midnight and noon
  assert.equal(parseResetTime('resets Jan 1, 2027, 12am (Asia/Jerusalem)', ref), Date.parse('2026-12-31T22:00:00Z'));
  assert.equal(parseResetTime('resets Jan 1, 2027, 12pm (Asia/Jerusalem)', ref), Date.parse('2027-01-01T10:00:00Z'));
  // the printed year wins over what would be near
  assert.equal(parseResetTime('resets Jan 4, 2028, 9pm (Asia/Jerusalem)', ref), Date.parse('2028-01-04T19:00:00Z'));
  assert.equal(parseResetTime('resets Jan 4, 2026, 9pm (Asia/Jerusalem)', ref), Date.parse('2026-01-04T19:00:00Z'));
  // across the year without a printed one: as before
  assert.equal(parseResetTime('resets Jan 4, 9pm (Asia/Jerusalem)', ref), at);
  assert.equal(parseResetTime('resets Jan 4 at 9pm (Asia/Jerusalem)', ref), at);
  assert.equal(parseResetTime('resets Dec 31, 11pm (Asia/Jerusalem)', Date.parse('2027-01-01T10:00:00Z')), Date.parse('2026-12-31T21:00:00Z'), 'a day ago, not in a year');
  // a date without a time, and digits that are none
  for (const text of ['resets Jan 4, 2027', 'resets Jan 4, 2027 (Asia/Jerusalem)', 'resets Jan 4 2027', 'resets 2027', 'resets Jan 4, 2027, 13pm', 'resets Jan 4, 2027, 25:00', 'resets Jan 40, 2027, 9pm', 'resets Jan 4, 20279pm', 'resets ,, 9']) {
    assert.equal(parseResetTime(text, ref), null, text);
  }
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
