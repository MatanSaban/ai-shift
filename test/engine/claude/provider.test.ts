import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HandoffRequest, Launcher, ProviderContext, TaskState } from '../../../src/shared/contract.ts';
import { createClaudeProvider } from '../../../src/engine/claude/index.ts';
import { discoverProfiles } from '../../../src/engine/claude/paths.ts';
import { KEEP_CONVERSATIONS } from '../../../src/engine/claude/probe.ts';
import { seatDirFor } from '../../../src/engine/claude/seats.ts';
import { desktopLinkAction, desktopOpenAction, cliResumeSpec, seatLoginSpec, resumeUrl, packageFamilyFromExe } from '../../../src/engine/claude/launch.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { checkedLauncher, familyOf } from '../../../src/engine/trust.ts';
import { buildClaudeFixture, isReg, signInSeat, ACC_A, ACC_B, ORG_A, ORG_B, TASK_STOPPED, TASK_RUNNING, TASK_IDLE, TASK_B } from './fixture.ts';
import { tempDir } from '../core/tmp.ts';

const NOW = Date.parse('2026-12-05T12:00:00Z');

function setup(opts: { cliUsage?: boolean; signIn?: boolean; signInA?: boolean; stoppedAgoMs?: number; checked?: (l: Launcher) => Launcher } = {}) {
  const root = tempDir('shift-claude-');
  const fx = buildClaudeFixture(root, NOW, opts.stoppedAgoMs);
  const dataDir = path.join(root, 'shift');
  if (opts.signIn) signInSeat(seatDirFor(dataDir, ACC_B), ORG_B);
  if (opts.signInA) signInSeat(seatDirFor(dataDir, ACC_A), ORG_A);
  const launcher = createRecordingLauncher();
  let changes = 0;
  const logs: string[] = [];
  const updates: Array<{ id: string; state: string; detail: string | null }> = [];
  const ctx: ProviderContext = { dataDir, env: fx.env, now: () => NOW, log: (level, msg) => { logs.push(`${level} ${msg}`); }, launcher: opts.checked?.(launcher) ?? launcher, onChange: () => { changes++; }, onHandoffUpdate: (id, state, detail) => { updates.push({ id, state, detail }); } };
  const p = createClaudeProvider(ctx, { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: !!opts.cliUsage } });
  return { fx, dataDir, launcher, p, changes: () => changes, updates, logs };
}

function req(task: TaskState, method: 'claude_desktop' | 'claude_cli', permissionMode: HandoffRequest['permissionMode'] = 'inherit'): HandoffRequest {
  return { transferId: 'tr_1', task, transcriptPath: null, briefPath: null, continuePrompt: 'continue please', method, permissionMode };
}

test('Codex handoff opens a new Claude draft or CLI session, never resumes the foreign id', async (t) => {
  const { p, launcher, dataDir } = setup({ signInA: true });
  t.after(() => p.stop()); await p.start(); await p.ready();
  const A = p.accounts()[0];
  const foreign = { ...A.tasks[0], accountId: 'codex:main' };
  const desktop = { ...req(foreign, 'claude_desktop'), briefPath: path.join(dataDir, 'brief.md') };
  const result = await p.receiveHandoff(A.id, desktop);
  assert.equal(result.detail, 'handoff.claude_prefilled');
  const url = launcher.calls[0].spec!.args!.find(a => a.startsWith('claude://'))!;
  assert.equal(new URL(url).pathname, '/new');
  assert.equal(new URL(url).searchParams.get('q'), desktop.continuePrompt);
  assert.doesNotMatch(url, /resume/);
  assert.deepEqual(await p.receiveHandoff(A.id, { ...desktop, continuePrompt: 'x'.repeat(6001) }), { state: 'failed', detail: 'continue.prompt_too_long' });
  assert.equal(launcher.calls.length, 1, 'nothing was opened');
  const cli = { ...req(foreign, 'claude_cli'), briefPath: desktop.briefPath };
  assert.equal((await p.receiveHandoff(A.id, cli)).state, 'running');
  assert.deepEqual(launcher.calls[1].spec!.args, ['continue please']);
  assert.equal(launcher.calls[1].spec!.cwd, foreign.cwd);
});

test('a move that is not wanted any more: called off during the waits, or while the program is checked, it opens nothing', async (t) => {
  let wanted = true;
  const check = Object.assign(async () => true, { hold: async (file: string) => { wanted = false; return { file, release() {} }; } });
  const { p, launcher, dataDir, logs } = setup({ signInA: true, checked: (l) => checkedLauncher(l, check, 'claude', {}) });
  t.after(() => p.stop());
  await p.start();
  await p.ready();
  const A = p.accounts()[0];
  const own = A.tasks.find((x) => x.id === TASK_STOPPED)!;
  for (const task of [own, { ...own, accountId: 'codex:main' }]) for (const method of ['claude_cli', 'claude_desktop'] as const) {
    const r = { ...req(task, method), briefPath: path.join(dataDir, 'brief.md') };
    const what = `${method} for a conversation of ${task.accountId}`;
    let checked = false;
    wanted = true;
    assert.deepEqual(await p.receiveHandoff(A.id, { ...r, stillOk: () => { checked = !wanted; return false; } }), { state: 'failed', detail: null }, what);
    assert.equal(checked, false, `${what}: a program is not checked for nothing`);
    wanted = true;
    assert.deepEqual(await p.receiveHandoff(A.id, { ...r, stillOk: () => wanted }), { state: 'failed', detail: null }, what);
    assert.equal(wanted, false, `${what}: the program was checked`);
    assert.deepEqual([launcher.calls, logs.filter((l) => l.startsWith('warn'))], [[], []], what);
  }
});

test('profile discovery: main profile + the second one at its REAL (redirected) path, launched with the plain path', () => {
  const root = tempDir('shift-prof-');
  const fx = buildClaudeFixture(root, NOW);
  const profiles = discoverProfiles(fx.env);
  assert.deepEqual(profiles.map((p) => [p.id, p.original]), [['main', true], ['Second', false]]);
  assert.equal(profiles[0].dataDir, fx.mainProfile);
  assert.equal(profiles[0].launchUserDataDir, null);
  assert.equal(profiles[1].dataDir, fx.secondProfile, 'reads the Packages\\...\\LocalCache path, not the empty plain folder');
  assert.equal(profiles[1].launchUserDataDir, path.join(fx.localAppData, 'ClaudeProfile-Second'));
});

test('accounts, tasks and statuses from the session records', async () => {
  const { p, fx } = setup();
  await p.start();
  await p.ready();
  const accs = p.accounts();
  assert.deepEqual(accs.map((a) => a.id), [`claude:${ACC_A.slice(0, 8)}`, `claude:${ACC_B.slice(0, 8)}`]);
  const A = accs[0];
  const byId = new Map(A.tasks.map((t) => [t.id, t]));
  assert.equal(A.tasks.length, 3, 'archived and old records are left out');
  assert.equal(byId.get(TASK_STOPPED)!.status, 'limit_stopped');
  assert.equal(byId.get(TASK_RUNNING)!.status, 'running');
  assert.equal(byId.get(TASK_IDLE)!.status, 'idle');
  assert.equal(A.tasks[0].id, TASK_RUNNING, 'newest activity first');
  const lim = byId.get(TASK_STOPPED)!.limit!;
  assert.equal(lim.kind, 'weekly');
  assert.equal(lim.resetsAt, Math.floor((NOW + 2 * 24 * 3600_000) / 1000) * 1000, 'reset from quotaLimits in the transcript tail wins over the text');
  assert.equal(accs[1].tasks.map((t) => t.id).join(), TASK_B);
  assert.equal(accs[1].tasks[0].accountId, accs[1].id);
  assert.equal(p.transcriptPath(TASK_STOPPED), fx.transcript);
  await p.stop();
});

test('no seat: desktop_history is the source, limit_event still overrides, nothing runs against ~/.claude', async () => {
  const { p, fx } = setup();
  await p.start();
  await p.ready();
  const [A, B] = p.accounts();
  // A: app history 72 % (fresh), but a fresh weekly limit stop -> that window is exhausted until the quotaLimits reset
  assert.equal(A.usage.source, 'desktop_history');
  assert.equal(A.usage.note, 'usage.from_app');
  assert.equal(A.usage.windows.length, 1);
  const wk = A.usage.windows.find((w) => w.id === 'seven_day')!;
  assert.equal(wk.exhausted, true);
  assert.equal(wk.usedPercent, 100);
  assert.equal(wk.resetsAt, Math.floor((NOW + 2 * 24 * 3600_000) / 1000) * 1000);
  assert.equal(A.health, 'exhausted');
  assert.deepEqual(A.seat, { connected: false, detail: null }, 'the default login is not a seat');
  assert.equal(A.plan, null);
  assert.deepEqual(A.surfaces.map((s) => [s.kind, s.ready, s.detail]), [['claude_desktop', true, 'main'], ['claude_cli', false, 'surface.no_seat']]);
  // B: app history 25 %, 5 min old -> fresh percent, seat still not connected (the UI offers the connect action)
  assert.deepEqual(B.usage, { windows: [{ id: 'seven_day', kind: 'weekly', model: null, windowMinutes: 10080, usedPercent: 25, resetsAt: null, exhausted: false }], source: 'desktop_history', dataAt: NOW - 5 * 60_000, stale: false, note: 'usage.from_app' });
  assert.deepEqual(B.seat, { connected: false, detail: null });
  // no seat dir anywhere: not a single CLI process (no auth status, no --version, no /usage)
  assert.deepEqual(fx.probeCalls.filter((c) => !isReg(c.file)), []);
  await p.stop();
});

test('cli_usage of a verified seat wins; each account polls its own seat dir', async () => {
  // the stop is 1 min before the reading (inside the supersede margin), so the reading cannot lift it
  // and the overlay applies over the 70 % of the seat (a reading 2 min or more after the stop would lift it:
  // test/engine/claude/round16.test.ts)
  const { p, fx, dataDir } = setup({ cliUsage: true, signIn: true, signInA: true, stoppedAgoMs: 60_000 });
  await p.start();
  await p.ready();
  for (let i = 0; i < 100; i++) {
    if (p.accounts().every((a) => a.usage.source === 'cli_usage')) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const [A, B] = p.accounts();
  assert.equal(B.usage.source, 'cli_usage');
  assert.deepEqual(B.usage.windows.map((w) => [w.id, w.usedPercent]), [['five_hour', 5], ['seven_day', 28], ['seven_day_fable', 30]]);
  assert.deepEqual(B.seat, { connected: true, detail: 'seat.connected' });
  assert.equal(B.plan, 'Max 5x');
  assert.equal(A.usage.source, 'cli_usage');
  assert.deepEqual(A.seat, { connected: true, detail: 'seat.connected' });
  assert.equal(A.usage.windows.find((w) => w.id === 'seven_day')!.exhausted, true, 'limit overlay still applies');
  const dirs = new Set(fx.probeCalls.filter((c) => !isReg(c.file) && c.args[0] !== '--version').map((c) => c.configDir));
  assert.deepEqual([...dirs].sort(), [seatDirFor(dataDir, ACC_A), seatDirFor(dataDir, ACC_B)].sort());
  assert.ok(!fx.probeCalls.some((c) => c.configDir === null && c.args[0] !== '--version' && !isReg(c.file)), 'nothing against the default config dir');
  await p.stop();
});

test('seat signed in to another account: wrong_account by org, and by the app-history guard', async () => {
  // seat of B signed in with org A
  const s1 = setup({ cliUsage: true });
  signInSeat(seatDirFor(s1.dataDir, ACC_B), ORG_A);
  await s1.p.start();
  await s1.p.ready();
  await new Promise((r) => setTimeout(r, 50));
  const B1 = s1.p.accounts()[1];
  assert.deepEqual(B1.seat, { connected: false, detail: 'seat.wrong_account' });
  assert.equal(B1.usage.source, 'desktop_history', 'its numbers are never shown');
  assert.ok(!s1.fx.probeCalls.some((c) => c.args[1] === '/usage' && c.configDir === seatDirFor(s1.dataDir, ACC_B)), 'never polled');
  await s1.p.stop();

  // seat of B with the right org, but /usage says 80 % while the app said 25 % five minutes ago
  const s2 = setup({ cliUsage: true, signIn: true });
  s2.fx.usageOverride.week = 80;
  await s2.p.start();
  await s2.p.ready();
  for (let i = 0; i < 100 && !s2.fx.probeCalls.some((c) => c.args[1] === '/usage'); i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 50));
  const B2 = s2.p.accounts()[1];
  assert.deepEqual(B2.seat, { connected: false, detail: 'seat.wrong_account' });
  assert.equal(B2.usage.source, 'desktop_history');
  const persisted = JSON.parse(fs.readFileSync(path.join(s2.dataDir, 'claude-cli-usage-state.json'), 'utf8'));
  assert.deepEqual(persisted.seats, {}, 'discarded numbers are not persisted');
  await s2.p.stop();
});

test('receiveHandoff claude_desktop: second profile gets exe + --user-data-dir + resume link; awaiting_user', async () => {
  const { p, launcher, fx } = setup();
  await p.start();
  await p.ready();
  const [A, B] = p.accounts();
  const task = A.tasks.find((t) => t.id === TASK_STOPPED)!;
  const r = await p.receiveHandoff(B.id, req(task, 'claude_desktop'));
  assert.deepEqual(r, { state: 'awaiting_user', detail: 'transfer.awaiting_takeover', prompt: 'continue please' });
  assert.equal(launcher.calls.length, 1);
  const spec = launcher.calls[0].spec!;
  assert.equal(spec.kind, 'detached');
  assert.equal(spec.file, fx.desktopExe);
  assert.deepEqual(spec.args, [`--user-data-dir=${path.join(fx.localAppData, 'ClaudeProfile-Second')}`, `claude://resume?session=${TASK_STOPPED}`]);
  // to the main profile: no --user-data-dir
  const r2 = await p.receiveHandoff(A.id, req(B.tasks[0], 'claude_desktop'));
  assert.equal(r2.state, 'awaiting_user');
  assert.equal(r2.prompt, 'continue please', 'the continue prompt goes to the copy button');
  assert.deepEqual(launcher.calls[1].spec!.args, [`claude://resume?session=${TASK_B}`]);
  await p.stop();
});

test('receiveHandoff claude_cli: seat dir with the shared settings for every account, visible terminal, fork, permission flag, exit codes', async () => {
  const { p, launcher, fx, dataDir, updates } = setup({ signIn: true, signInA: true });
  await p.start();
  await p.ready();
  const [A, B] = p.accounts();
  const task = A.tasks.find((t) => t.id === TASK_STOPPED)!;
  const r = await p.receiveHandoff(B.id, req(task, 'claude_cli', 'acceptEdits'));
  assert.deepEqual(r, { state: 'running', detail: null });
  const spec = launcher.calls[0].spec!;
  assert.equal(spec.kind, 'terminal');
  assert.equal(spec.file, path.join(fx.mainProfile, 'claude-code', '2.1.400', 'aaaa1111', 'claude.exe'), 'newest CLI (bundled 2.1.400)');
  assert.deepEqual(spec.args, ['--resume', TASK_STOPPED, '--fork-session', '--permission-mode', 'acceptEdits', 'continue please']);
  assert.equal(spec.cwd, fx.cwd);
  const seat = seatDirFor(dataDir, ACC_B);
  assert.equal(spec.env!.CLAUDE_CONFIG_DIR, seat);
  assert.ok(!spec.args.some((a) => /dangerously|bypass/i.test(a)));
  assert.ok(fs.lstatSync(path.join(seat, 'projects')).isSymbolicLink(), 'shared settings linked before the launch');
  assert.equal(fs.existsSync(path.join(seat, '.credentials.json')), false);
  // running until the process exits, then done (code 0)
  assert.deepEqual(updates, []);
  launcher.exit(0);
  assert.deepEqual(updates, [{ id: 'tr_1', state: 'done', detail: null }]);
  assert.equal(p.handoffExitCode('tr_1'), 0);

  // account A also goes through its own seat dir (there is no default login); inherit = no permission flag
  const r2 = await p.receiveHandoff(A.id, { ...req(B.tasks[0], 'claude_cli'), transferId: 'tr_2' });
  assert.equal(r2.state, 'running');
  const s2 = launcher.calls[1].spec!;
  assert.deepEqual(s2.args, ['--resume', TASK_B, '--fork-session', 'continue please']);
  assert.equal(s2.env!.CLAUDE_CONFIG_DIR, seatDirFor(dataDir, ACC_A));
  assert.ok(fs.lstatSync(path.join(seatDirFor(dataDir, ACC_A), 'projects')).isSymbolicLink());
  // a non-zero exit = failed with the code
  launcher.exit(3, 1);
  assert.deepEqual(updates[1], { id: 'tr_2', state: 'failed', detail: 'transfer.exit_failed' });
  assert.equal(p.handoffExitCode('tr_2'), 3);
  await p.stop();
});

test('receiveHandoff claude_cli fails cleanly without a seat or without the cwd', async () => {
  const { p, launcher } = setup({ signInA: true });
  await p.start();
  await p.ready();
  const [A, B] = p.accounts();
  const task = A.tasks.find((t) => t.id === TASK_STOPPED)!;
  assert.deepEqual(await p.receiveHandoff(B.id, req(task, 'claude_cli')), { state: 'failed', detail: 'surface.no_seat' });
  assert.deepEqual(await p.receiveHandoff(A.id, req({ ...B.tasks[0], cwd: 'Z:\\does\\not\\exist' }, 'claude_cli')), { state: 'failed', detail: 'transfer.no_cwd' });
  assert.deepEqual(await p.receiveHandoff('claude:nope', req(task, 'claude_cli')), { state: 'failed', detail: 'transfer.unknown_account' });
  assert.equal(launcher.calls.length, 0);
  await p.stop();
});

test('connectSeat opens the official login in a visible terminal with CLAUDE_CONFIG_DIR = seat dir', async () => {
  const { p, launcher, dataDir } = setup();
  await p.start();
  await p.ready();
  const [A, B] = p.accounts();
  await p.connectSeat(B.id);
  const spec = launcher.calls[0].spec!;
  assert.equal(spec.kind, 'terminal');
  assert.deepEqual(spec.args, [...KEEP_CONVERSATIONS, 'auth', 'login'], 'and it deletes no old conversations');
  assert.equal(spec.env!.CLAUDE_CONFIG_DIR, seatDirFor(dataDir, ACC_B));
  await p.connectSeat(A.id); // every account gets its own seat, the main one too
  assert.equal(launcher.calls.length, 2);
  assert.equal(launcher.calls[1].spec!.env!.CLAUDE_CONFIG_DIR, seatDirFor(dataDir, ACC_A));
  await p.stop();
});

test('openAccount / openTask go through the launcher only', async () => {
  const { p, launcher, fx } = setup();
  await p.start();
  await p.ready();
  const [A, B] = p.accounts();
  await p.openAccount(A.id);
  assert.deepEqual([launcher.calls[0].spec!.file, launcher.calls[0].spec!.args], ['C:\\Windows\\explorer.exe', [`shell:AppsFolder\\${familyOf('claude')}!Claude`]]);
  await p.openAccount(B.id);
  assert.deepEqual(launcher.calls[1].spec!.args, [`--user-data-dir=${path.join(fx.localAppData, 'ClaudeProfile-Second')}`]);
  await p.openTask(TASK_B);
  assert.deepEqual(launcher.calls[2].spec!.args, [`--user-data-dir=${path.join(fx.localAppData, 'ClaudeProfile-Second')}`, `claude://code/local_${TASK_B}`]);
  await p.stop();
});

test('a terminal session asks before it acts, also one that starts from a summary; only "like my Claude settings" sends no mode', async (t) => {
  const { p, launcher, dataDir } = setup({ signIn: true });
  t.after(() => p.stop());
  await p.start();
  await p.ready();
  const [A, B] = p.accounts();
  const own = A.tasks.find((x) => x.id === TASK_STOPPED)!;
  for (const [task, start] of [[own, ['--resume', TASK_STOPPED, '--fork-session']], [{ ...own, accountId: 'codex:main' }, []]] as const) {
    for (const mode of ['default', 'inherit', 'acceptEdits', 'auto', 'plan'] as const) {
      const r = await p.receiveHandoff(B.id, { ...req(task, 'claude_cli', mode), briefPath: path.join(dataDir, 'brief.md') });
      assert.equal(r.state, 'running');
      assert.deepEqual(launcher.calls.at(-1)!.spec!.args, [...start, ...(mode === 'inherit' ? [] : ['--permission-mode', mode]), 'continue please']);
    }
  }
});

test('LaunchSpec builders: validation and fallbacks', () => {
  const main = { id: 'main', original: true, dataDir: 'x', launchUserDataDir: null };
  const second = { id: 'Second', original: false, dataDir: 'y', launchUserDataDir: 'C:\\L\\ClaudeProfile-Second' };
  assert.throws(() => resumeUrl('bad id; calc.exe'));
  for (const p of [main, second]) assert.equal(desktopLinkAction(p, null, resumeUrl(TASK_B)), null, 'no verified exe: the link goes nowhere, never to the registered handler');
  assert.throws(() => desktopLinkAction(main, 'C:\\a.exe', 'claude://x" --evil'));
  assert.equal(desktopOpenAction(second, null, null, {}), null);
  assert.equal(packageFamilyFromExe('C:\\Program Files\\WindowsApps\\Claude_18.35363.2.0_x64__0123456789abc\\app\\Claude.exe'), null, 'another publisher');
  assert.equal(packageFamilyFromExe('C:\\Program Files\\WindowsApps\\Claude_18.35363.2.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe'), 'Claude_pzs8sxrjxfjjc');
  const s = cliResumeSpec({ cliPath: 'c.exe', cliSessionId: TASK_B, cwd: 'C:\\w', seatConfigDir: null, permissionMode: 'plan', prompt: 'go', env: { CLAUDE_CODE_OAUTH_TOKEN: 't', PATH: 'p' }, title: 'x' });
  assert.deepEqual(s.args, ['--resume', TASK_B, '--fork-session', '--permission-mode', 'plan', ' go'], 'a single word is not a command of the CLI');
  assert.deepEqual(s.env, { PATH: 'p' });
  const l = seatLoginSpec('c.exe', 'C:\\seat', { PATH: 'p', CLAUDE_CONFIG_DIR: 'C:\\other' }, 't');
  assert.equal(l.env!.CLAUDE_CONFIG_DIR, 'C:\\seat');
  assert.equal(l.cwd, 'C:\\seat');
});

test('a fresh limit stop produces a provider change', async () => {
  const { p, changes } = setup();
  await p.start();
  assert.ok(changes() >= 1);
  assert.equal(ORG_A.length, 36);
  await p.stop();
});
