import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSessionRecord, detectStatus } from '../../../src/engine/claude/sessions.ts';
import { parsePlanUsageHistory, newestSample, historyWindow } from '../../../src/engine/claude/history.ts';
import { parseUsageText, parseUsageJson, CliUsagePoller, USAGE_ARGS } from '../../../src/engine/claude/cliUsage.ts';
import { findQuotaInfo, readTailLines, encodeProjectDir, TranscriptLocator } from '../../../src/engine/claude/transcript.ts';
import { cleanClaudeEnv } from '../../../src/engine/claude/probe.ts';
import type { ProbeRunner } from '../../../src/engine/claude/probe.ts';
import { isPlanRequest, OLD_CLI } from './fixture.ts';
import { tempDir } from '../core/tmp.ts';

const T0 = Date.parse('2026-11-19T10:00:00Z');

function rec(o: Record<string, unknown>) {
  return parseSessionRecord({ sessionId: 'local_x', cliSessionId: '11111111-2222-4333-8444-555555555555', title: 'Demo', cwd: 'C:\\work\\demo', createdAt: T0 - 3600_000, lastActivityAt: T0, model: 'm', permissionMode: 'acceptEdits', isArchived: false, ...o }, T0)!;
}

test('session status: running / limit_stopped / idle', () => {
  assert.equal(detectStatus(rec({ turnOpenAt: T0 - 1000 })).status, 'running');
  const lim = detectStatus(rec({ error: "You've hit your weekly limit · resets Nov 24, 10am (Asia/Jerusalem)", errorAt: T0, lastTurnEdgeAt: T0, latestUserFrameAt: T0 - 600_000, lastActivityAt: T0 + 5 * 3600_000 }));
  assert.equal(lim.status, 'limit_stopped', 'lastActivityAt moving later (focus, title) does not clear the stop');
  assert.equal(lim.limit?.kind, 'weekly');
  assert.equal(lim.limit?.at, T0);
  // a new turn after the stop: no longer stopped even though `error` is still in the record
  assert.equal(detectStatus(rec({ error: "You've hit your weekly limit · resets Nov 24, 10am (Asia/Jerusalem)", errorAt: T0, lastTurnEdgeAt: T0 + 60_000 })).status, 'idle');
  assert.equal(detectStatus(rec({ error: "You've hit your weekly limit", errorAt: T0, latestUserFrameAt: T0 + 60_000 })).status, 'idle');
  // a turn open wins over an old error
  assert.equal(detectStatus(rec({ error: "You've hit your weekly limit", errorAt: T0, turnOpenAt: T0 + 1000 })).status, 'running');
  // non-limit errors and errors without errorAt are idle
  assert.equal(detectStatus(rec({ error: 'API Error: 529 Overloaded', errorAt: T0 })).status, 'idle');
  assert.equal(detectStatus(rec({ error: "You've hit your session limit" })).status, 'idle');
  assert.equal(detectStatus(rec({})).status, 'idle');
});

test('parseSessionRecord: tolerant of missing fields, rejects non-records', () => {
  assert.equal(parseSessionRecord(null, 1), null);
  assert.equal(parseSessionRecord({ title: 'no id' }, 1), null);
  const r = parseSessionRecord({ cliSessionId: 'abc', folderPlace: { cwd: 'D:\\x' } }, 42)!;
  assert.equal(r.cwd, 'D:\\x');
  assert.equal(r.lastActivityAt, 42);
  assert.equal(r.archived, false);
  assert.equal(r.originCwd, null);
  assert.equal(parseSessionRecord({ cliSessionId: 'abc', cwd: 'D:\\x\\tree', originCwd: 'D:\\x' }, 1)!.originCwd, 'D:\\x');
  assert.equal(parseSessionRecord({ cliSessionId: 'abc', folderPlace: { cwd: 'D:\\x\\tree', origin: { cwd: 'D:\\x' } } }, 1)!.originCwd, 'D:\\x');
  assert.equal(parseSessionRecord({ cliSessionId: 'abc', isArchived: true }, 1)!.archived, true);
});

test('plan-usage-history: newest sample per org, garbage tolerated', () => {
  const text = JSON.stringify({ version: 2, samples: [
    { t: 1000, org: 'a0a0a0a0-1', u: { sd: 10 } },
    { t: 3000, org: 'a0a0a0a0-1', u: { sd: 30 } },
    { t: 5000, org: 'b0b0b0b0-2', u: { sd: 99 } },
    { t: 'x', org: 'a0a0a0a0-1', u: { sd: 50 } },
    { t: 6000, org: 'a0a0a0a0-1', u: {} },
    null,
  ] });
  const s = parsePlanUsageHistory(text);
  assert.equal(s.length, 4, 'bad t and null entries dropped, a sample without sd kept as null');
  assert.deepEqual(newestSample(s, 'a0a0a0a0-1'), { t: 3000, org: 'a0a0a0a0-1', sd: 30 });
  assert.equal(newestSample(s, 'a0a0a0a0')!.sd, 30, '8-char prefix works');
  assert.equal(newestSample(s, null)!.sd, 99);
  assert.equal(newestSample(s, 'cccccccc'), null);
  assert.deepEqual(parsePlanUsageHistory('{broken'), []);
  const w = historyWindow({ t: 1, org: 'x', sd: 100 });
  assert.equal(w.id, 'seven_day');
  assert.equal(w.kind, 'weekly');
  assert.equal(w.exhausted, true);
});

const USAGE_TEXT = `You are currently using your subscription to power your Claude Code usage

Current session: 12% used · resets 3:45pm (Asia/Jerusalem)
Current week (all models): 30% used · resets Dec 9, 8am (Asia/Jerusalem)
Current week (Fable): 20% used · resets Dec 9, 7:30am (Asia/Jerusalem)

What's contributing to your usage?
Last 24h · 200 requests · 4 sessions
  50%  Run fewer sessions at once · up to 3 at once
  Top subagents: agent-a 40%, agent-b 10%`;

test('cli /usage text: windows, kinds, reset times; recommendation lines ignored', () => {
  const ref = Date.parse('2026-12-05T10:00:00Z');
  const w = parseUsageText(USAGE_TEXT, ref, 'Asia/Jerusalem');
  assert.deepEqual(w.map((x) => [x.id, x.kind, x.model, x.usedPercent]), [
    ['five_hour', 'session', null, 12],
    ['seven_day', 'weekly', null, 30],
    ['seven_day_fable', 'weekly_model', 'Fable', 20],
  ]);
  assert.equal(w[0].resetsAt, Date.parse('2026-12-05T13:45:00Z'));
  assert.equal(w[1].resetsAt, Date.parse('2026-12-09T06:00:00Z'));
  assert.equal(w[2].resetsAt, Date.parse('2026-12-09T05:30:00Z'));
  // format drift: no reset part, "% left", a 100 % window
  const d = parseUsageText('Current week (all models): 100% used\nCurrent session: 30% left · resets in 2h', ref);
  assert.equal(d[0].exhausted, true);
  assert.equal(d[0].resetsAt, null);
  assert.equal(d[1].usedPercent, 70);
  assert.equal(d[1].resetsAt, ref + 2 * 3600_000);
});

test('cli /usage text: the lines as they are when the week ends in the next year', () => {
  const ref = Date.parse('2026-12-29T11:00:00Z');
  const text = `You are currently using your subscription to power your Claude Code usage

Current week (all models): 10% used · day 1 of 7 · resets Jan 4, 2027, 9pm (Asia/Jerusalem)
Current week (Fable): 17% used · resets Jan 4, 2027, 9pm (Asia/Jerusalem)`;
  const at = Date.parse('2027-01-04T19:00:00Z');
  assert.deepEqual(parseUsageText(text, ref).map((x) => [x.id, x.usedPercent, x.resetsAt]), [['seven_day', 10, at], ['seven_day_fable', 17, at]]);
});

test('cli /usage json: local command accepted, a model turn trips the breaker', () => {
  const ok = parseUsageJson(JSON.stringify({ type: 'result', num_turns: 0, total_cost_usd: 0, local_command: 'usage', result: USAGE_TEXT }), Date.now());
  assert.equal(ok.ok, true);
  assert.equal(ok.windows.length, 3);
  const fwd = parseUsageJson(JSON.stringify({ type: 'result', num_turns: 1, total_cost_usd: 0.5, result: 'answered as a prompt' }), Date.now());
  assert.equal(fwd.forwarded, true);
  assert.equal(parseUsageJson('garbage', Date.now()).reason, 'not_json');
  assert.equal(parseUsageJson(JSON.stringify({ num_turns: 0, local_command: 'usage', result: 'nothing useful' }), Date.now()).ok, false);
  assert.deepEqual(USAGE_ARGS.slice(0, 2), ['-p', '/usage']);
  assert.ok(USAGE_ARGS.includes('--no-session-persistence'));
});

test('CliUsagePoller: interval and on-demand limits, seat env, breaker persists per CLI version', async () => {
  const dataDir = tempDir('shift-cu-');
  let now = 1_000_000;
  const calls: Array<Record<string, string>> = [];
  let reply = JSON.stringify({ num_turns: 0, total_cost_usd: 0, local_command: 'usage', result: USAGE_TEXT });
  const probe: ProbeRunner = async (_f, args, o) => { if (isPlanRequest(args)) return OLD_CLI; calls.push(o.env); return { code: 0, stdout: reply, stderr: '', timedOut: false }; };
  let updates = 0;
  const mk = () => new CliUsagePoller({ enabled: true, dataDir, env: { PATH: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'secret', CLAUDE_CONFIG_DIR: 'C:\\other' }, probe, now: () => now, log: () => {}, resolveCli: () => ({ path: 'claude.exe', version: '2.0.0' }), onUpdate: () => updates++, intervalMs: 60_000 });
  const p = mk();
  assert.equal(p.intervalMs, 5 * 60_000, 'never faster than 5 minutes');
  p.setSeats([{ key: 'claude:a', configDir: null }, { key: 'claude:b', configDir: 'C:\\seats\\b' }]);
  p.tick();
  await p.drain();
  while (p.running) await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].CLAUDE_CONFIG_DIR, undefined, 'seat A: no config dir, inherited one dropped');
  assert.equal(calls[0].CLAUDE_CODE_OAUTH_TOKEN, undefined, 'session token never passed on');
  assert.equal(calls[1].CLAUDE_CONFIG_DIR, 'C:\\seats\\b');
  assert.equal(p.get('claude:a')!.windows.length, 3);
  now += 30_000;
  p.request();
  p.tick();
  await p.drain();
  assert.equal(calls.length, 2, 'on demand at most once per 60 s, tick only after the interval');
  now += 31_000;
  p.request('claude:a');
  await p.drain();
  while (p.running) await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls.length, 3);
  // a model turn trips the breaker for this CLI version, also for a new poller (restart)
  reply = JSON.stringify({ num_turns: 1, total_cost_usd: 0.5, result: 'forwarded' });
  now += 10 * 60_000;
  p.tick();
  await p.drain();
  while (p.running) await new Promise((r) => setTimeout(r, 5));
  assert.match(String(p.disabledReason()), /^tripped/);
  const before = calls.length;
  const p2 = mk();
  p2.setSeats([{ key: 'claude:a', configDir: null }]);
  p2.tick();
  await p2.drain();
  assert.equal(calls.length, before, 'tripped: no further runs');
  assert.ok(updates > 0);
});

test('CliUsagePoller: a run that did not happen leaves the numbers as they are, and the seat is due again after a minute', async () => {
  const MIN = 60_000;
  let now = 100 * MIN;
  let calls = 0;
  let may = true;
  let starts = true;
  const probe: ProbeRunner = async (_f, args) => {
    if (isPlanRequest(args)) return OLD_CLI;
    calls++;
    return starts ? { code: 0, stdout: JSON.stringify({ num_turns: 0, local_command: 'usage', result: USAGE_TEXT }), stderr: '', timedOut: false } : { code: null, stdout: '', stderr: 'spawn EBUSY', timedOut: false, notRun: true };
  };
  const p = new CliUsagePoller({ enabled: true, dataDir: tempDir('shift-cu-'), env: {}, probe, now: () => now, log: () => {}, resolveCli: () => ({ path: 'claude.exe', version: '2.0.0' }), onUpdate: () => {}, prepare: () => may });
  p.setSeats([{ key: 'claude:b', configDir: 'C:\\seats\\b' }]);
  const tick = async (ms: number) => { now += ms; p.tick(); while (p.running) await new Promise((r) => setTimeout(r, 5)); };
  await tick(0);
  const { windows, dataAt } = p.get('claude:b')!;
  assert.deepEqual([calls, windows.length], [1, 3]);

  const same = () => assert.deepEqual([p.get('claude:b')!.windows, p.get('claude:b')!.dataAt], [windows, dataAt]);
  may = false; // the seat is not whole
  await tick(10 * MIN);
  assert.equal(calls, 1);
  same();
  may = true;
  starts = false; // Windows does not start the program
  await tick(MIN - 1);
  assert.equal(calls, 1, 'not sooner than a minute later');
  await tick(1);
  assert.equal(calls, 2);
  same();
  starts = true;
  await tick(MIN);
  assert.deepEqual([calls, p.get('claude:b')!.dataAt, p.get('claude:b')!.error], [3, now, null]);
  await tick(9 * MIN);
  assert.equal(calls, 3, 'and then at the usual pace again');
});

test('transcript tail: quotaLimits / rate_limit_info, capped read, locator', () => {
  const dir = tempDir('shift-tr-');
  const proj = path.join(dir, 'projects');
  const cwd = 'D:\\Projects\\demo\\דמו';
  assert.equal(encodeProjectDir(cwd), 'D--Projects-demo----');
  const id = 'abcdef12-1111-4111-8111-000000000001';
  const file = path.join(proj, encodeProjectDir(cwd), `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const filler = JSON.stringify({ type: 'user', message: { content: 'x'.repeat(1000) } });
  const lines = [
    JSON.stringify({ type: 'assistant', timestamp: '2026-11-19T09:00:00Z', quotaLimits: { resetsAt: 1000, rateLimitType: 'five_hour' } }),
    ...Array(400).fill(filler),
    JSON.stringify({ type: 'assistant', timestamp: '2026-11-19T10:00:00Z', isApiErrorMessage: true, text: "You've hit your weekly limit", apiErrorParams: { rate_limit_info: { resetsAt: 1795600000, rateLimitType: 'seven_day' } } }),
    JSON.stringify({ type: 'bridge-session' }),
  ];
  fs.writeFileSync(file, lines.join('\n') + '\n');
  const q = findQuotaInfo(readTailLines(file));
  assert.equal(q?.resetsAt, 1795600000_000);
  assert.equal(q?.rateLimitType, 'seven_day');
  assert.equal(q?.text, "You've hit your weekly limit");
  const small = readTailLines(file, 50_000);
  assert.ok(small.length < 60, 'reads only the tail');
  const loc = new TranscriptLocator(proj);
  assert.equal(loc.find(id, cwd), file);
  assert.equal(loc.find(id, 'D:\\elsewhere'), file, 'falls back to scanning the top-level folders');
  assert.equal(loc.find('not-a-uuid!', cwd), null);
});

test('cleanClaudeEnv drops session / account / token variables, keeps the rest', () => {
  const env = cleanClaudeEnv({ PATH: 'p', USERPROFILE: 'u', CLAUDECODE: '1', CLAUDE_CODE_OAUTH_TOKEN: 't', CLAUDE_CODE_ACCOUNT_UUID: 'a', ANTHROPIC_BASE_URL: 'b', CLAUDE_CONFIG_DIR: 'c', MSYSTEM: 'MINGW64', X: undefined }, 'C:\\seat');
  assert.deepEqual(env, { PATH: 'p', USERPROFILE: 'u', CLAUDE_CONFIG_DIR: 'C:\\seat' });
});
