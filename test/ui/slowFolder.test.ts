// The folder of a conversation is on a server that does not answer. The question before a move to Claude waits in the
// background and gives up after a while; the bar, which the same process moves, goes on following the pointer.
import './fakeElectron.ts'; // before the window class
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { FakeWindow } from './fakeElectron.ts';
import { fakeElectron } from './fakeElectron.ts';
import { ACC_A, buildClaudeFixture, ORG_A, signInSeat } from '../engine/claude/fixture.ts';
import { tempDir } from '../engine/core/tmp.ts';
import { createClaudeProvider } from '../../src/engine/claude/index.ts';
import { seatDirFor } from '../../src/engine/claude/seats.ts';
import { createRecordingLauncher } from '../../src/engine/launchers.ts';
import { folderExists, folderGone } from '../../src/engine/util.ts';

const NOW = Date.now();
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A folder on a server that is silent: a question in the background gets no answer, one in the foreground holds the whole process for `ms`. */
function silentServer(t: TestContext, share: string, ms: number): { far: string; asked: () => number } {
  const far = `\\\\server.invalid\\${share}\\demo-app`;
  const { stat } = fs.promises;
  const { existsSync } = fs;
  let asked = 0;
  t.mock.method(fs.promises, 'stat', (p: string) => {
    if (p !== far) return stat(p);
    asked++;
    return new Promise(() => {});
  });
  t.mock.method(fs, 'existsSync', (p: string) => {
    if (p !== far) return existsSync(p);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    return false;
  });
  return { far, asked: () => asked };
}

/** The real window class on a pretend window, 900 x 60 at the top; the pointer goes onto it and off it every 100 ms. */
async function bar(): Promise<FakeWindow> {
  const { WidgetWindow } = await import('../../src/main/widgetWindow.ts');
  const over = { x: 1024, y: 10 };
  const w = new WidgetWindow({
    preload: 'p',
    load: async () => {},
    log: () => {},
    win32: null,
    display: () => ({ monitor: 'primary', hideOnFullscreen: true, revealDelayMs: 0, hideDelayMs: 0 }),
    pollPointer: true,
    input: { cursor: () => (Math.floor(Date.now() / 100) % 2 ? over : { x: 5, y: 900 }), keyDown: () => false },
  });
  const f = (await fakeElectron()).BrowserWindow.last;
  f.emit('ready-to-show');
  w.layout({ width: 900, height: 60, focusable: false, panelOpen: false, solids: [{ x: 0, y: 0, width: 900, height: 60 }] });
  return f;
}

test('a folder that does not answer: the bar follows the pointer all the time, and the move ends with "the folder is not there"', async (t) => {
  const LIMIT = 1000;
  const { far } = silentServer(t, 'one', LIMIT);
  const root = tempDir('shift-far-');
  const fx = buildClaudeFixture(root, NOW);
  const dataDir = path.join(root, 'shift');
  signInSeat(seatDirFor(dataDir, ACC_A), ORG_A);
  const launcher = createRecordingLauncher();
  const p = createClaudeProvider(
    { dataDir, env: fx.env, now: () => NOW, log: () => {}, launcher, onChange: () => {} },
    { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false }, desktopExe: fx.desktopExe, folderAnswerMs: LIMIT },
  );
  const f = await bar();
  t.after(async () => { f.emit('closed'); await p.stop(); });
  await p.start();
  await p.ready();
  const [A, B] = p.accounts();
  /** how often the bar noticed that the pointer came or went */
  const followed = (): number => f.calls.filter((c) => c.startsWith('setIgnoreMouseEvents')).length;
  await wait(300);
  assert.ok(followed() > 0, 'the bar follows the pointer');

  const before = followed();
  const since = performance.now();
  const answer = await p.receiveHandoff(A.id, { transferId: 'tr_1', task: { ...B.tasks[0], cwd: far }, transcriptPath: null, briefPath: null, continuePrompt: '', method: 'claude_cli', permissionMode: 'inherit' });
  const took = performance.now() - since;
  assert.deepEqual(answer, { state: 'failed', detail: 'transfer.no_cwd' });
  assert.ok(took >= LIMIT - 20 && took < LIMIT + 3000, `it took ${Math.round(took)} ms`);
  assert.ok(followed() - before >= 4, `the bar moved ${followed() - before} times in ${Math.round(took)} ms`);
  assert.deepEqual(launcher.calls, []);
});

test('is the folder there? A file, a path without a drive and no answer in time are no; one question at a time per folder', async (t) => {
  const dir = tempDir('shift-folder-');
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'x');
  const asked: [string | null, boolean][] = [[dir, true], [file, false], [path.join(dir, 'none'), false], ['demo-app', false], ['', false], [null, false]];
  for (const [p, there] of asked) assert.equal(await folderExists(p), there, String(p));
  // gone is said only when Windows says so
  for (const p of [file, path.join(dir, 'none'), path.join(file, 'below')]) assert.equal(await folderGone(p), true, p);
  for (const p of [dir, 'demo-app', '/home/demo/none', '', null]) assert.equal(await folderGone(p), false, String(p));

  const { far, asked: questions } = silentServer(t, 'two', 0);
  assert.deepEqual(await Promise.all([folderExists(far, 50), folderExists(far, 50)]), [false, false]);
  assert.equal(await folderExists(far, 50), false);
  assert.equal(await folderGone(far, 50), false);
  assert.equal(questions(), 1);
  assert.equal(await folderExists(dir), true, 'another folder is not held up');
});
