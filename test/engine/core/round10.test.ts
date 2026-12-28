// Is the user at the PC? AI-Shift tries an automatic continue again only while nobody is
// (continue-flow.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { userAway, RETRY_IDLE_SEC, type Presence } from '../../../src/engine/index.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { fakeClaude } from './continueSide.ts';
import { createEngine } from './helpers.ts';
import { tempDir } from './tmp.ts';

test('userAway: locked or idle >= 300 s; no seam, null or a throw = present', () => {
  assert.equal(userAway(undefined), false);
  assert.equal(userAway(() => null), false);
  assert.equal(userAway(() => { throw new Error('x'); }), false);
  assert.equal(userAway(() => ({ idleSec: RETRY_IDLE_SEC - 1, locked: false })), false);
  assert.equal(userAway(() => ({ idleSec: RETRY_IDLE_SEC, locked: false })), true);
  assert.equal(userAway(() => ({ idleSec: 0, locked: true })), true);
});

test('presence with fullscreen: fullscreen + long idle = present; locked + fullscreen = away; unknown fullscreen = the idle rule', () => {
  assert.equal(userAway(() => ({ idleSec: 3600, locked: false, fullscreen: true })), false, 'a game or a film');
  assert.equal(userAway(() => ({ idleSec: 0, locked: true, fullscreen: true })), true, 'locked wins');
  assert.equal(userAway(() => ({ idleSec: RETRY_IDLE_SEC, locked: false, fullscreen: false })), true);
  assert.equal(userAway(() => ({ idleSec: RETRY_IDLE_SEC, locked: false })), true, 'helper missing: idle rule alone');
  assert.equal(userAway(() => ({ idleSec: RETRY_IDLE_SEC - 1, locked: false, fullscreen: false })), false);
});

test('start line: the presence reading once, or "presence unavailable" without the seam / with null / with a throw', async () => {
  const cases: Array<[presence: (() => Presence | null) | undefined, line: unknown[]]> = [
    [() => ({ idleSec: 900, locked: false, fullscreen: false }), ['presence', { idleSec: 900, locked: false, fullscreen: false }]],
    [undefined, ['presence unavailable', undefined]],
    [() => null, ['presence unavailable', undefined]],
    [() => { throw new Error('x'); }, ['presence unavailable', undefined]],
  ];
  for (const [presence, line] of cases) {
    const lines: unknown[][] = [];
    const engine = createEngine({ dataDir: tempDir('shift-r10-'), env: {}, log: (_l, m, d) => { if (m.startsWith('presence')) lines.push([m, d]); }, launcher: createRecordingLauncher(), providers: [{ id: 'claude', create: () => fakeClaude([]) }], tickMs: 10, presence });
    await engine.start();
    await engine.stop();
    assert.deepEqual(lines, [line]);
  }
});
