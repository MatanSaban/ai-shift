// Turn activity over all copies. Temp dirs only, removed after. Nothing is ever launched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createClaudeProvider } from '../../../src/engine/claude/index.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { buildClaudeFixture, ACC_B, ORG_B, TASK_STOPPED } from './fixture.ts';
import { tempDir } from '../core/tmp.ts';

const NOW = Date.parse('2026-12-06T02:00:00Z');

test('provider turnActivity: over every copy; a limit-stopped original does not count as a continue; turnOpenAt = open', async () => {
  const root = tempDir('shift-r10c-');
  const fx = buildClaudeFixture(root, NOW);
  // TASK_STOPPED also imported into the second profile (target copy): no turn stamps yet
  const fileB = path.join(fx.secondProfile, 'claude-code-sessions', ACC_B, ORG_B, `local_${TASK_STOPPED}.json`);
  fs.writeFileSync(fileB, JSON.stringify({ sessionId: `local_${TASK_STOPPED}`, cliSessionId: TASK_STOPPED, cwd: fx.cwd, createdAt: NOW - 60_000, lastActivityAt: NOW - 30_000 }));
  const p = createClaudeProvider({ dataDir: path.join(root, 'shift'), env: fx.env, now: () => NOW, log: () => {}, launcher: createRecordingLauncher(), onChange: () => {} }, { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false }, desktopExe: fx.desktopExe });
  await p.start();
  assert.deepEqual(p.turnActivity(TASK_STOPPED), { open: false, lastTurnAt: null }, 'viewing / importing writes no turn stamp; the limit-stopped original is ignored');
  await p.stop();
  fs.writeFileSync(fileB, JSON.stringify({ sessionId: `local_${TASK_STOPPED}`, cliSessionId: TASK_STOPPED, cwd: fx.cwd, createdAt: NOW - 60_000, lastActivityAt: NOW, turnOpenAt: NOW - 5000, lastTurnEdgeAt: NOW - 5000 }));
  const t = new Date(NOW + 1000); fs.utimesSync(fileB, t, t);
  const p2 = createClaudeProvider({ dataDir: path.join(root, 'shift'), env: fx.env, now: () => NOW, log: () => {}, launcher: createRecordingLauncher(), onChange: () => {} }, { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false }, desktopExe: fx.desktopExe });
  await p2.start();
  assert.deepEqual(p2.turnActivity(TASK_STOPPED), { open: true, lastTurnAt: NOW - 5000 });
  await p2.stop();
});
