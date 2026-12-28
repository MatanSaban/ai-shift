// After a desktop hand-over the same conversation id is listed under two
// accounts (the original record in the source profile, `local_<cliSessionId>.json` in the target)
// with ONE shared transcript. Transcript recency only counts for the live copy; task.open opens the
// copy of the account that was clicked. Temp dirs only, removed after.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createClaudeProvider } from '../../../src/engine/claude/index.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { buildClaudeFixture, encodeCwd, ACC_A, ORG_A, ACC_B, ORG_B } from './fixture.ts';
import { tempDir } from '../core/tmp.ts';

const NOW = Date.parse('2026-12-05T17:20:00Z');
const MIN = 60_000;
const SHARED = '77777777-cccc-4ccc-8ccc-000000000007';

function record(file: string, o: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ recordKind: 'ccd', isArchived: false, model: 'm', permissionMode: 'acceptEdits', title: 'Shared demo', ...o }));
}

/** A copy in account A (original, local_<other uuid>) and in account B (hand-over target, local_<cliSessionId>). */
function setup(a: Record<string, unknown>, b: Record<string, unknown>, transcriptAgoMs: number) {
  const root = tempDir('shift-r7c-');
  const fx = buildClaudeFixture(root, NOW);
  const fileA = path.join(fx.mainProfile, 'claude-code-sessions', ACC_A, ORG_A, 'local_aaaa0000-cccc-4ccc-8ccc-000000000001.json');
  const fileB = path.join(fx.secondProfile, 'claude-code-sessions', ACC_B, ORG_B, `local_${SHARED}.json`);
  record(fileA, { sessionId: 'local_aaaa0000-cccc-4ccc-8ccc-000000000001', cliSessionId: SHARED, cwd: fx.cwd, createdAt: NOW - 5 * 3600_000, ...a });
  record(fileB, { sessionId: `local_${SHARED}`, cliSessionId: SHARED, cwd: fx.cwd, createdAt: NOW - 15 * MIN, ...b });
  const tr = path.join(fx.homeClaudeDir, 'projects', encodeCwd(fx.cwd), `${SHARED}.jsonl`);
  fs.mkdirSync(path.dirname(tr), { recursive: true });
  fs.writeFileSync(tr, '{}\n');
  const t = new Date(NOW - transcriptAgoMs);
  fs.utimesSync(tr, t, t);
  const launcher = createRecordingLauncher();
  const p = createClaudeProvider(
    { dataDir: path.join(root, 'shift'), env: fx.env, now: () => NOW, log: () => {}, launcher, onChange: () => {} },
    { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false }, desktopExe: fx.desktopExe },
  );
  return { fx, p, launcher };
}

function copies(p: ReturnType<typeof createClaudeProvider>) {
  const out: Record<string, string> = {};
  for (const a of p.accounts()) for (const t of a.tasks) if (t.id === SHARED) out[a.id] = t.status;
  return out;
}

const idA = `claude:${ACC_A.slice(0, 8)}`;
const idB = `claude:${ACC_B.slice(0, 8)}`;

test('same id under two accounts: the fresh shared transcript makes only the live copy (newest lastActivityAt) running', async () => {
  // the conversation works in B now (B's record is newest); A's original stays idle
  const s = setup({ lastActivityAt: NOW - 20 * MIN, lastTurnEdgeAt: NOW - 20 * MIN }, { lastActivityAt: NOW - 2 * MIN, lastTurnEdgeAt: NOW - 2 * MIN }, 30_000);
  await s.p.start();
  await s.p.ready();
  assert.deepEqual(copies(s.p), { [idA]: 'idle', [idB]: 'running' });
  await s.p.stop();
});

test('same id: an open turn in A makes A the live copy; B keeps its record status although the transcript is fresh', async () => {
  const s = setup({ lastActivityAt: NOW - 20 * MIN, turnOpenAt: NOW - MIN }, { lastActivityAt: NOW - 2 * MIN }, 10_000);
  await s.p.start();
  await s.p.ready();
  assert.deepEqual(copies(s.p), { [idA]: 'running', [idB]: 'idle' });
  await s.p.stop();
});

test('same id: the stale original keeps limit_stopped; a limit copy is not turned into running by the other copy', async () => {
  const stopAt = NOW - 3 * MIN;
  const s = setup(
    { lastActivityAt: stopAt, lastTurnEdgeAt: stopAt, error: "You've hit your weekly limit · resets Dec 9, 8am (Asia/Jerusalem)", errorAt: stopAt },
    { lastActivityAt: NOW - MIN, lastTurnEdgeAt: NOW - MIN },
    5_000,
  );
  await s.p.start();
  await s.p.ready();
  assert.deepEqual(copies(s.p), { [idA]: 'limit_stopped', [idB]: 'running' });
  await s.p.stop();
});

test('openTaskOf opens the copy of the given account (its profile and its own local_ session id)', async () => {
  const s = setup({ lastActivityAt: NOW - 20 * MIN }, { lastActivityAt: NOW - 2 * MIN }, 600_000);
  await s.p.start();
  await s.p.ready();
  await s.p.openTaskOf(idA, SHARED);
  await s.p.openTaskOf(idB, SHARED);
  const [ca, cb] = s.launcher.calls.map((c) => c.spec!.args.join(' '));
  assert.ok(ca.includes('local_aaaa0000-cccc-4ccc-8ccc-000000000001') && !ca.includes('--user-data-dir'), ca);
  assert.ok(cb.includes(`local_${SHARED}`) && cb.includes('ClaudeProfile-Second'), cb);
  await s.p.stop();
});
