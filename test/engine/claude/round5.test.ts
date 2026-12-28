// Background agents keep a task running, no prompt for non-limit moves,
// desktop exe resolution that works outside the Claude container. Temp dirs only, removed after.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { HandoffRequest, ProviderContext, TaskState } from '../../../src/shared/contract.ts';
import { createClaudeProvider } from '../../../src/engine/claude/index.ts';
import { resolveDesktopExe, parseAppxProbe, DESKTOP_CACHE } from '../../../src/engine/claude/desktop.ts';
import { newestAgentWrite } from '../../../src/engine/claude/transcript.ts';
import { cliResumeSpec } from '../../../src/engine/claude/launch.ts';
import { seatDirFor } from '../../../src/engine/claude/seats.ts';
import type { ProbeRunner } from '../../../src/engine/claude/probe.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { familyOf, VENDORS } from '../../../src/engine/trust.ts';
import { buildClaudeFixture, encodeCwd, isReg, signInSeat, ACC_A, ACC_B, ORG_B, TASK_B, TASK_STOPPED } from './fixture.ts';
import { tempDir } from '../core/tmp.ts';

const NOW = Date.parse('2026-12-05T14:00:00Z');

function setTime(file: string, ms: number): void {
  const d = new Date(ms);
  fs.utimesSync(file, d, d);
}

function write(file: string, text = '{}\n', mtime?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  if (mtime !== undefined) setTime(file, mtime);
}

function setup(o: { signIn?: boolean; probe?: ProbeRunner; desktopExe?: string | null } = {}) {
  const root = tempDir('shift-r5c-');
  const fx = buildClaudeFixture(root, NOW);
  const dataDir = path.join(root, 'shift');
  if (o.signIn) signInSeat(seatDirFor(dataDir, ACC_B), ORG_B);
  const launcher = createRecordingLauncher();
  const logs: Array<{ msg: string; data: unknown }> = [];
  const ctx: ProviderContext = { dataDir, env: fx.env, now: () => NOW, log: (_l, msg, data) => logs.push({ msg, data }), launcher, onChange: () => {} };
  const opts = { probe: o.probe ?? fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false } } as Parameters<typeof createClaudeProvider>[1] & object;
  if (o.desktopExe !== undefined) opts.desktopExe = o.desktopExe;
  const p = createClaudeProvider(ctx, opts);
  // TASK_B (idle, 30 min ago) gets a quiet main transcript
  const tB = path.join(fx.homeClaudeDir, 'projects', encodeCwd(fx.cwd), `${TASK_B}.jsonl`);
  write(tB, '{}\n', NOW - 20 * 60_000);
  return { root, fx, dataDir, launcher, logs, p, tB };
}

const statusOf = (p: ReturnType<typeof createClaudeProvider>, id: string) => p.accounts().flatMap((a) => a.tasks).find((t) => t.id === id)?.status;

test('a background agent of the session keeps the task running (subagents and workflow agents, 180 s)', async () => {
  const s = setup();
  const sub = s.tB.replace(/\.jsonl$/, '');
  await s.p.start();
  await s.p.ready();
  assert.equal(statusOf(s.p, TASK_B), 'idle', 'quiet main transcript, no agents');
  await s.p.stop();

  const a1 = path.join(sub, 'subagents', 'agent-a1.jsonl');
  write(a1, '{}\n', NOW - 60_000);
  const s1 = createClaudeProvider({ dataDir: s.dataDir, env: s.fx.env, now: () => NOW, log: () => {}, launcher: s.launcher, onChange: () => {} }, { probe: s.fx.probe, trust: s.fx.trust, homeClaudeDir: s.fx.homeClaudeDir, watch: false, cliUsage: { enabled: false } });
  await s1.start();
  await s1.ready();
  assert.equal(statusOf(s1, TASK_B), 'running', 'agent wrote 60 s ago');
  await s1.stop();

  setTime(a1, NOW - 200_000);
  assert.equal(newestAgentWrite(s.tB), NOW - 200_000);
  const wf = path.join(sub, 'subagents', 'workflows', 'wf_123', 'agent-w1.jsonl');
  write(wf, '{}\n', NOW - 170_000);
  write(path.join(sub, 'subagents', 'notes.txt'), 'x', NOW); // not an agent transcript
  assert.equal(newestAgentWrite(s.tB), NOW - 170_000);
  const s2 = createClaudeProvider({ dataDir: s.dataDir, env: s.fx.env, now: () => NOW, log: () => {}, launcher: s.launcher, onChange: () => {} }, { probe: s.fx.probe, trust: s.fx.trust, homeClaudeDir: s.fx.homeClaudeDir, watch: false, cliUsage: { enabled: false } });
  await s2.start();
  await s2.ready();
  assert.equal(statusOf(s2, TASK_B), 'running', 'workflow agent 170 s ago');
  await s2.stop();

  setTime(wf, NOW - 181_000);
  const s3 = createClaudeProvider({ dataDir: s.dataDir, env: s.fx.env, now: () => NOW, log: () => {}, launcher: s.launcher, onChange: () => {} }, { probe: s.fx.probe, trust: s.fx.trust, homeClaudeDir: s.fx.homeClaudeDir, watch: false, cliUsage: { enabled: false } });
  await s3.start();
  await s3.ready();
  assert.equal(statusOf(s3, TASK_B), 'idle', 'every agent older than 180 s');
  await s3.stop();
  assert.equal(newestAgentWrite(path.join(s.root, 'nothing.jsonl')), 0);
});

function req(task: TaskState, method: 'claude_desktop' | 'claude_cli', prompt: string): HandoffRequest {
  return { transferId: 'tr_5', task, transcriptPath: null, briefPath: null, continuePrompt: prompt, method, permissionMode: 'inherit' };
}

test('a move without a limit stop: desktop prompt null, terminal opens the session with no prompt argument', async () => {
  const s = setup({ signIn: true });
  await s.p.start();
  await s.p.ready();
  const [A, B] = s.p.accounts();
  const tk = A.tasks.find((t) => t.id === TASK_STOPPED)!;
  assert.deepEqual(await s.p.receiveHandoff(B.id, req(tk, 'claude_desktop', '')), { state: 'awaiting_user', detail: 'transfer.awaiting_takeover', prompt: null });
  const r = await s.p.receiveHandoff(B.id, req(tk, 'claude_cli', ''));
  assert.equal(r.state, 'running');
  const spec = s.launcher.calls.at(-1)!.spec!;
  assert.deepEqual(spec.args, ['--resume', TASK_STOPPED, '--fork-session']);
  assert.deepEqual(cliResumeSpec({ cliPath: 'c.exe', cliSessionId: TASK_B, cwd: 'C:\\w', seatConfigDir: null, permissionMode: 'plan', prompt: '   ', env: {}, title: 'x' }).args, ['--resume', TASK_B, '--fork-session', '--permission-mode', 'plan']);
  await s.p.stop();
  assert.ok(A.id.startsWith(`claude:${ACC_A.slice(0, 8)}`));
});

test('desktop exe: registry (container) > cache > Get-AppxPackage > running process > alias', async () => {
  const root = tempDir('shift-r5d-');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  const loc = path.join(root, 'WindowsApps', `Claude_9.9.9.0_x64__${VENDORS.claude.publisherId}`);
  const exe = path.join(loc, 'app', 'Claude.exe');
  write(exe, '');
  const env = { LOCALAPPDATA: path.join(root, 'Local'), SystemRoot: 'C:\\Windows', PATH: '' };
  const calls: string[] = [];
  const refused = new Set<string>(); // programs that are not the vendor's
  const trust = async (file: string): Promise<boolean> => !refused.has(file);
  let regOut = '';
  let psOut = '';
  const probe: ProbeRunner = async (file) => {
    calls.push(path.basename(file));
    if (isReg(file)) return regOut ? { code: 0, stdout: regOut, stderr: '', timedOut: false } : { code: 1, stdout: '', stderr: 'ERROR: not found', timedOut: false };
    return { code: 0, stdout: psOut, stderr: '', timedOut: false };
  };
  // outside the container: no registry key -> Get-AppxPackage
  psOut = JSON.stringify({ loc, family: familyOf('claude'), procs: [] }) + '\r\n';
  let r = await resolveDesktopExe({ probe, trust, env, dataDir });
  assert.deepEqual(r, { exe, source: 'appx', packageFamily: familyOf('claude'), refused: null });
  assert.deepEqual(calls, ['reg.exe', 'powershell.exe']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, DESKTOP_CACHE), 'utf8')).exe, exe);
  // next start: the cache, no PowerShell
  calls.length = 0;
  r = await resolveDesktopExe({ probe, trust, env, dataDir });
  assert.deepEqual([r.exe, r.source], [exe, 'cache']);
  assert.deepEqual(calls, ['reg.exe']);
  // the app updated: the cached exe is gone, the package moved; skipCache re-resolves
  const loc2 = path.join(root, 'WindowsApps', `Claude_9.9.10.0_x64__${VENDORS.claude.publisherId}`);
  const exe2 = path.join(loc2, 'app', 'Claude.exe');
  write(exe2, '');
  fs.rmSync(exe);
  psOut = JSON.stringify({ loc: loc2, family: familyOf('claude'), procs: [] });
  r = await resolveDesktopExe({ probe, trust, env, dataDir });
  assert.deepEqual([r.exe, r.source], [exe2, 'appx']);
  // no package answer, but a running instance
  psOut = JSON.stringify({ loc: null, family: null, procs: exe2 });
  r = await resolveDesktopExe({ probe, trust, env, dataDir, skipCache: true });
  assert.deepEqual([r.exe, r.source, r.packageFamily], [exe2, 'process', familyOf('claude')]);
  // inside the container the registry wins
  regOut = `\r\nHKEY_CURRENT_USER\\Software\\Classes\\claude\\shell\\open\\command\r\n    (Default)    REG_SZ    "${exe2}" -- "%1"\r\n`;
  r = await resolveDesktopExe({ probe, trust, env, dataDir });
  assert.deepEqual([r.exe, r.source], [exe2, 'registry']);
  // a program that is not the vendor's is passed over in every step: link handler, cache, package, running process
  const evil = path.join(root, 'tools', 'Claude.exe');
  write(evil, '');
  refused.add(evil);
  regOut = `\r\nHKEY_CURRENT_USER\\Software\\Classes\\claude\\shell\\open\\command\r\n    (Default)    REG_SZ    "${evil}" -- "%1"\r\n`;
  psOut = JSON.stringify({ loc: null, family: null, procs: evil });
  assert.deepEqual([(r = await resolveDesktopExe({ probe, trust, env, dataDir })).exe, r.source], [exe2, 'cache']);
  fs.writeFileSync(path.join(dataDir, DESKTOP_CACHE), JSON.stringify({ exe: evil }));
  assert.deepEqual(await resolveDesktopExe({ probe, trust, env, dataDir }), { exe: null, source: null, packageFamily: null, refused: null });
  // a package that is only called Claude: its family is never used
  psOut = JSON.stringify({ loc: loc2, family: 'Claude_0123456789abc', procs: [] });
  assert.equal((await resolveDesktopExe({ probe, trust, env, dataDir })).packageFamily, familyOf('claude'), 'from the path of the trusted exe');
  // nothing at all
  regOut = '';
  psOut = 'garbage';
  fs.rmSync(exe2);
  r = await resolveDesktopExe({ probe, trust, env, dataDir });
  assert.deepEqual(r, { exe: null, source: null, packageFamily: null, refused: null });
  assert.deepEqual(parseAppxProbe(''), { loc: null, family: null, procs: [] });
});

test('provider: no exe = claude_desktop not ready for any profile; the exe is resolved again before use and logged at start', async () => {
  const s = setup({ desktopExe: null });
  await s.p.start();
  await s.p.ready();
  for (const a of s.p.accounts()) assert.deepEqual(a.surfaces.find((x) => x.kind === 'claude_desktop'), { kind: 'claude_desktop', ready: false, detail: 'surface.no_desktop' });
  await s.p.stop();

  // outside the container: reg fails, Get-AppxPackage answers
  const root = tempDir('shift-r5e-');
  const fx = buildClaudeFixture(root, NOW);
  const loc = path.dirname(path.dirname(fx.desktopExe));
  const probe: ProbeRunner = async (file, args, o) => {
    if (isReg(file)) return { code: 1, stdout: '', stderr: 'not found', timedOut: false };
    if (/powershell\.exe$/i.test(file)) return { code: 0, stdout: JSON.stringify({ loc, family: familyOf('claude'), procs: [] }), stderr: '', timedOut: false };
    return fx.probe(file, args, o);
  };
  const logs: Array<{ msg: string; data: unknown }> = [];
  const launcher = createRecordingLauncher();
  const p = createClaudeProvider({ dataDir: path.join(root, 'shift'), env: fx.env, now: () => NOW, log: (_l, msg, data) => logs.push({ msg, data }), launcher, onChange: () => {} }, { probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false } });
  await p.start();
  await p.ready();
  const [, B] = p.accounts();
  assert.equal(B.surfaces.find((x) => x.kind === 'claude_desktop')!.ready, true);
  const line = logs.find((l) => l.msg === 'claude binaries')!.data as Record<string, unknown>;
  assert.equal(String(line.desktopExe).toLowerCase(), fx.desktopExe.toLowerCase());
  assert.equal(line.desktopSource, 'appx');
  assert.equal(line.packageFamily, familyOf('claude'));
  await p.openAccount(B.id);
  assert.equal(launcher.calls[0].spec!.file.toLowerCase(), fx.desktopExe.toLowerCase());
  await p.stop();
});
