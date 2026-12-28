// The automatic continue inside the Claude provider: it rings before the link of a move, opens a conversation again
// for a later try, and reads the accounts, the versions and the ways of working from the files of the pretend apps
// (fixture.ts). A build that does not offer it does none of that. No app and no Claude runs.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runHook } from './hookProgram.ts';
import { continueSentence, type ContinueRoute } from '../../../src/shared/autoContinue.ts';
import type { HandoffRequest, Launcher } from '../../../src/shared/contract.ts';
import { createClaudeProvider, type ClaudeProviderOptions } from '../../../src/engine/claude/index.ts';
import { programPath } from '../../../src/engine/claude/autoContinue/entries.ts';
import { RECORD_FILE } from '../../../src/engine/claude/autoContinue/ledger.ts';
import { placeIn } from '../../../src/engine/claude/autoContinue/places.ts';
import { AWAY_URL } from '../../../src/engine/claude/wake.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { ACC_B, buildClaudeFixture, ORG_B, TASK_B, TASK_STOPPED, type ClaudeFixture } from './fixture.ts';
import { listing } from './claudeHome.ts';
import { tempDir } from '../core/tmp.ts';

const NOW = Date.parse('2026-12-07T12:00:00Z'); // not after today: the fixture's files are as old as they look
const A = 'claude:aaaaaaaa';
const B = 'claude:bbbbbbbb';
const ROUTES: ContinueRoute[] = ['P', 'S'];

let pipes = 0;

function setup(t: TestContext, route: ContinueRoute | null | undefined, o: { fx?: ClaudeFixture; app?: boolean } = {}) {
  const root = o.fx?.root ?? fs.realpathSync.native(tempDir('shift-autocontinue-'));
  const fx = o.fx ?? buildClaudeFixture(root, NOW);
  const env = { ...fx.env, SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', ProgramFiles: path.join(root, 'Program Files'), SHIFT_CONTINUE_PIPE: `\\\\.\\pipe\\ai-shift-tests-p${process.pid}-${++pipes}` };
  const dataDir = path.join(root, 'shift');
  const place = placeIn(fx.homeClaudeDir, route ?? 'P', env);
  const bells = (): string[] => (fs.existsSync(place.bells) ? fs.readdirSync(place.bells) : []);
  const rec = createRecordingLauncher();
  const opened: string[] = [];
  const launcher: Launcher = {
    ...rec,
    async launch(spec) {
      opened.push(`${path.basename(spec.args[0].replace(/^--user-data-dir=/, ''))} ${spec.args.at(-1)}, bells: ${bells().length}`);
      if (o.app === false) throw new Error('no');
      return rec.launch(spec);
    },
  };
  const logs: Array<{ m: string; d: unknown }> = [];
  const autoContinue: ClaudeProviderOptions['autoContinue'] = route === undefined ? undefined : { route, program: path.join(fx.localAppData, programPath()) };
  const p = createClaudeProvider(
    { dataDir, env, now: () => NOW, log: (_l, m, d) => void logs.push({ m, d }), launcher, onChange() {} },
    { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false }, desktopExe: fx.desktopExe, ...(autoContinue ? { autoContinue } : {}) },
  );
  t.after(() => p.stop());
  const move = (wake?: boolean) => {
    const task = p.accounts().find((a) => a.id === A)!.tasks.find((x) => x.id === TASK_STOPPED)!;
    return p.receiveHandoff(B, { transferId: 'tr_1', task, transcriptPath: null, briefPath: null, continuePrompt: 'my own words', method: 'claude_desktop', permissionMode: 'inherit', wake } satisfies HandoffRequest);
  };
  /** the app imports the moved conversation into the target account: it makes a record of its own there */
  const record = (id: string, change: object): void => {
    const file = path.join(fx.secondProfile, 'claude-code-sessions', ACC_B, ORG_B, `local_${id}.json`);
    const old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as object : { sessionId: `local_${id}`, cliSessionId: id, cwd: fx.cwd, createdAt: NOW, lastActivityAt: NOW };
    fs.writeFileSync(file, JSON.stringify({ ...old, ...change }));
  };
  const hook = (event: 'opened' | 'changed', id: string) => runHook(place, event, id, ACC_B, env);
  return { fx, env, dataDir, place, p, rec, opened, logs, bells, move, record, hook };
}

async function ready(t: TestContext, route: ContinueRoute | null | undefined, o: Parameters<typeof setup>[2] = {}) {
  const s = setup(t, route, o);
  await s.p.start();
  await s.p.ready();
  return s;
}

const YES = { code: 2, out: '', err: continueSentence() };

test('a move because of a limit rings before it opens the link, in the app of the other account', async (t) => {
  for (const route of ROUTES) {
    const s = await ready(t, route);
    await s.p.autoContinue!.enable();
    assert.equal(s.p.autoContinue!.on(), true, JSON.stringify(s.logs));
    assert.deepEqual(await s.move(true), { state: 'running', detail: 'transfer.auto_continue', prompt: 'my own words' });
    assert.deepEqual(s.opened, [`ClaudeProfile-Second claude://resume?session=${TASK_STOPPED}, bells: 1`]);
    assert.equal(s.p.autoContinue!.ringOf(B, TASK_STOPPED)?.state, 'ringing');
    assert.equal(s.p.autoContinue!.ringOf(A, TASK_STOPPED), null);
    s.record(TASK_STOPPED, { permissionMode: 'plan' });
    assert.deepEqual(await s.hook('opened', TASK_STOPPED), YES, 'the words of the user are not sent, only the one sentence');
    await s.p.autoContinue!.disable();
    await s.p.stop();
  }
});

test('a move that the user asked for, or one with the feature off, is what it always was', async (t) => {
  const s = await ready(t, 'P');
  const waits = { state: 'awaiting_user', detail: 'transfer.awaiting_takeover', prompt: 'my own words' };
  assert.deepEqual(await s.move(true), { ...waits, notStarted: 'off' });
  await s.p.autoContinue!.enable();
  assert.deepEqual(await s.move(), waits);
  assert.deepEqual([s.bells(), s.opened.length], [[], 2]);
});

test('why it did not ring goes with the answer; the app that cannot be opened takes the bell back', async (t) => {
  const s = await ready(t, 'P');
  await s.p.autoContinue!.enable();
  s.record(TASK_STOPPED, { permissionMode: 'bypassPermissions' });
  assert.equal((await s.move(true)).notStarted, 'mode', 'the copy in the target account counts');
  s.record(TASK_STOPPED, { permissionMode: 'default' });
  // an old Claude Code in the app of the target account; the other app has a new one
  const clis = path.join(s.fx.secondProfile, 'claude-code');
  fs.renameSync(path.join(clis, '2.1.399'), path.join(clis, '2.1.300'));
  assert.equal((await s.move(true)).notStarted, 'too_old');
  fs.renameSync(path.join(clis, '2.1.300'), path.join(clis, '2.1.399'));
  s.record(TASK_STOPPED, { turnOpenAt: NOW - 1000 });
  assert.equal((await s.move(true)).notStarted, 'working');
  s.record(TASK_STOPPED, { turnOpenAt: null });
  fs.appendFileSync(s.fx.transcript, `${JSON.stringify({ type: 'assistant', timestamp: new Date(NOW - 1000).toISOString(), message: { content: [{ type: 'text', text: 'Leaving a note before I stop' }] } })}\n`);
  assert.equal((await s.move(true)).notStarted, 'working', 'it still writes after the limit');

  const none = await ready(t, 'P', { app: false });
  await none.p.autoContinue!.enable();
  assert.equal((await none.move(true)).state, 'failed');
  assert.deepEqual([none.opened.length, none.bells(), none.p.autoContinue!.ringOf(B, TASK_STOPPED)], [1, [], null]);
});

test('a later try: rings, and opens another page and then the conversation, unless its hook asked already', async (t) => {
  const s = await ready(t, 'P');
  const side = s.p.autoContinue!;
  await side.enable();
  const slept: number[] = [];
  const how = { stillOk: () => true, sleep: async (ms: number) => void slept.push(ms) };
  assert.deepEqual(await side.startAgain(B, TASK_B, how), { result: 'rang' });
  assert.deepEqual(s.opened, [`ClaudeProfile-Second ${AWAY_URL}, bells: 1`, `ClaudeProfile-Second claude://resume?session=${TASK_B}, bells: 1`]);
  assert.deepEqual([slept.filter((ms) => ms === 250).length, slept.at(-1)], [20, 3000]);
  side.drop(B, TASK_B);

  s.opened.length = 0;
  let asked = false;
  const open = async (): Promise<void> => {
    if (asked) return;
    asked = true;
    assert.deepEqual(await s.hook('changed', TASK_B), YES);
  };
  assert.deepEqual(await side.startAgain(B, TASK_B, { stillOk: () => true, sleep: open }), { result: 'rang' });
  assert.deepEqual([s.opened, side.ringOf(B, TASK_B)?.state], [[], 'started'], 'it is open and answered by itself');

  // refused; the user comes back before the second page; an account that is not there
  assert.deepEqual(await side.startAgain(B, TASK_B, how), { result: 'refused', why: 'gap' });
  s.record(TASK_STOPPED, { permissionMode: 'plan' });
  let away = 0;
  assert.deepEqual(await side.startAgain(B, TASK_STOPPED, { stillOk: () => ++away < 3, sleep: async () => {} }), { result: 'aborted' });
  assert.deepEqual([s.opened, s.bells()], [[`ClaudeProfile-Second ${AWAY_URL}, bells: 1`], []]);
  assert.deepEqual(await side.startAgain('claude:cccccccc', TASK_B, how), { result: 'no_app' });
});

test('a build that does not offer it: no hook, no bell, no pipe, and not one byte in the Claude Code folder', async (t) => {
  for (const route of [undefined, null]) {
    const s = setup(t, route);
    const before = listing(s.fx.homeClaudeDir);
    await s.p.start();
    await s.p.ready();
    assert.equal(s.p.autoContinue, null);
    assert.deepEqual(await s.move(true), { state: 'awaiting_user', detail: 'transfer.awaiting_takeover', prompt: 'my own words' });
    await s.p.refresh();
    await s.p.stop();
    assert.deepEqual(listing(s.fx.homeClaudeDir), before);
    assert.equal(fs.existsSync(path.join(s.dataDir, RECORD_FILE)), false);
    assert.ok(!s.logs.some((l) => l.m.startsWith('automatic continue')));
  }
});

test('... and it takes away what an earlier build put there', async (t) => {
  for (const route of ROUTES) {
    const s = await ready(t, route);
    const before = listing(s.fx.homeClaudeDir);
    await s.p.autoContinue!.enable();
    assert.equal(s.p.autoContinue!.on(), true);
    await s.p.stop();
    assert.notDeepEqual(listing(s.fx.homeClaudeDir), before);
    const next = await ready(t, null, { fx: s.fx });
    assert.equal(next.p.autoContinue, null);
    assert.deepEqual(listing(s.fx.homeClaudeDir), before, route);
  }
});
