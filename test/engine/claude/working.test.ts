// When a Claude conversation counts as working after a limit stopped it: as long as messages still arrive. Turns that
// are open are in openTurns.test.ts.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createClaudeProvider } from '../../../src/engine/claude/index.ts';
import { newestMessageAt } from '../../../src/engine/claude/transcript.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { buildClaudeFixture, TASK_STOPPED } from './fixture.ts';
import { tempDir } from '../core/tmp.ts';

const NOW = Date.parse('2030-01-07T10:00:00Z');
const MIN = 60_000;
const STOP = NOW - 2 * MIN;
const SINCE = STOP + 5_000;
const iso = (at: number): string => new Date(at).toISOString();

function setup(t: TestContext) {
  const root = tempDir('shift-working-');
  const fx = buildClaudeFixture(root, NOW); // the limit stop is two minutes old, the open turn one minute
  const clock = { now: NOW };
  const p = createClaudeProvider(
    { dataDir: path.join(root, 'shift'), env: fx.env, now: () => clock.now, log: () => {}, launcher: createRecordingLauncher(), onChange: () => {} },
    { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false }, desktopExe: fx.desktopExe },
  );
  t.after(() => p.stop());
  const status = (id: string) => p.accounts().flatMap((a) => a.tasks).find((x) => x.id === id)?.status;
  /** appends a line to a file, which then has the time of the clock */
  const append = (file: string, line: object): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
    fs.utimesSync(file, clock.now / 1000, clock.now / 1000);
  };
  fs.utimesSync(fx.transcript, STOP / 1000, STOP / 1000);
  // the records are as old as they say (the provider skips files that are older than its window)
  const sessions = path.join(fx.mainProfile, 'claude-code-sessions');
  for (const f of fs.readdirSync(sessions, { recursive: true, withFileTypes: true })) if (f.isFile()) fs.utimesSync(path.join(f.parentPath, f.name), NOW / 1000, NOW / 1000);
  return { fx, clock, p, status, append };
}

test('the newest message: only what the user or Claude wrote counts, not other lines of the app, not half a line', () => {
  const file = path.join(tempDir('shift-newest-'), 'a.jsonl');
  const lines = [
    { type: 'user', timestamp: iso(NOW - 9 * MIN), message: { content: 'Sort the photos' } },
    { type: 'assistant', timestamp: iso(NOW - 8 * MIN), message: { content: [{ type: 'text', text: 'Done' }] } },
    { type: 'last-prompt', lastPrompt: 'the word "type":"user" inside a text', timestamp: iso(NOW) },
    { type: 'custom-title', title: 'Photos', timestamp: iso(NOW) },
  ];
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n{"type":"user","timest`);
  assert.equal(newestMessageAt(file), NOW - 8 * MIN);
  fs.appendFileSync(file, `amp":0}\n${JSON.stringify(lines[0])}\n`);
  assert.equal(newestMessageAt(file), NOW - 8 * MIN, 'a message can be written after a newer one');
  fs.writeFileSync(file, '');
  assert.equal(newestMessageAt(file), null);
  assert.equal(newestMessageAt(`${file}.none`), null);
});

test('stopped by a limit and quiet: not writing. A message after the stop, a moment ago: still writing, for 90 seconds', async (t) => {
  const s = setup(t);
  await s.p.start();
  assert.equal(s.status(TASK_STOPPED), 'limit_stopped');
  assert.equal(s.p.stillWriting(TASK_STOPPED, SINCE), false);
  s.append(s.fx.transcript, { type: 'assistant', timestamp: iso(NOW - 1000), message: { content: [{ type: 'text', text: 'Leaving a note before I stop' }] } });
  assert.equal(s.p.stillWriting(TASK_STOPPED, SINCE), true);
  s.clock.now = NOW + 91_000;
  assert.equal(s.p.stillWriting(TASK_STOPPED, SINCE), false);
  assert.equal(s.p.stillWriting('00000000-0000-4000-8000-000000000001', 0), false, 'a conversation without a file');
});

test('no limit stopped it: a message a moment ago counts, and the time of the file says nothing about messages', async (t) => {
  const s = setup(t);
  await s.p.start();
  s.clock.now = NOW + 5 * MIN;
  s.append(s.fx.transcript, { type: 'last-prompt', lastPrompt: 'Also make the tests cover the empty state' });
  assert.equal(s.p.stillWriting(TASK_STOPPED, null), false);
  s.append(s.fx.transcript, { type: 'user', timestamp: iso(s.clock.now - 1000), message: { content: 'Go on' } });
  fs.utimesSync(s.fx.transcript, STOP / 1000, STOP / 1000);
  assert.equal(s.p.stillWriting(TASK_STOPPED, null), true);
});

test('without a message at the end of the file its time decides', async (t) => {
  const s = setup(t);
  await s.p.start();
  fs.writeFileSync(s.fx.transcript, `${JSON.stringify({ type: 'attachment', data: 'x'.repeat(300_000) })}\n`);
  for (const [at, answer] of [[NOW - 1000, true], [NOW - 91_000, false], [SINCE - 1000, false]] as const) {
    fs.utimesSync(s.fx.transcript, at / 1000, at / 1000);
    assert.equal(s.p.stillWriting(TASK_STOPPED, SINCE), answer);
  }
});

test('lines that the app writes when the user only looks at the conversation are no work', async (t) => {
  const s = setup(t);
  await s.p.start();
  s.append(s.fx.transcript, { type: 'last-prompt', lastPrompt: 'Also make the tests cover the empty state' });
  assert.equal(s.p.stillWriting(TASK_STOPPED, SINCE), false);
});

test('an agent of the conversation that still writes counts, for three minutes', async (t) => {
  const s = setup(t);
  await s.p.start();
  s.append(path.join(s.fx.transcript.replace(/\.jsonl$/, ''), 'subagents', 'agent-one.jsonl'), { type: 'assistant' });
  assert.equal(s.p.stillWriting(TASK_STOPPED, SINCE), true);
  s.clock.now = NOW + 181_000;
  assert.equal(s.p.stillWriting(TASK_STOPPED, SINCE), false);
});
