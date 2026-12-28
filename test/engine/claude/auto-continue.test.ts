// The automatic continue in the running AI-Shift (src/engine/claude/autoContinue/index.ts): on and off by both routes,
// who gets a yes, and what keeps it from starting a conversation. Everything happens in a pretend Claude Code folder.
// The hooks are the real ones (hookProgram.ts), the pipe is a real pipe, and no Claude runs.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { runHook, programThere, type HookRun } from './hookProgram.ts';
import { CONTINUE_LIMITS as LIMITS, CONTINUE_MIN_CLAUDE, continueSentence, type ContinueRoute } from '../../../src/shared/autoContinue.ts';
import { continuePipe } from '../../../src/shared/continuePipe.ts';
import { createAutoContinue, leave, wasSwitchedOn, type AutoContinue, type ContinueDeps } from '../../../src/engine/claude/autoContinue/index.ts';
import type { Copy } from '../../../src/engine/claude/autoContinue/conversation.ts';
import { programPath } from '../../../src/engine/claude/autoContinue/entries.ts';
import { RECORD_FILE, type ContinueRecord } from '../../../src/engine/claude/autoContinue/ledger.ts';
import { placeIn } from '../../../src/engine/claude/autoContinue/places.ts';
import { parseSessionRecord } from '../../../src/engine/claude/sessions.ts';
import { AGENT_ACTIVE_MS, TRANSCRIPT_ACTIVE_MS, writtenLately } from '../../../src/engine/claude/transcript.ts';
import { claudeHome, listing, type ClaudeHome } from './claudeHome.ts';
import { until } from '../core/continueSide.ts';

const ROUTES: ContinueRoute[] = ['P', 'S'];
const T0 = Date.parse('2030-01-07T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const X = '11111111-2222-4333-8444-555555555555';
const FROM = 'aaaaaaaa-1111-4111-8111-000000000001';
const TO = 'bbbbbbbb-1111-4111-8111-000000000002';
/** the n-th further conversation */
const other = (n: number): string => `11111111-aaaa-4aaa-8aaa-00000000000${n}`;

const YES: HookRun = { code: 2, out: '', err: continueSentence() };
const NO: HookRun = { code: 0, out: '', err: '' };

interface Setup {
  h: ClaudeHome;
  route: ContinueRoute;
  a: AutoContinue;
  clock: { now: number };
  /** the Claude Code of the target account, of all apps, and of the terminal */
  versions: { app: string | null; apps: string[]; terminal: string[] };
  /** how each conversation works in the target account; none = its record does not say so */
  modes: Map<string, string | null>;
  turns: { open: boolean; lastTurnAt: number | null };
  transcript: string;
  logs: Array<{ m: string; d: unknown }>;
  record(): ContinueRecord;
  hook(event: 'start' | 'opened' | 'changed', session?: string, account?: string): Promise<HookRun>;
  bells(): string[];
  /** another AI-Shift on the same folders, after this one was stopped */
  again(change?: Partial<ContinueDeps>): AutoContinue;
}

let pipes = 0;

function setup(t: TestContext, route: ContinueRoute = 'P', o: { h?: ClaudeHome; now?: number; change?: Partial<ContinueDeps> } = {}): Setup {
  const h = o.h ?? claudeHome();
  h.env.SHIFT_CONTINUE_PIPE = `\\\\.\\pipe\\ai-shift-tests-${process.pid}-${++pipes}`;
  h.env.ProgramFiles = path.join(h.root, 'Program Files');
  const clock = { now: o.now ?? T0 };
  const transcript = path.join(h.claude, 'projects', 'D--work', `${X}.jsonl`);
  const running: AutoContinue[] = [];
  const s: Setup = {
    h, route, clock, transcript, a: null as unknown as AutoContinue,
    versions: { app: CONTINUE_MIN_CLAUDE, apps: [CONTINUE_MIN_CLAUDE], terminal: [] },
    modes: new Map([[X, 'acceptEdits']]),
    turns: { open: false, lastTurnAt: null },
    logs: [],
    record: () => JSON.parse(fs.readFileSync(path.join(h.dataDir, RECORD_FILE), 'utf8')) as ContinueRecord,
    hook: (event, session = X, account = TO) => runHook(placeIn(h.claude, route, h.env), event, session, account, h.env),
    bells: () => fs.readdirSync(placeIn(h.claude, route, h.env).bells),
    again(change = {}) {
      for (const old of running.splice(0)) old.stop();
      const a = createAutoContinue({
        route, dataDir: h.dataDir, env: h.env,
        now: () => clock.now,
        log: (_l, m, d) => void s.logs.push({ m, d }),
        onChange() {},
        probe: async () => ({ code: 1, stdout: '', stderr: '', timedOut: false }),
        program: path.join(h.env.LOCALAPPDATA, programPath()),
        appVersion: () => s.versions.app,
        versions: async () => ({ apps: [...s.versions.apps], terminal: [...s.versions.terminal] }),
        sleep: async () => {},
        copies: (id): Copy[] => [FROM, TO].map((account) => ({ account, info: parseSessionRecord({ cliSessionId: id, createdAt: T0, permissionMode: account === TO ? s.modes.get(id) ?? null : 'acceptEdits' }, T0)! })),
        transcript: (id) => (id === X ? transcript : null),
        turnActivity: () => s.turns,
        stillWriting: (id, since) => id === X && writtenLately(transcript, since, clock.now),
        ...o.change,
        ...change,
      });
      running.push(a);
      return (s.a = a);
    },
  };
  s.again();
  t.after(() => { for (const a of running) a.stop(); });
  return s;
}

async function switchedOn(t: TestContext, route: ContinueRoute = 'P', o: Parameters<typeof setup>[2] = {}): Promise<Setup> {
  const s = setup(t, route, o);
  await s.a.enable();
  assert.deepEqual([s.a.on(), s.a.view().failed], [true, null], JSON.stringify(s.logs));
  return s;
}

/** A line of Claude or to Claude in the transcript, at this time. */
const message = (s: Setup, at: number, type: 'user' | 'assistant' = 'assistant'): void =>
  fs.appendFileSync(s.transcript, `${JSON.stringify({ type, timestamp: new Date(at).toISOString(), message: { role: type } })}\n`);

/** The rules are the same for both routes. */
const both = (name: string, f: (t: TestContext, route: ContinueRoute) => Promise<void>): void => {
  for (const route of ROUTES) test(`route ${route}: ${name}`, (t) => f(t, route));
};

both('nothing is written before it is switched on, and every way out leaves the Claude Code folder as it was', async (t, route) => {
  const outs: Array<[string, (s: Setup) => unknown]> = [
    ['switched off', (s) => s.a.disable()],
    ['--remove-data, or uninstalled', (s) => { s.a.stop(); assert.deepEqual(leave(s.h.env, s.h.dataDir, () => {}), []); }],
    ['the data folder was deleted by hand first', (s) => { s.a.stop(); fs.rmSync(s.h.dataDir, { recursive: true }); assert.deepEqual(leave(s.h.env, s.h.dataDir, () => {}), []); }],
  ];
  for (const [what, out] of outs) {
    const s = setup(t, route);
    const before = listing(s.h.claude);
    await s.a.start();
    await s.a.check();
    assert.equal(s.a.ring(X, TO), 'off');
    assert.deepEqual([s.a.on(), s.a.view().problem, s.a.view().route], [false, null, route]);
    assert.deepEqual(listing(s.h.claude), before, 'only a click on the card changes something');

    await s.a.enable();
    assert.deepEqual([s.a.on(), s.a.view().problem, s.a.view().failed, s.a.view().left], [true, null, null, []], JSON.stringify(s.logs));
    assert.notDeepEqual(listing(s.h.claude), before);
    assert.equal(s.a.ring(X, TO), null);
    assert.deepEqual(await s.hook('changed'), YES);
    assert.equal(wasSwitchedOn(s.h.dataDir), true);

    await out(s);
    assert.deepEqual(listing(s.h.claude), before, what);
    assert.equal(wasSwitchedOn(s.h.dataDir), false, what);
    assert.deepEqual(await s.hook('changed'), NO, 'a conversation that still knows the hook');
  }
});

test('a request gets one yes: from the conversation in the account it is for, once, and it is counted before', async (t) => {
  for (const route of ROUTES) {
    const s = await switchedOn(t, route);
    assert.deepEqual(await s.hook('start'), { code: 0, out: fs.readFileSync(path.join(path.dirname(placeIn(s.h.claude, route, s.h.env).bells), 'seed.json'), 'utf8'), err: '' });
    assert.deepEqual([await s.hook('changed'), await s.hook('opened')], [NO, NO], 'nobody rang');

    assert.equal(s.a.ring(X, TO), null);
    assert.deepEqual(s.bells(), [`${X}.json`]);
    assert.deepEqual(s.a.ringOf(X, TO), { account: TO, state: 'ringing', why: null });
    assert.equal(s.a.ringOf(X, FROM), null);
    assert.deepEqual(await s.hook('changed', X, FROM), NO, 'the original copy is open too, in the other account');
    assert.deepEqual(await s.hook('changed', other(1)), NO, 'it has no bell');
    assert.equal(s.a.ringOf(X, TO)?.state, 'ringing', 'they do not end the request');

    assert.deepEqual(await s.hook('opened'), YES);
    assert.deepEqual(s.bells(), []);
    assert.deepEqual(s.record().starts, [{ at: T0, session: X, account: TO, turn: null }]);
    assert.deepEqual([s.a.ringOf(X, TO)?.state, s.a.view().today], ['started', 1]);
    assert.deepEqual([await s.hook('opened'), await s.hook('changed')], [NO, NO], 'a second time');
    // somebody puts a bell there by hand: a bell alone is nothing
    fs.writeFileSync(path.join(placeIn(s.h.claude, route, s.h.env).bells, `${X}.json`), '{"wake":true}');
    assert.deepEqual(await s.hook('changed'), NO);
    assert.equal(s.record().starts.length, 1);
  }
});

test('a request is good for three minutes, and a restart or `drop` ends it', async (t) => {
  const s = await switchedOn(t);
  t.mock.timers.enable({ apis: ['setInterval'] }); // the look at the open requests, once a second
  s.a.ring(X, TO);
  s.clock.now += LIMITS.validMs;
  assert.deepEqual(await s.hook('changed'), NO);
  assert.equal(s.a.ringOf(X, TO)?.state, 'ringing', 'too late, also when AI-Shift did not look yet');
  t.mock.timers.tick(1000);
  assert.deepEqual([s.a.ringOf(X, TO)?.why, s.bells(), s.record().silentRings], ['silent', [], 0], 'a hook did ask');

  assert.equal(s.a.ring(X, TO), null);
  s.a.drop(X, FROM);
  assert.equal(s.bells().length, 1, 'the request is for the other account');
  s.a.drop(X, TO);
  assert.deepEqual([s.bells(), s.a.ringOf(X, TO)], [[], null]);

  assert.equal(s.a.ring(X, TO), null);
  await s.again().start();
  assert.deepEqual([s.a.on(), s.bells(), s.a.ringOf(X, TO)], [true, [], null]);
  assert.deepEqual(await s.hook('opened'), NO);
  assert.deepEqual(s.record().starts, []);
});

both('ceilings: three for one conversation and ten in all, in 24 hours, two minutes apart; a restart or another clock does not help', async (t, route) => {
  const s = await switchedOn(t, route);
  const start = async (session: string): Promise<string | null> => {
    s.modes.set(session, 'default');
    const why = s.a.ring(session, TO);
    if (!why) assert.deepEqual(await s.hook('changed', session), YES);
    s.a.drop(session, TO); // what comes after a start is another test
    return why;
  };
  assert.equal(await start(X), null);
  s.clock.now += LIMITS.gapMs - 1000;
  assert.equal(await start(X), 'gap');
  s.clock.now += 1000;
  assert.equal(await start(X), null);
  s.clock.now += LIMITS.gapMs;
  assert.equal(await start(X), null);
  s.clock.now += HOUR;
  assert.equal(await start(X), 'conversation_ceiling');
  s.clock.now -= 3 * HOUR;
  assert.equal(await start(X), 'conversation_ceiling', 'the clock was set back');
  s.clock.now = T0 + HOUR;

  for (let n = 1; n <= 6; n++) assert.equal(await start(other(n)), null);
  // two requests at once with one start left: the second hook gets a no
  for (const n of [7, 8]) {
    s.modes.set(other(n), 'plan');
    assert.equal(s.a.ring(other(n), TO), null);
  }
  assert.deepEqual(await s.hook('changed', other(7)), YES);
  assert.deepEqual(await s.hook('changed', other(8)), NO);
  assert.equal(s.a.ringOf(other(8), TO)?.why, 'total_ceiling');
  assert.deepEqual([s.a.view().today, s.record().starts.length], [LIMITS.total, LIMITS.total]);
  assert.equal(await start(other(9)), 'total_ceiling');
  await s.again().start();
  assert.equal(await start(other(9)), 'total_ceiling', 'after a restart');
  assert.deepEqual(s.record().refusals.map((r) => r.why), ['gap', 'conversation_ceiling', 'conversation_ceiling', 'total_ceiling', 'total_ceiling', 'total_ceiling']);

  s.clock.now = T0 + LIMITS.windowMs + HOUR;
  assert.equal(await start(other(9)), null, 'a day later');
});

both('a conversation that works without asking is left alone, also when that is only known later, or never', async (t, route) => {
  const s = await switchedOn(t, route);
  for (const mode of ['bypassPermissions', 'auto', 'somethingNew']) {
    s.modes.set(X, mode);
    assert.equal(s.a.ring(X, TO), 'mode', mode);
  }
  assert.deepEqual(s.bells(), []);

  // the app is just making its record of the moved conversation: the hook waits for it, up to ten seconds
  const waited: number[] = [];
  s.again({ sleep: async (ms) => { waited.push(ms); if (waited.length === 3) s.modes.set(X, found); } });
  await s.a.start();
  let found: string | null = 'default';
  s.modes.delete(X);
  assert.equal(s.a.ring(X, TO), null);
  assert.deepEqual(await s.hook('opened'), YES);
  assert.equal(waited.length, 3);

  for (const [mode, times] of [['bypassPermissions', 3], [null, LIMITS.modeWaitMs / 500]] as const) {
    s.clock.now += LIMITS.gapMs;
    waited.length = 0;
    found = mode;
    s.modes.delete(X);
    assert.equal(s.a.ring(X, TO), null);
    assert.deepEqual(await s.hook('opened'), NO, String(mode));
    assert.deepEqual([waited.length, s.a.ringOf(X, TO)?.why], [times, 'mode']);
  }

  s.a.allowBypass(true);
  for (const mode of ['bypassPermissions', null]) {
    s.clock.now += LIMITS.gapMs;
    s.modes.set(X, mode);
    assert.equal(s.a.ring(X, TO), null);
    assert.deepEqual(await s.hook('opened'), YES, 'the user allowed it');
  }
  await s.a.disable();
  await s.a.enable();
  assert.equal(s.a.view().allowBypass, false, 'the card says that it starts without them');
});

both('no start while a copy works, in any account; a limit leaves Claude some time to finish, and that is work too', async (t, route) => {
  const s = await switchedOn(t, route);
  const refused = (what: string): void => assert.equal(s.a.ring(X, TO), 'working', what);
  s.turns.open = true;
  refused('a turn is open');
  s.turns.open = false;
  message(s, T0);
  refused('a message at this moment');
  s.clock.now = T0 + TRANSCRIPT_ACTIVE_MS;
  refused('a message a moment ago');
  s.clock.now += 1000;
  assert.equal(s.a.ring(X, TO), null);
  message(s, s.clock.now - 10_000, 'user');
  assert.deepEqual(await s.hook('changed'), NO, 'it began to work after AI-Shift rang');
  assert.equal(s.a.ringOf(X, TO)?.why, 'working');

  const agent = path.join(s.h.claude, 'projects', 'D--work', X, 'subagents', 'agent-1.jsonl');
  fs.mkdirSync(path.dirname(agent), { recursive: true });
  fs.writeFileSync(agent, '{}\n');
  fs.utimesSync(agent, new Date(T0 + 4 * MIN), new Date(T0 + 4 * MIN));
  s.clock.now = T0 + 4 * MIN + AGENT_ACTIVE_MS;
  refused('an agent in the background');
  s.clock.now += 1000;
  assert.equal(s.a.ring(X, TO), null);
  s.turns.lastTurnAt = s.clock.now + 10_000;
  assert.deepEqual(await s.hook('changed'), NO, 'the user went on with it in between');
});

test('Claude Code has to be new enough: in the account when it rings, and when it is switched on', async (t) => {
  for (const route of ROUTES) {
    const s = await switchedOn(t, route);
    for (const old of ['2.1.336', '2.0.999', null]) {
      s.versions.app = old;
      assert.equal(s.a.ring(X, TO), 'too_old', String(old));
    }
    s.versions.app = '2.2.0';
    assert.equal(s.a.ring(X, TO), null);
  }

  // P: a folder that an old version does not look at, the newest counts. S: an old one would open a shell, the oldest does
  const cases: Array<[ContinueRoute, string[], string[], string | null]> = [
    ['P', ['2.1.300', '2.1.400'], ['2.1.100'], null],
    ['P', ['2.1.300'], ['2.1.400'], '2.1.300'],
    ['S', ['2.1.300', '2.1.400'], [], '2.1.300'],
    ['S', ['2.1.400'], ['2.1.100'], '2.1.100'],
    ['S', ['2.1.400'], [CONTINUE_MIN_CLAUDE], null],
  ];
  for (const [route, apps, terminal, tooOld] of cases) {
    const c = setup(t, route);
    const before = listing(c.h.claude);
    Object.assign(c.versions, { apps, terminal });
    await c.a.enable();
    const { on, problem, claudeVersion } = c.a.view();
    assert.deepEqual([on, problem, claudeVersion], [tooOld === null, tooOld && 'too_old', tooOld], `${route} ${apps} ${terminal}`);
    if (tooOld) assert.deepEqual(listing(c.h.claude), before);
  }
});

test('switched on only where it can work; every problem has its name and nothing stays behind', async (t) => {
  const plugin = path.join('skills', 'ai-shift-test-autocontinue');
  const settings = (h: ClaudeHome, o: object): void => fs.writeFileSync(path.join(h.claude, 'settings.json'), JSON.stringify(o));
  const cases: Array<[problem: string, routes: ContinueRoute[], (s: Setup) => unknown]> = [
    ['not_installed', ROUTES, (s) => s.again({ program: 'D:\\Home\\demo\\AI-Shift Test.exe' })],
    ['no_folder', ROUTES, (s) => fs.renameSync(s.h.claude, `${s.h.claude}-away`)],
    ['no_version', ROUTES, (s) => { s.versions.apps = []; }],
    ['policy', ROUTES, (s) => {
      fs.mkdirSync(path.join(s.h.env.ProgramFiles, 'ClaudeCode'), { recursive: true });
      fs.writeFileSync(path.join(s.h.env.ProgramFiles, 'ClaudeCode', 'managed-settings.json'), '{"allowManagedHooksOnly":true}');
    }],
    ['hooks_off', ROUTES, (s) => settings(s.h, { disableAllHooks: true })],
    ['disabled_in_claude', ['P'], (s) => settings(s.h, { enabledPlugins: { 'ai-shift-test-autocontinue@skills-dir': false } })],
    ['foreign', ['P'], (s) => {
      fs.mkdirSync(path.join(s.h.claude, plugin));
      fs.writeFileSync(path.join(s.h.claude, plugin, 'SKILL.md'), 'of the user\n');
    }],
    ['unreadable', ['S'], (s) => fs.writeFileSync(path.join(s.h.claude, 'settings.json'), '{ "hooks": ')],
    ['write', ['P'], (s) => {
      const skills = path.join(s.h.claude, 'skills');
      fs.rmSync(skills, { recursive: true });
      fs.writeFileSync(skills, 'a file with this name\n');
    }],
    ['self_test', ROUTES, () => programThere(false)],
  ];
  for (const [problem, routes, make] of cases) {
    for (const route of routes) {
      const s = setup(t, route);
      await make(s);
      const before = listing(s.h.root);
      await s.a.enable();
      programThere(true);
      assert.deepEqual([s.a.on(), s.a.view().failed], [false, problem], `${route} ${problem} ${JSON.stringify(s.logs)}`);
      const after = listing(s.h.root);
      for (const k of Object.keys(after)) if (/\/AI-Shift-Test\//.test(k)) delete after[k]; // its own data folder
      assert.deepEqual(after, before, `${route} ${problem}`);
      assert.equal(wasSwitchedOn(s.h.dataDir), false);
    }
  }
});

test('the name of the pipe belongs to another program: not switched on; with the feature on, it works again once the name is free', async (t) => {
  const s = setup(t);
  const thief = net.createServer((c) => c.end('{"v":1,"wake":true}\n'));
  const taken = (): Promise<void> => new Promise((r) => { thief.listen(continuePipe(s.h.env), r); });
  await taken();
  await s.a.enable();
  assert.deepEqual([s.a.on(), s.a.view().failed], [false, 'taken']);
  await new Promise((r) => { thief.close(r); });

  await s.a.enable();
  assert.equal(s.a.on(), true);
  s.a.stop();
  await taken();
  s.again();
  await s.a.start();
  assert.deepEqual([s.a.view().problem, s.a.ring(X, TO)], ['taken', 'problem']);
  await new Promise((r) => { thief.close(r); });
  await until('the pipe', () => s.a.view().problem === null);
  assert.equal(s.a.ring(X, TO), null);
  assert.deepEqual(await s.hook('changed'), YES);
});

test('an installation that was interrupted, or one of the other route, goes at the next start', async (t) => {
  for (const [route, was] of [['P', 'P'], ['S', 'S'], ['P', 'S'], ['S', 'P']] as const) {
    const s = setup(t, route);
    const before = listing(s.h.claude);
    placeIn(s.h.claude, was, s.h.env).install();
    fs.mkdirSync(s.h.dataDir, { recursive: true });
    fs.writeFileSync(path.join(s.h.dataDir, RECORD_FILE), JSON.stringify({ v: 1, consent: { at: T0, route: was, folder: s.h.claude, made: [], done: route !== was } }));
    s.again();
    assert.equal(s.a.on(), false);
    await s.a.start();
    assert.deepEqual(listing(s.h.claude), before, `${was}, now ${route}`);
    assert.equal(s.record().consent, null);
  }
});

test('something of it was changed or deleted: it stops, says so, and repairs itself on a click', async (t) => {
  for (const route of ROUTES) {
    const s = await switchedOn(t, route);
    const right = listing(s.h.claude);
    const damaged = path.join(s.h.claude, route === 'P' ? 'skills/ai-shift-test-autocontinue/hooks/hooks.json' : 'settings.json');
    fs.writeFileSync(damaged, fs.readFileSync(damaged, 'utf8').replace('"asyncRewake": true', '"asyncRewake": false').replace('"asyncRewake":true', '"asyncRewake":false'));
    assert.equal(s.a.ring(X, TO), 'problem');
    assert.deepEqual([s.a.on(), s.a.view().problem], [true, 'repair']);
    await s.a.repair();
    assert.deepEqual([s.a.view().problem, s.a.view().failed], [null, null], JSON.stringify(s.logs));
    assert.deepEqual(listing(s.h.claude), right);
    assert.equal(s.a.ring(X, TO), null);

    // the repair does not work: it stays switched on, and the row says what is wrong
    fs.rmSync(damaged);
    programThere(false);
    await s.a.repair();
    programThere(true);
    assert.deepEqual([s.a.on(), s.a.view().failed], [true, 'self_test']);
  }
});

test('the user moved the Claude Code folder: a repair takes it out of the old one', async (t) => {
  const s = await switchedOn(t);
  const next = path.join(s.h.root, 'moved');
  fs.mkdirSync(next);
  s.h.env.CLAUDE_CONFIG_DIR = next;
  await s.a.check();
  assert.equal(s.a.view().problem, 'repair');
  await s.a.repair();
  assert.deepEqual([s.a.on(), s.a.view().problem, s.record().consent?.folder], [true, null, next]);
  assert.equal(fs.existsSync(path.join(s.h.claude, 'skills', 'ai-shift-test-autocontinue')), false);
  await s.a.disable();
  assert.deepEqual(listing(next), {});
});

test('it pauses itself after three rings without an answer, and the user can pause it at any time', async (t) => {
  const s = await switchedOn(t);
  for (let n = 1; n <= LIMITS.silentRings; n++) {
    assert.equal(s.a.view().paused, null);
    assert.equal(s.a.ring(X, TO), null);
    s.clock.now += LIMITS.validMs;
    await until('the end of the request', () => s.a.ringOf(X, TO)?.state === 'over');
    assert.equal(s.a.ringOf(X, TO)?.why, 'silent');
  }
  assert.deepEqual([s.a.view().paused, s.a.ring(X, TO)], ['silent', 'paused']);
  await s.again().start();
  assert.equal(s.a.ring(X, TO), 'paused', 'after a restart');
  s.a.pause(false);
  assert.deepEqual([s.a.view().paused, s.record().silentRings], [null, 0]);

  assert.equal(s.a.ring(X, TO), null);
  s.a.pause(true);
  assert.deepEqual([s.bells(), s.a.ringOf(X, TO)?.why, s.a.view().paused], [[], 'paused', 'user']);
  assert.deepEqual(await s.hook('opened'), NO);
  assert.equal(s.a.on(), true, 'paused is not switched off');
});

test('a start has to be followed by a turn within a minute; after three in a row without one it pauses itself', async (t) => {
  const s = await switchedOn(t);
  const start = async (session: string): Promise<void> => {
    s.modes.set(session, 'default');
    assert.equal(s.a.ring(session, TO), null);
    assert.deepEqual(await s.hook('changed', session), YES);
  };
  const over = async (session: string): Promise<unknown> => {
    s.clock.now += LIMITS.turnMs;
    await until('the end of the start', () => s.a.ringOf(session, TO)?.state === 'over');
    return s.a.ringOf(session, TO)?.why;
  };
  await start(other(1));
  assert.equal(await over(other(1)), 'no_turn');
  await start(X);
  message(s, s.clock.now + 2000);
  await until('the turn', () => s.a.ringOf(X, TO)?.state === 'woke');
  assert.deepEqual(s.record().starts.map((x) => x.turn), [false, true]);
  assert.equal(s.record().silentStarts, 0, 'in a row');
  s.clock.now += 10 * MIN;
  for (const n of [2, 3, 4]) {
    assert.equal(s.a.view().paused, null);
    await start(other(n));
    assert.equal(await over(other(n)), 'no_turn');
  }
  assert.equal(s.a.view().paused, 'no_turn');
});

test('a start that cannot be counted does not happen', async (t) => {
  const s = await switchedOn(t);
  assert.equal(s.a.ring(X, TO), null);
  const file = path.join(s.h.dataDir, RECORD_FILE);
  fs.rmSync(file);
  fs.mkdirSync(path.join(file, 'in the way'), { recursive: true });
  assert.deepEqual(await s.hook('changed'), NO);
  assert.equal(s.a.ringOf(X, TO)?.why, 'problem');
  fs.rmSync(file, { recursive: true });
});

test('the log and the record hold no text of a conversation, no path and no whole id of one in the log', async (t) => {
  const s = await switchedOn(t);
  message(s, T0 - 5 * MIN);
  s.a.ring(X, TO);
  await s.hook('changed');
  s.a.ring(X, TO);
  const logs = JSON.stringify(s.logs);
  assert.ok(logs.includes(X.slice(0, 8)) && !logs.includes(X) && !logs.includes(TO) && !logs.includes('שם'), logs);
  const { consent, ...rest } = s.record();
  assert.equal(consent?.folder, s.h.claude);
  assert.deepEqual(Object.keys(rest).sort(), ['allowBypass', 'paused', 'refusals', 'silentRings', 'silentStarts', 'starts', 'v']);
});
