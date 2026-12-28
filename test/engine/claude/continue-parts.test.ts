// The parts of the automatic continue on their own (src/engine/claude/autoContinue/): the record with the ceilings,
// the pipe, what an organisation or the user switched off in Claude Code, what the files say about a conversation,
// and the steps of a later try (wake.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { CONTINUE_LIMITS as LIMITS, asksBeforeActing } from '../../../src/shared/autoContinue.ts';
import { policyBlocks, readPolicies, userSwitchedOff } from '../../../src/engine/claude/autoContinue/claudeSide.ts';
import { asks, turnAfter, works, type ConversationFiles } from '../../../src/engine/claude/autoContinue/conversation.ts';
import { openLedger, RECORD_FILE } from '../../../src/engine/claude/autoContinue/ledger.ts';
import { createPipe } from '../../../src/engine/claude/autoContinue/pipe.ts';
import { parseSessionRecord } from '../../../src/engine/claude/sessions.ts';
import { TRANSCRIPT_ACTIVE_MS, writtenLately } from '../../../src/engine/claude/transcript.ts';
import { AWAY_URL, ringAndOpen, type WakeSteps } from '../../../src/engine/claude/wake.ts';
import type { ContinueRefusal } from '../../../src/shared/contract.ts';
import { tempDir } from '../core/tmp.ts';

const T0 = Date.parse('2030-01-07T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const X = '11111111-2222-4333-8444-555555555555';
const Y = 'd0d0d0d0-0000-4000-8000-000000000000';
const FROM = 'aaaaaaaa-1111-4111-8111-000000000001';
const TO = 'bbbbbbbb-1111-4111-8111-000000000002';

test('the ceilings: what is asked for first, and no clock gets around them', () => {
  assert.deepEqual([LIMITS.perConversation, LIMITS.total, LIMITS.windowMs, LIMITS.gapMs, LIMITS.validMs], [3, 10, 24 * HOUR, 2 * MIN, 3 * MIN]);
  assert.deepEqual([LIMITS.retryMs.length, LIMITS.silentRings, LIMITS.silentStarts], [6, 3, 3]);
  const l = openLedger(tempDir('shift-autocontinue-'));
  const start = (session: string, at: number): void => l.save({ starts: [...l.now.starts, { at, session, account: TO, turn: null }] });
  assert.equal(l.ceiling(X, T0), null);
  start(X, T0);
  assert.deepEqual([l.ceiling(X, T0 + 2 * MIN - 1), l.ceiling(X, T0 + 2 * MIN), l.ceiling(Y, T0)], ['gap', null, null]);
  assert.equal(l.ceiling(X, T0 - MIN), 'gap', 'a clock that was set back');
  start(X, T0 + HOUR);
  start(X, T0 + 2 * HOUR);
  assert.deepEqual([l.ceiling(X, T0 + 23 * HOUR), l.ceiling(X, T0 - 21 * HOUR)], ['conversation_ceiling', 'conversation_ceiling']);
  assert.equal(l.ceiling(X, T0 + 24 * HOUR), null, 'the first one is a day old');
  for (let i = 0; i < 7; i++) start(Y, T0 + 3 * HOUR);
  assert.deepEqual([l.today(T0 + 4 * HOUR), l.ceiling(FROM, T0 + 4 * HOUR)], [10, 'total_ceiling']);
  // a PC with an empty battery starts years back
  for (const back of [30 * HOUR, 5 * 365 * 24 * HOUR]) assert.deepEqual([l.today(T0 - back), l.ceiling(X, T0 - back)], [10, 'total_ceiling']);
  const one = openLedger(tempDir('shift-autocontinue-'));
  one.save({ starts: [{ at: T0, session: X, account: TO, turn: null }] });
  assert.deepEqual([one.ceiling(X, T0 - 30 * HOUR), one.ceiling(Y, T0 - 30 * HOUR)], ['gap', null], 'until the clock has passed it');
});

test('the record: survives a restart, keeps the last 200 of each list, and a damaged one is no permission for anything', () => {
  const dir = tempDir('shift-autocontinue-');
  const file = path.join(dir, RECORD_FILE);
  const consent = { at: T0, route: 'P' as const, folder: 'D:\\Home\\demo\\.claude', made: ['skills' as const], done: true };
  const l = openLedger(dir);
  assert.equal(fs.existsSync(file), false, 'looking writes nothing');
  l.save({ consent, paused: 'user', allowBypass: true });
  l.save({ refusals: Array.from({ length: 250 }, (_, i) => ({ at: T0 + i, session: X, account: TO, why: 'gap' })), starts: [{ at: T0, session: X, account: TO, turn: true }] });
  const again = openLedger(dir).now;
  assert.deepEqual([again.consent, again.paused, again.allowBypass, again.refusals.length, again.refusals[0].at, again.starts.length], [consent, 'user', true, 200, T0 + 50, 1], 'refusals never push out a start');

  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  const read = (o: unknown) => {
    fs.writeFileSync(file, typeof o === 'string' ? o : JSON.stringify(o));
    return openLedger(dir).now;
  };
  for (const text of ['', '{', '[]', 'null', '"x"', '7']) assert.deepEqual([read(text).consent, read(text).allowBypass, read(text).starts], [null, false, []], text);
  for (const bad of [{ ...consent, route: 'X' }, { ...consent, folder: '..\\x' }, { ...consent, folder: 7 }, true, []]) assert.equal(read({ ...raw, consent: bad }).consent, null, JSON.stringify(bad));
  assert.equal(read({ ...raw, consent: { ...consent, done: 'yes' } }).consent?.done, false);
  assert.equal(read({ ...raw, allowBypass: 'true' }).allowBypass, false);
  assert.deepEqual(read({ ...raw, silentRings: -5, silentStarts: 1.5, starts: [null, { at: 'x', session: X, account: TO }, { at: T0, session: '../x', account: TO }] }), { ...read(raw), silentRings: 0, silentStarts: 0, starts: [] });
});

let pipes = 0;
const pipeName = (): string => `\\\\.\\pipe\\ai-shift-tests-u${process.pid}-${++pipes}`;

/** What the other end says to this text; null = the connection ended without a word. */
function ask(name: string, text: string | null): Promise<string | null> {
  return new Promise((resolve, reject) => {
    let got = '';
    const s = net.connect(name, () => { if (text !== null) s.write(text); });
    s.setEncoding('utf8').on('data', (d: string) => { got += d; });
    s.on('error', reject);
    s.on('close', () => resolve(got || null));
  });
}

test('the pipe: only a whole question of the right form is passed on, and everything else gets a no', async (t) => {
  const asked: unknown[] = [];
  let yes = true;
  const name = pipeName();
  const p = createPipe({ name, answer: async (q) => { asked.push(q); if (!yes) throw new Error('x'); return true; }, onChange() {}, log() {} });
  t.after(() => p.stop());
  assert.equal(p.state(), 'off');
  assert.deepEqual([await p.start(), await p.start(), p.state()], [true, true, 'listening']);
  const q = { v: 1, session: X, account: TO, event: 'FileChanged' };
  const [YES, NO] = ['{"v":1,"wake":true}\n', '{"v":1,"wake":false}\n'];
  assert.equal(await ask(name, `${JSON.stringify({ ...q, session: X.toUpperCase(), more: 1 })}\n`), YES);
  assert.deepEqual(asked, [q], 'ids in small letters, and nothing else of it');
  const wrong = [{ ...q, v: 2 }, { ...q, session: `${X}x` }, { ...q, account: null }, { ...q, event: 'Stop' }, [], null, 'x'].map((o) => JSON.stringify(o));
  for (const text of [...wrong, 'wake', '', `{"pad":"${'x'.repeat(1100)}"}`]) assert.equal(await ask(name, `${text}\n`), NO, text.slice(0, 80));
  assert.equal(await ask(name, 'x'.repeat(1100)), NO, 'too long, and no end');
  yes = false;
  assert.equal(await ask(name, `${JSON.stringify(q)}\n`), NO, 'an error in here');
  assert.equal(asked.length, 2);
  const slow = Date.now();
  assert.equal(await ask(name, null), null, 'a program that asks nothing is cut off');
  assert.ok(Date.now() - slow < 10_000);

  yes = true;
  const answers = [];
  for (let i = 0; i < 25; i++) answers.push(await ask(name, `${JSON.stringify(q)}\n`));
  assert.deepEqual([answers.filter((a) => a === YES).length, answers.at(-1)], [18, NO], '20 questions in a minute, two were asked before');
});

test('the pipe: a name that is taken is tried again, and stopping frees it', async (t) => {
  const name = pipeName();
  const changes: string[] = [];
  const make = (): ReturnType<typeof createPipe> => {
    const p = createPipe({ name, answer: async () => true, onChange: () => void changes.push(p.state()), log() {} });
    t.after(() => p.stop());
    return p;
  };
  const [one, two] = [make(), make()];
  assert.deepEqual([await one.start(), await two.start(), two.state()], [true, false, 'taken']);
  one.stop();
  for (const end = Date.now() + 10_000; two.state() !== 'listening' && Date.now() < end;) await new Promise((r) => { setTimeout(r, 50); });
  assert.deepEqual(changes, ['listening', 'taken', 'off', 'listening']);
  two.stop();
  assert.deepEqual([await one.start(), one.state()], [true, 'listening']);
});

test('switched off in Claude Code itself: by an organisation or by the user', async () => {
  const both: unknown[] = [{ disableAllHooks: true }, { allowManagedHooksOnly: true }, { strictPluginOnlyCustomization: true }, { strictPluginOnlyCustomization: ['hooks'] }];
  for (const p of both) assert.deepEqual([policyBlocks(p, 'P'), policyBlocks(p, 'S')], [true, true], JSON.stringify(p));
  const onlyP: unknown[] = [{ strictKnownMarketplaces: [] }, { strictKnownMarketplaces: [{ source: 'github', repo: 'demo/x' }] }, { blockedMarketplaces: [{ source: 'skills-dir' }] }];
  for (const p of onlyP) assert.deepEqual([policyBlocks(p, 'P'), policyBlocks(p, 'S')], [true, false], JSON.stringify(p));
  const none: unknown[] = [null, 7, [], {}, { disableAllHooks: 'true' }, { strictPluginOnlyCustomization: false }, { strictPluginOnlyCustomization: [] }, { strictKnownMarketplaces: [{ source: 'skills-dir' }] }, { blockedMarketplaces: [{ source: 'github' }] }];
  for (const p of none) assert.deepEqual([policyBlocks(p, 'P'), policyBlocks(p, 'S')], [false, false], JSON.stringify(p));

  const dir = tempDir('shift-autocontinue-');
  const programs = path.join(dir, 'ClaudeCode');
  fs.mkdirSync(path.join(programs, 'managed-settings.d'), { recursive: true });
  fs.writeFileSync(path.join(programs, 'managed-settings.json'), '{"a":1}');
  fs.writeFileSync(path.join(programs, 'managed-settings.d', '10-x.json'), '{"b":2}');
  fs.writeFileSync(path.join(programs, 'managed-settings.d', 'note.txt'), '{"c":3}');
  const asked: string[] = [];
  const found = await readPolicies({ ProgramFiles: dir, SystemRoot: 'C:\\Windows' }, async (file, args) => {
    asked.push(`${file} ${args.join(' ')}`);
    if (args[1].startsWith('HKCU')) throw new Error('no');
    return { code: 0, stdout: '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\ClaudeCode\r\n    Settings    REG_SZ    {"disableAllHooks": true}\r\n\r\n', stderr: '', timedOut: false };
  });
  assert.deepEqual(found.filter(Boolean), [{ a: 1 }, { b: 2 }, { disableAllHooks: true }]);
  assert.deepEqual(asked, ['HKLM', 'HKCU'].map((k) => `C:\\Windows\\System32\\reg.exe query ${k}\\SOFTWARE\\Policies\\ClaudeCode /v Settings`));

  const user = (o: unknown): Array<string | null> => {
    fs.writeFileSync(path.join(dir, 'settings.json'), typeof o === 'string' ? o : JSON.stringify(o));
    return [userSwitchedOff(dir, 'P'), userSwitchedOff(dir, 'S')];
  };
  assert.deepEqual(user({ disableAllHooks: true }), ['hooks_off', 'hooks_off']);
  assert.deepEqual(user({ enabledPlugins: { 'ai-shift-test-autocontinue@skills-dir': false } }), ['disabled_in_claude', null]);
  for (const o of [{}, { disableAllHooks: false }, { enabledPlugins: { 'ai-shift-test-autocontinue@skills-dir': true, 'other@skills-dir': false } }, '{', '[]']) assert.deepEqual(user(o), [null, null], JSON.stringify(o));
});

test('what the files say: a limit that leaves some time to finish, messages, agents, and how it asks', () => {
  const dir = tempDir('shift-autocontinue-');
  const file = path.join(dir, `${X}.jsonl`);
  let now = T0;
  let turns = { open: false, lastTurnAt: null as number | null };
  let target: Record<string, unknown> = {};
  const original = { cliSessionId: X, permissionMode: 'default', error: "You've hit your weekly limit · resets Dec 9, 8am (Asia/Jerusalem)", errorAt: T0 };
  const f: ConversationFiles = {
    copies: (id) => (id === X ? [[FROM, original], [TO, { cliSessionId: X, ...target }]] as const : []).map(([account, r]) => ({ account, info: parseSessionRecord(r, T0)! })),
    transcript: (id) => (id === X ? file : null),
    turnActivity: () => turns,
    stillWriting: (id, since) => id === X && writtenLately(file, since, now),
  };
  const line = (type: string, at: number | null): string => `${JSON.stringify({ type, ...(at === null ? {} : { timestamp: new Date(at).toISOString() }) })}\n`;
  fs.writeFileSync(file, line('assistant', T0));
  now = T0 + 10_000;
  assert.equal(works(f, X), false, 'the message of the limit itself');
  fs.appendFileSync(file, line('assistant', T0 + 8000));
  assert.equal(works(f, X), true, 'it goes on for a moment after the limit');
  now += TRANSCRIPT_ACTIVE_MS;
  assert.equal(works(f, X), false, 'quiet for a while');
  // opening and closing a conversation writes lines, but none of these two kinds
  fs.appendFileSync(file, [line('last-prompt', null), line('attachment', now), line('queue-operation', now), line('system', now), 'half a li'].join(''));
  assert.deepEqual([works(f, X), turnAfter(f, X, T0 + 8000)], [false, false]);
  fs.appendFileSync(file, `\n${line('user', now)}`);
  assert.deepEqual([works(f, X), turnAfter(f, X, T0 + 8000), turnAfter(f, X, now)], [true, true, false]);

  now += HOUR;
  turns = { open: false, lastTurnAt: now - 1000 };
  assert.deepEqual([works(f, X), works(f, X, now - 3000), works(f, X, now - 7000)], [false, false, true], 'a turn after AI-Shift rang, with some room for stamps of one moment');
  assert.equal(turnAfter(f, X, now - 2000), true);
  turns = { open: true, lastTurnAt: null };
  assert.deepEqual([works(f, X), turnAfter(f, X, now)], [true, true]);

  assert.deepEqual([asks(f, X, TO), asks(f, X, FROM), asks(f, Y, TO)], [null, true, null]);
  for (const [mode, yes] of [['default', true], ['acceptEdits', true], ['plan', true], ['dontAsk', true], ['bypassPermissions', false], ['auto', false], ['new', false]] as const) {
    target = { permissionMode: mode };
    assert.deepEqual([asks(f, X, TO), asksBeforeActing(mode)], [yes, yes], mode);
  }
  assert.equal(asksBeforeActing(null), false);
});

test('the steps of a later try', async () => {
  const run = async (o: Partial<WakeSteps> = {}, asksAfter = Infinity) => {
    const did: string[] = [];
    let slept = 0;
    let on = false;
    const result = await ringAndOpen({
      ring: () => { on = true; did.push('ring'); return null; },
      ringing: () => on && slept < asksAfter,
      drop: () => { on = false; did.push('drop'); },
      openLink: async (url) => { did.push(url); return true; },
      resumeUrl: 'claude://resume?session=x',
      stillOk: () => true,
      sleep: async (ms) => { slept += ms; },
      ...o,
    });
    return [result, did, slept];
  };
  const refuse = (): ContinueRefusal => 'gap';
  assert.deepEqual(await run(), [{ result: 'rang' }, ['ring', AWAY_URL, 'claude://resume?session=x'], 8000]);
  assert.deepEqual(await run({}, 1000), [{ result: 'rang' }, ['ring'], 1000], 'it was open');
  assert.deepEqual(await run({}, 6000), [{ result: 'rang' }, ['ring', AWAY_URL], 8000], 'it asked between the two links');
  assert.deepEqual(await run({ ring: refuse }), [{ result: 'refused', why: 'gap' }, [], 0]);
  assert.deepEqual(await run({ stillOk: () => false }), [{ result: 'aborted' }, [], 0]);
  let n = 0;
  assert.deepEqual(await run({ stillOk: () => ++n < 3 }), [{ result: 'aborted' }, ['ring', AWAY_URL, 'drop'], 8000], 'the user is back');
  assert.deepEqual(await run({ openLink: async () => false }), [{ result: 'no_app' }, ['ring', 'drop'], 5000]);
  assert.deepEqual(await run({ openLink: async () => { throw new Error('x'); } }), [{ result: 'no_app' }, ['ring', 'drop'], 5000]);
});
