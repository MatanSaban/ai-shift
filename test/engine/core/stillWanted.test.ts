// Between the click on a move and its window AI-Shift looks for the folder of the conversation and for the program, and
// checks the program. That can take seconds. What happens meanwhile counts: a move that was cancelled, or whose
// conversation goes on in its own app, opens nothing.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createClaudeProvider } from '../../../src/engine/claude/index.ts';
import { seatDirFor } from '../../../src/engine/claude/seats.ts';
import { createEngine } from '../../../src/engine/index.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { VENDORS } from '../../../src/engine/trust.ts';
import { ACC_A, ACC_B, buildClaudeFixture, ORG_A, ORG_B, signInSeat, TASK_STOPPED } from '../claude/fixture.ts';
import { A, B, blocked, CX, limited, MIN, passes, setup, T0, until } from './fake.ts';
import { account } from './helpers.ts';
import { tempDir } from './tmp.ts';

const both = { agreed: { claude: 1, codex: 1 } };

/** Something that takes a while: `asked` = it has begun, `answer` ends it, and from then on it takes no time. */
function slow() {
  let answer = (): void => {};
  const silence = new Promise<void>((r) => { answer = r; });
  const s = { asked: false, answer, wait: (): Promise<void> => { s.asked = true; return silence; } };
  return s;
}

/** The engine with the real Claude provider, and a move from its first account into a window of the second. */
async function withClaude(t: TestContext, o: { folder?: ReturnType<typeof slow>; check?: ReturnType<typeof slow> }) {
  const root = fs.realpathSync.native(tempDir('shift-wanted-'));
  const fx = buildClaudeFixture(root, Date.now(), 10 * MIN);
  const dataDir = path.join(root, 'shift');
  signInSeat(seatDirFor(dataDir, ACC_B), ORG_B);
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ transfer: { onLimit: 'off' }, accounts: { 'claude:bbbbbbbb': { target: true } } }));
  const launcher = createRecordingLauncher();
  const engine = createEngine({
    dataDir, env: { ...fx.env, SystemRoot: process.env.SystemRoot }, launcher, tickMs: 10,
    openSigned: async (file) => { // the check of a program: it reads the whole file
      await o.check?.wait();
      return { path: file, signer: VENDORS.claude.organisation, close() {} };
    },
    providers: [{ id: 'claude', create: (ctx) => createClaudeProvider(ctx, { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false }, desktopExe: fx.desktopExe }) }],
  });
  t.after(() => engine.stop());
  await engine.start();
  await until(() => engine.getState().accounts.find((a) => a.id === 'claude:bbbbbbbb')?.seat.connected === true, 'the account');

  const { stat } = fs.promises;
  t.mock.method(fs.promises, 'stat', async (p: string) => {
    if (p === fx.cwd) await o.folder?.wait();
    return stat(p);
  });
  const now = Date.now();
  return {
    engine, launcher,
    tr: () => engine.getState().transfers.find((x) => x.taskId === TASK_STOPPED)!, // the newest
    failed: () => engine.getState().notices.filter((n) => n.text === 'notice.transfer_failed').map((n) => n.params?.detail),
    click: () => engine.dispatch({ type: 'transfer.request', taskId: TASK_STOPPED, fromAccountId: 'claude:aaaaaaaa', toAccountId: 'claude:bbbbbbbb', method: 'claude_cli' }),
    /** the user writes the next message in the app of the first account */
    async goesOn(): Promise<void> {
      const record = path.join(fx.mainProfile, 'claude-code-sessions', ACC_A, ORG_A, `local_${TASK_STOPPED}.json`);
      const { error: _error, errorAt: _errorAt, ...rest } = JSON.parse(fs.readFileSync(record, 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(record, JSON.stringify({ ...rest, turnOpenAt: now, lastTurnEdgeAt: now, latestUserFrameAt: now, lastActivityAt: now }));
      await engine.dispatch({ type: 'refresh' });
    },
  };
}

for (const what of ['folder', 'check'] as const) {
  const meanwhile = what === 'folder' ? 'while the folder is looked for' : 'while the program is checked';

  test(`cancelled ${meanwhile}: no window; a new click opens one`, async (t) => {
    const wait = slow();
    const s = await withClaude(t, { [what]: wait });
    await s.click();
    await until(() => wait.asked, meanwhile);
    const { id } = s.tr();
    await s.engine.dispatch({ type: 'transfer.cancel', transferId: id });
    wait.answer();
    await s.click();
    await until(() => s.tr().state === 'running', 'the window of the new click');
    await passes();
    assert.equal(s.launcher.calls.length, 1, 'one window, not two');
    assert.deepEqual([s.engine.getState().transfers.find((x) => x.id === id)?.state, s.failed()], ['cancelled', []]);
  });

  test(`the user goes on in the first account ${meanwhile}: no window, and the card says why`, async (t) => {
    const wait = slow();
    const s = await withClaude(t, { [what]: wait });
    await s.click();
    await until(() => wait.asked, meanwhile);
    await s.goesOn();
    wait.answer();
    await until(() => s.tr().state !== 'countdown', 'the end of the move');
    assert.deepEqual([s.tr().state, s.tr().detail, s.failed(), s.launcher.calls], ['cancelled', 'transfer.task_running', ['transfer.task_running'], []]);
  });
}

test('a stopped conversation begins to write again in that moment: the move waits, and goes once it is quiet', async (t) => {
  const s = setup(t, { targets: [B], claude: [account(A, { usage: blocked(), tasks: [limited('one', A, T0 - MIN)] }), account(B)] });
  await s.engine.start();
  await until(() => s.tr()?.state === 'pending', 'the question');
  s.claude.whileOpening = () => { s.claude.written.set('one', s.clock.now); };
  await s.act({ type: 'transfer.confirm', transferId: s.tr()!.id });
  await until(() => s.tr()?.detail === 'transfer.task_finishing', 'the reason');
  assert.deepEqual([s.tr()?.state, s.moved()], ['countdown', 0]);
  s.claude.whileOpening = null;
  s.clock.now += 95_000;
  await until(() => s.claude.moved.length === 1, 'the move');
});

test('the settings change in that moment: decided anew, and what was a draft for the one account is none for the next', async (t) => {
  const s = setup(t, {
    targets: [CX], state: both, settings: { transfer: { onLimit: 'auto', countdownSec: 20 } },
    claude: [account(A, { usage: blocked(), tasks: [limited('one', A, T0 - MIN)] }), account(B)],
  });
  await s.engine.start();
  await until(() => s.tr()?.state === 'countdown', 'the countdown');
  s.codex.whileOpening = () => s.patch({}, { [CX]: { target: false }, [B]: { target: true } }) as Promise<void>;
  s.clock.now += 21_000;
  await until(() => s.tr()?.state === 'awaiting_user', 'the move');
  assert.deepEqual([s.tr()?.toAccountId, s.codex.moved.length, s.claude.moved.length], [B, 0, 1]);
  assert.equal(s.tr()?.draft, undefined, 'the conversation itself went there, not a prepared text');
});
