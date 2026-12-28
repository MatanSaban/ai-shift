// The whole engine with the real Claude provider, on pretend apps and a pretend Claude Code folder: what a build that
// does not offer the automatic continue leaves alone, and by both routes one move from the limit to the next turn,
// with everything taken away again at the end. The hooks are run as Claude Code runs them (hookProgram.ts).
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { runHook } from './hookProgram.ts';
import { continueSentence, type ContinueRoute } from '../../../src/shared/autoContinue.ts';
import { continuePipe } from '../../../src/shared/continuePipe.ts';
import type { UiAction } from '../../../src/shared/contract.ts';
import { createClaudeProvider } from '../../../src/engine/claude/index.ts';
import { programPath } from '../../../src/engine/claude/autoContinue/entries.ts';
import { RECORD_FILE } from '../../../src/engine/claude/autoContinue/ledger.ts';
import { placeIn } from '../../../src/engine/claude/autoContinue/places.ts';
import { createEngine } from '../../../src/engine/index.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { ACC_B, buildClaudeFixture, ORG_B, TASK_STOPPED } from './fixture.ts';
import { listing } from './claudeHome.ts';
import { sleep, until } from '../core/continueSide.ts';
import { tempDir } from '../core/tmp.ts';

const A = 'claude:aaaaaaaa';
const B = 'claude:bbbbbbbb';

let pipes = 0;

async function setup(t: TestContext, route?: ContinueRoute) {
  const root = fs.realpathSync.native(tempDir('shift-autocontinue-'));
  const fx = buildClaudeFixture(root, Date.now());
  const env = { ...fx.env, SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', ProgramFiles: path.join(root, 'Program Files'), SHIFT_CONTINUE_PIPE: `\\\\.\\pipe\\ai-shift-tests-e${process.pid}-${++pipes}` };
  const dataDir = path.join(root, 'shift');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ transfer: { onLimit: 'ask', order: [A, B] }, accounts: { [B]: { target: true } } }));
  const launcher = createRecordingLauncher();
  const make = () => createEngine({
    dataDir, env, launcher, tickMs: 20,
    providers: [{
      id: 'claude',
      create: (ctx) => createClaudeProvider({ ...ctx, launcher }, {
        probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false }, desktopExe: fx.desktopExe,
        ...(route ? { autoContinue: { route, program: path.join(fx.localAppData, programPath()) } } : {}),
      }),
    }],
  });
  const engine = make();
  t.after(() => engine.stop());
  /** everything but the data folder: the Claude Code folder, the apps, the project */
  const outside = (): Record<string, string> => Object.fromEntries(Object.entries(listing(root)).filter(([k]) => !k.startsWith('shift/')));
  const tr = () => engine.getState().transfers.find((x) => x.taskId === TASK_STOPPED)!;
  return {
    fx, env, dataDir, launcher, engine, outside, tr,
    /** the limit stop is seen, and the user says yes to the move */
    async moves() {
      await until('the question', () => tr()?.state === 'pending');
      await engine.dispatch({ type: 'transfer.confirm', transferId: tr().id });
      await until('the move', () => ['running', 'awaiting_user', 'failed'].includes(tr().state));
    },
    links: () => launcher.calls.map((c) => c.spec?.args.at(-1)).filter((x) => x?.startsWith('claude:')),
  };
}

test('a build that does not offer it: whatever is asked of it, nothing changes outside the data folder', async (t) => {
  const s = await setup(t);
  const before = s.outside();
  await s.engine.start();
  const { autoContinue } = s.engine.getState();
  assert.equal(autoContinue, undefined);
  await s.moves();
  assert.deepEqual([s.tr().state, s.tr().detail, s.tr().notStarted, s.tr().canStart, s.tr().retry], ['awaiting_user', 'transfer.awaiting_takeover', undefined, undefined, undefined]);
  assert.deepEqual(s.links(), [`claude://resume?session=${TASK_STOPPED}`], 'the move itself is what it always was');
  const asks: UiAction[] = [
    { type: 'continue.check' }, { type: 'continue.enable' }, { type: 'continue.repair' }, { type: 'continue.pause', paused: false }, { type: 'continue.bypass', allow: true },
    { type: 'continue.test', accountId: B, taskId: TASK_STOPPED }, { type: 'tasks.continue', accountId: B, taskIds: [TASK_STOPPED] }, { type: 'continue.disable' },
  ];
  for (const a of asks) await s.engine.dispatch(a);
  await sleep(200);
  assert.equal(s.engine.getState().autoContinue, undefined);
  assert.equal(s.links().length, 1);
  await assert.rejects(new Promise((_ok, no) => { net.connect(continuePipe(s.env)).on('error', no); }), 'nobody listens');
  await s.engine.stop();
  assert.deepEqual(s.outside(), before);
  assert.equal(fs.existsSync(path.join(s.dataDir, RECORD_FILE)), false);
});

for (const route of ['P', 'S'] as const) {
  test(`route ${route}: one click on the card, then a conversation goes on by itself after its limit; switching it off leaves nothing`, async (t) => {
    const s = await setup(t, route);
    const before = s.outside();
    await s.engine.start();
    assert.equal(s.engine.getState().autoContinue?.on, false);
    await s.engine.dispatch({ type: 'continue.check' });
    assert.deepEqual(s.outside(), before);

    await s.engine.dispatch({ type: 'continue.enable' });
    await until('it is on', () => s.engine.getState().autoContinue?.on);
    await s.moves();
    assert.deepEqual([s.tr().state, s.tr().detail], ['running', 'transfer.auto_continue']);
    assert.deepEqual(s.links(), [`claude://resume?session=${TASK_STOPPED}`]);

    // the Claude app imports the conversation and opens it: Claude Code runs the hook, and Claude goes on
    const record = path.join(s.fx.secondProfile, 'claude-code-sessions', ACC_B, ORG_B, `local_${TASK_STOPPED}.json`);
    fs.writeFileSync(record, JSON.stringify({ sessionId: `local_${TASK_STOPPED}`, cliSessionId: TASK_STOPPED, cwd: s.fx.cwd, createdAt: Date.now(), lastActivityAt: Date.now(), permissionMode: 'default' }));
    const place = placeIn(s.fx.homeClaudeDir, route, s.env);
    assert.deepEqual(await runHook(place, 'opened', TASK_STOPPED, ACC_B, s.env), { code: 2, out: '', err: continueSentence() });
    await until('the answer', () => s.engine.getState().autoContinue?.today === 1);
    assert.equal(s.tr().state, 'running', 'a yes is not yet a turn');
    const said = `${JSON.stringify({ type: 'assistant', timestamp: new Date(Date.now() + 1000).toISOString(), message: { role: 'assistant', content: [] } })}\n`;
    fs.appendFileSync(s.fx.transcript, said);
    await until('the end of the move', () => s.tr().state === 'done');
    assert.equal(s.tr().detail, 'transfer.auto_continued');

    await s.engine.dispatch({ type: 'continue.disable' });
    await until('it is off', () => s.engine.getState().autoContinue?.on === false && !s.engine.getState().autoContinue?.busy);
    const after = s.outside();
    delete after[path.relative(s.fx.root, record).split(path.sep).join('/')];
    const transcript = path.relative(s.fx.root, s.fx.transcript).split(path.sep).join('/');
    after[transcript] = after[transcript].replace(said, '');
    assert.deepEqual(after, before, 'only what the app and Claude wrote themselves is new');
  });
}
