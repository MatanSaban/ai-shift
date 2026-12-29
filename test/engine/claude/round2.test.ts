// Persisted cli_usage snapshot, no overlapping runs, cli_usage on by default, shared child env.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProviderContext } from '../../../src/shared/contract.ts';
import { CliUsagePoller } from '../../../src/engine/claude/cliUsage.ts';
import type { ProbeRunner } from '../../../src/engine/claude/probe.ts';
import { createClaudeProvider } from '../../../src/engine/claude/index.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { cleanChildEnv } from '../../../src/engine/childEnv.ts';
import { seatDirFor } from '../../../src/engine/claude/seats.ts';
import { buildClaudeFixture, isPlanRequest, OLD_CLI, signInSeat, encodeCwd, ACC_B, TASK_IDLE } from './fixture.ts';
import { tempDir } from '../core/tmp.ts';

const OK = JSON.stringify({ num_turns: 0, total_cost_usd: 0, local_command: 'usage', result: 'Current week (all models): 33% used · resets Dec 9, 8am (Asia/Jerusalem)' });

test('persisted snapshot: restored as stale at start, replaced by the live run, survives a restart', async () => {
  const dataDir = tempDir('shift-r2-');
  let now = Date.parse('2026-12-05T10:00:00Z');
  let release: () => void = () => {};
  let calls = 0;
  const probe: ProbeRunner = async (_f, args) => {
    if (isPlanRequest(args)) return OLD_CLI;
    calls++;
    await new Promise<void>((r) => { release = r; });
    return { code: 0, stdout: OK, stderr: '', timedOut: false };
  };
  const mk = (live = true) => new CliUsagePoller({ enabled: true, live, dataDir, env: {}, probe, now: () => now, log: () => {}, resolveCli: () => ({ path: 'c.exe', version: '1' }), onUpdate: () => {} });
  const p = mk();
  p.setSeats([{ key: 'claude:a', configDir: null }]);
  p.tick();
  // a second request for the same seat while its run is in flight does not start another one
  p.request('claude:a');
  p.enqueue('claude:a');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls, 1);
  assert.equal(p.current, 'claude:a');
  assert.deepEqual(p.queue, []);
  release();
  while (p.running) await new Promise((r) => setTimeout(r, 5));
  assert.equal(p.get('claude:a')!.windows[0].usedPercent, 33);
  assert.equal(p.get('claude:a')!.dataAt, now);
  assert.equal(p.get('claude:a')!.restored, false);

  now += 3600_000;
  const p2 = mk(false); // restart; --no-live
  const st = p2.get('claude:a')!;
  assert.equal(st.restored, true);
  assert.equal(st.dataAt, now - 3600_000, 'dataAt is when the numbers were read');
  assert.equal(st.windows[0].usedPercent, 33);
  p2.setSeats([{ key: 'claude:a', configDir: null }]);
  p2.tick();
  await p2.drain();
  assert.equal(calls, 1, 'live:false never runs /usage');
});

test('provider shows the restored snapshot as stale cli_usage; cli_usage is on by default', async () => {
  const root = tempDir('shift-r2p-');
  const now = Date.parse('2026-12-05T12:00:00Z');
  const fx = buildClaudeFixture(root, now);
  const dataDir = path.join(root, 'shift');
  signInSeat(seatDirFor(dataDir, ACC_B));
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'claude-cli-usage-state.json'), JSON.stringify({ version: 1, seats: { 'claude:aaaaaaaa': { dataAt: now - 60_000, windows: [{ id: 'seven_day', kind: 'weekly', model: null, windowMinutes: 10080, usedPercent: 55, resetsAt: now + 86400_000, exhausted: false }] }, 'claude:bbbbbbbb': { fromSeat: true, dataAt: now - 20 * 60_000, windows: [{ id: 'seven_day', kind: 'weekly', model: null, windowMinutes: 10080, usedPercent: 40, resetsAt: now + 86400_000, exhausted: false }, { id: 'five_hour', kind: 'session', model: null, windowMinutes: 300, usedPercent: 90, resetsAt: now - 1, exhausted: false }] } } }));
  const ctx: ProviderContext = { dataDir, env: fx.env, now: () => now, log: () => {}, launcher: createRecordingLauncher(), onChange: () => {} };
  // no cliUsage option at all = the real default, but with live off so nothing runs here
  const p = createClaudeProvider(ctx, { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: true, live: false } });
  await p.start();
  await p.ready();
  const B = p.accounts()[1];
  assert.equal(B.usage.source, 'cli_usage');
  assert.equal(B.usage.stale, true);
  assert.equal(B.usage.note, 'usage.last_known');
  assert.equal(B.usage.dataAt, now - 20 * 60_000);
  assert.deepEqual(B.usage.windows.map((w) => w.id), ['seven_day'], 'a window whose reset has passed is dropped');
  // migration: the entry without fromSeat came from the default ~/.claude login and is dropped (also on disk)
  assert.notEqual(p.accounts()[0].usage.source, 'cli_usage');
  const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'claude-cli-usage-state.json'), 'utf8'));
  assert.deepEqual(Object.keys(onDisk.seats), ['claude:bbbbbbbb']);
  await p.stop();

  const p2 = createClaudeProvider({ ...ctx, dataDir: path.join(root, 'shift2') }, { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false });
  await p2.start();
  await p2.ready();
  assert.equal((p2.debugInfo().cliUsage as { disabled: string | null }).disabled, null, 'enabled by default');
  await p2.stop();
});

test('cleanChildEnv: complete env minus Claude / Anthropic / MSYS / inherited CODEX_HOME, plus extras', () => {
  assert.deepEqual(
    cleanChildEnv({ PATH: 'p', SystemRoot: 'C:\\Windows', CLAUDE_CODE_SESSION_ID: 'x', ANTHROPIC_API_KEY: 'k', MSYSTEM: 'M', CODEX_HOME: 'D:\\Home\\demo\\.codex', X: undefined }, { CODEX_HOME: 'C:\\seat' }),
    { PATH: 'p', SystemRoot: 'C:\\Windows', CODEX_HOME: 'C:\\seat' },
  );
});

test("cleanChildEnv: no database folder and no identity of Codex from outside the account's folder; a company's certificate stays", () => {
  assert.deepEqual(
    cleanChildEnv({ PATH: 'p', CODEX_SQLITE_HOME: 'D:\\databases', Codex_Sqlite_Home: 'D:\\databases', CODEX_ACCESS_TOKEN: 'must-not-pass', CODEX_CA_CERTIFICATE: 'D:\\company.pem' }, { CODEX_HOME: 'C:\\seat' }),
    { PATH: 'p', CODEX_CA_CERTIFICATE: 'D:\\company.pem', CODEX_HOME: 'C:\\seat' },
  );
});

test('a transcript written in the last 90 s means running even without turnOpenAt', async () => {
  const root = tempDir('shift-r3run-');
  const now = Date.parse('2026-12-05T12:00:00Z');
  const fx = buildClaudeFixture(root, now);
  const tp = path.join(fx.homeClaudeDir, 'projects', encodeCwd(fx.cwd), `${TASK_IDLE}.jsonl`);
  fs.writeFileSync(tp, '{}\n');
  const t = new Date(now - 30_000);
  fs.utimesSync(tp, t, t);
  const ctx: ProviderContext = { dataDir: path.join(root, 'shift'), env: fx.env, now: () => now, log: () => {}, launcher: createRecordingLauncher(), onChange: () => {} };
  const p = createClaudeProvider(ctx, { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false } });
  await p.start();
  assert.equal(p.accounts()[0].tasks.find((x) => x.id === TASK_IDLE)!.status, 'running');
  await p.stop();
  const old = new Date(now - 5 * 60_000);
  fs.utimesSync(tp, old, old);
  const p2 = createClaudeProvider(ctx, { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false } });
  await p2.start();
  assert.equal(p2.accounts()[0].tasks.find((x) => x.id === TASK_IDLE)!.status, 'idle');
  await p2.stop();
});
