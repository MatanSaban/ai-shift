// The record of a turn that never ended: it counts only while the Claude app that wrote it runs, which the file
// `lockfile` in its profile folder tells. In doubt the turn is open. Pretend profiles only.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClaudeProvider } from '../../../src/engine/claude/index.ts';
import { QUIET_MS } from '../../../src/engine/claude/openTurns.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { buildClaudeFixture, encodeCwd, TASK_RUNNING } from './fixture.ts';
import { tempDir } from '../core/tmp.ts';

const MIN = 60_000;
/** when the open turn began. The pretend clock runs a minute ahead, so that no file is newer than it. */
const TURN = Date.now() - 10 * MIN;

function setup(t: TestContext, turn = TURN) {
  const root = tempDir('shift-turns-');
  const fx = buildClaudeFixture(root, turn + MIN); // its open turn is a minute old
  const clock = { now: turn + 11 * MIN };
  const lock = path.join(fx.mainProfile, 'lockfile');
  const transcript = path.join(fx.homeClaudeDir, 'projects', encodeCwd(fx.cwd), `${TASK_RUNNING}.jsonl`);
  const at = (file: string, time: number): void => fs.utimesSync(file, time / 1000, time / 1000);
  const write = (file: string, time: number): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    at(file, time);
  };
  const record = fs.readdirSync(path.join(fx.mainProfile, 'claude-code-sessions'), { recursive: true, encoding: 'utf8' }).find((f) => f.includes(TASK_RUNNING))!;
  const recordFile = path.join(fx.mainProfile, 'claude-code-sessions', record);
  at(recordFile, turn);
  write(transcript, turn);
  const start = async () => {
    const p = createClaudeProvider(
      { dataDir: path.join(root, 'shift'), env: fx.env, now: () => clock.now, log: () => {}, launcher: createRecordingLauncher(), onChange: () => {} },
      { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false }, desktopExe: fx.desktopExe },
    );
    t.after(() => p.stop());
    await p.start();
    /** what the user sees of the conversation, and what a move goes by; they must agree */
    const open = async (): Promise<boolean> => {
      await p.refresh();
      const status = p.accounts().flatMap((a) => a.tasks).find((x) => x.id === TASK_RUNNING)?.status;
      assert.equal(status, p.turnActivity(TASK_RUNNING).open ? 'running' : 'idle');
      return status === 'running';
    };
    return { p, open };
  };
  return {
    clock, lock, transcript, recordFile, at, write, start,
    /** the app of the profile starts */
    appStarts: (time: number) => write(lock, time),
    appEnds: () => fs.unlinkSync(lock),
    later: (ms: number) => { clock.now += ms; },
  };
}

test('the app ended in the middle of a turn: the turn is over after a quiet while, also for an AI-Shift that starts later', async (t) => {
  const s = setup(t);
  s.appStarts(TURN - 60 * MIN);
  const { p, open } = await s.start();
  s.later(5 * 60 * MIN);
  assert.equal(await open(), true, 'the app runs: a turn can wait for the user for hours');
  s.appEnds();
  assert.equal(await open(), false);
  await p.stop();
  assert.equal(await (await s.start()).open(), false);
});

test('the app was started again: a turn from before that is over, a later one is open', async (t) => {
  const s = setup(t);
  s.appStarts(TURN + 30_000);
  const { open } = await s.start();
  s.later(QUIET_MS + MIN);
  assert.equal(await open(), false);
  s.appStarts(TURN - 30_000);
  assert.equal(await open(), true);
});

test('after a power cut the file is still there: the turn is open until the app was started once', async (t) => {
  const turn = Date.now() + 5 * MIN; // so the file is made before the turn, by its creation time too
  const s = setup(t, turn);
  s.appStarts(turn - MIN);
  const { open } = await s.start();
  s.later(12 * 60 * MIN);
  assert.equal(await open(), true, 'nothing tells it from an app that runs');
  s.appStarts(s.clock.now); // the app takes the file that is there, which keeps its creation time
  assert.ok(fs.statSync(s.lock).birthtimeMs < turn);
  s.later(1000);
  assert.equal(await open(), false);
});

test('when Windows was started says nothing: a clock that is set forward would move it past a turn that runs', async (t) => {
  const s = setup(t);
  s.appStarts(TURN - 60 * MIN);
  const { open } = await s.start();
  t.mock.method(os, 'uptime', () => 60);
  s.later(2 * 60 * MIN);
  assert.equal(await open(), true);
});

test('Claude Code can outlive the app for a step: the turn is open until the conversation and its agents were quiet', async (t) => {
  const s = setup(t);
  s.appStarts(TURN - 60 * MIN);
  const { open } = await s.start();
  s.appEnds();
  s.clock.now = TURN + QUIET_MS;
  assert.equal(await open(), true, 'the turn itself is not that old');
  s.at(s.transcript, s.clock.now);
  s.later(QUIET_MS);
  assert.equal(await open(), true, 'the transcript');
  s.write(path.join(s.transcript.replace(/\.jsonl$/, ''), 'subagents', 'agent-one.jsonl'), s.clock.now);
  s.later(QUIET_MS);
  assert.equal(await open(), true, 'an agent');
  s.later(MIN);
  assert.equal(await open(), false);
});

test('a profile in which the file was never seen: a missing one says nothing', async (t) => {
  const s = setup(t);
  const { open } = await s.start();
  s.later(3 * 24 * 60 * MIN);
  assert.equal(await open(), true);
  s.appStarts(TURN - MIN); // now it is known that this app makes one
  assert.equal(await open(), true);
  s.appEnds();
  assert.equal(await open(), false);
});

test('records that change while the file is missing: this app works without it, so nothing is concluded any more', async (t) => {
  const s = setup(t);
  s.appStarts(TURN - 60 * MIN);
  const { p, open } = await s.start();
  s.appEnds();
  s.at(s.recordFile, TURN + 1000); // the last thing the app wrote before it ended
  s.later(60 * MIN);
  assert.equal(await open(), false);
  s.at(s.recordFile, TURN + 2000);
  assert.equal(await open(), true);
  await p.stop();
  assert.equal(await (await s.start()).open(), true, 'also after a restart of AI-Shift');
});

test('no clear answer about the file, or a time ahead of the clock: open', async (t) => {
  const s = setup(t);
  s.appStarts(TURN - 60 * MIN);
  const { open } = await s.start();
  s.appEnds();
  s.later(60 * MIN);
  const { lstatSync } = fs;
  const refused = t.mock.method(fs, 'lstatSync', (file: string, ...rest: []) => {
    if (file === s.lock) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    return lstatSync(file, ...rest);
  });
  assert.equal(await open(), true);
  refused.mock.restore();
  assert.equal(await open(), false);
  s.appStarts(s.clock.now + 60 * MIN);
  assert.equal(await open(), true);
});
