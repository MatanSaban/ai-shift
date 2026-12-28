// The shared-settings links of the seats are repaired at engine start and before each periodic seat
// check, not only at a sign-in or a terminal hand-off. The real provider on the synthetic fixture.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { HandoffRequest, ProviderContext } from '../../../src/shared/contract.ts';
import { createClaudeProvider, type ClaudeProviderOptions } from '../../../src/engine/claude/index.ts';
import type { ProbeRunner } from '../../../src/engine/claude/probe.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { seatDirFor, ensureSharedBrain, LINK_DIRS } from '../../../src/engine/claude/seats.ts';
import { importLine, LINK_FILES } from '../../../src/engine/claude/seatSettings.ts';
import { buildClaudeFixture, signInSeat, ACC_A, ACC_B, ORG_A, ORG_B } from './fixture.ts';
import { tempDir } from '../core/tmp.ts';

const NOW = Date.parse('2026-12-07T14:10:00Z');
const MIN = 60_000;
const accA = `claude:${ACC_A.slice(0, 8)}`;
const accB = `claude:${ACC_B.slice(0, 8)}`;

/** `seats` = the accounts whose seat exists, signed in and linked; the polls are off unless `opts` turns them on. */
function setup(t: TestContext, seats: string[], opts: ClaudeProviderOptions = {}, env: Record<string, string> = {}) {
  t.mock.timers.enable({ apis: ['setInterval'] }); // the 12 s poll, stepped by hand
  const root = tempDir('shift-claude-r18-');
  const fx = buildClaudeFixture(root, NOW);
  const dataDir = path.join(root, 'shift');
  const dirA = seatDirFor(dataDir, ACC_A);
  const dirB = seatDirFor(dataDir, ACC_B);
  for (const acc of seats) {
    signInSeat(seatDirFor(dataDir, acc), acc === ACC_A ? ORG_A : ORG_B);
    ensureSharedBrain(seatDirFor(dataDir, acc), fx.homeClaudeDir, 1);
  }
  const clock = { now: NOW };
  const usage: Array<{ seat: string; rules: string }> = []; // what settings.json of the seat said when `/usage` ran in it
  const auth: string[] = [];
  const probe: ProbeRunner = async (file, args, o) => {
    const dir = o.env.CLAUDE_CONFIG_DIR;
    if (args.includes('auth')) auth.push(dir);
    if (args[1] === '/usage') usage.push({ seat: dir, rules: fs.readFileSync(path.join(dir, 'settings.json'), 'utf8') });
    return fx.probe(file, args, o);
  };
  const launcher = createRecordingLauncher();
  const logs: Array<{ level: string; msg: string; data: Record<string, unknown> }> = [];
  const ctx: ProviderContext = { dataDir, env: { ...fx.env, ...env }, now: () => clock.now, log: (level, msg, data) => void logs.push({ level, msg, data: data as Record<string, unknown> }), launcher, onChange: () => {}, onHandoffUpdate: () => {} };
  const p = createClaudeProvider(ctx, { probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, verifySeats: false, cliUsage: { enabled: false }, ...opts });
  t.after(() => p.stop());
  /** the home file replaced by a new one, as Claude and most editors save: every old hard link detaches */
  const replaceHome = (name: string, text: string) => {
    const f = path.join(fx.homeClaudeDir, name);
    fs.writeFileSync(`${f}.tmp`, text);
    fs.renameSync(`${f}.tmp`, f);
  };
  /** the files that are there as they should be: settings.json as a link, CLAUDE.md as the line that imports the main one */
  const linked = (dir: string) => LINK_FILES.filter((n) => (n === 'CLAUDE.md'
    ? fs.readFileSync(path.join(dir, n), 'utf8') === `${importLine(fx.homeClaudeDir)}\n`
    : fs.statSync(path.join(dir, n), { bigint: true }).ino === fs.statSync(path.join(fx.homeClaudeDir, n), { bigint: true }).ino));
  const linkLogs = () => logs.filter((l) => l.msg.includes('seat links')).map((l) => [l.level, l.msg, l.data]);
  /** `ms` later the next poll fires (a run still under way ends first: a seat never has two) */
  const step = async (ms: number) => { await settle(); clock.now += ms; t.mock.timers.tick(12_000); await settle(); };
  return { p, fx, dataDir, dirA, dirB, clock, usage, auth, launcher, logs, replaceHome, linked, linkLogs, step };
}
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), 'condition not reached');
}
const settle = () => new Promise((r) => setTimeout(r, 30));
const backups = (dir: string) => fs.readdirSync(dir).filter((n) => n.endsWith('.bak')).sort();

test('engine start renews detached files in every seat, one log line per seat, no copy of the old settings stays', async (t) => {
  const s = setup(t, [ACC_A, ACC_B]);
  s.replaceHome('CLAUDE.md', '# new rules\n');
  s.replaceHome('settings.json', '{"theme":"light"}');
  assert.deepEqual([s.linked(s.dirA), s.linked(s.dirB)], [['CLAUDE.md'], ['CLAUDE.md']], 'both seats hold an old settings.json; the new rules are there by themselves');
  const home = fs.readdirSync(s.fx.homeClaudeDir).sort();
  assert.ok(home.includes('rules'), 'made when the first seat was linked: a link needs it');
  await s.p.start();
  for (const dir of [s.dirA, s.dirB]) {
    assert.deepEqual(s.linked(dir), LINK_FILES);
    assert.equal(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), '{"theme":"light"}');
    assert.deepEqual(backups(dir), []);
  }
  assert.deepEqual(s.linkLogs(), [accA, accB].map((seat) => ['info', 'seat links', { seat, created: [], fixed: ['settings.json'], conflicts: [] }]));
  assert.deepEqual(fs.readdirSync(s.fx.homeClaudeDir).sort(), home, 'nothing written into the home dir');
});

test('connecting an account on a PC without a Claude folder: the empty folders the links need are made, and logged', async (t) => {
  const s = setup(t, []);
  await s.p.start();
  fs.rmSync(s.fx.homeClaudeDir, { recursive: true });
  await s.p.connectSeat(accB);
  assert.deepEqual(fs.readdirSync(s.fx.homeClaudeDir, { recursive: true }).sort(), [...LINK_DIRS].sort());
  assert.ok(LINK_DIRS.every((d) => fs.lstatSync(path.join(s.dirB, d)).isSymbolicLink()));
  assert.deepEqual(s.logs.filter((l) => /made in the Claude folder/.test(l.msg)).map((l) => l.data), [{ folders: LINK_DIRS }]);
});

test('a seat folder that is a link gets no sign-in, no hand-off and nothing written', async (t) => {
  const s = setup(t, [ACC_B]);
  const theirs = path.join(path.dirname(s.dataDir), 'their-folder');
  fs.renameSync(s.dirB, theirs);
  fs.symlinkSync(theirs, s.dirB, 'junction');
  const before = fs.readdirSync(theirs).sort();
  await s.p.start();
  await assert.rejects(s.p.connectSeat(accB), /account\.folder_refused/);
  assert.deepEqual(s.launcher.calls, []);
  assert.deepEqual(fs.readdirSync(theirs).sort(), before);
  assert.ok(s.logs.some((l) => l.msg === 'seat folder refused' && /is a link/.test(JSON.stringify(l.data))));
});

test('an account that was never connected gets no seat folder; a seat folder of an unknown account is left alone', async (t) => {
  const s = setup(t, [ACC_A], { verifySeats: true, cliUsage: { enabled: true } });
  const unknown = path.join(s.dataDir, 'seats', 'claude-cccccccc');
  fs.mkdirSync(unknown);
  await s.p.start();
  await until(() => s.usage.length === 1);
  await s.step(31 * MIN);
  await until(() => s.usage.length === 2 && s.auth.length === 2);
  assert.ok(s.p.accounts().some((a) => a.id === accB), 'the account itself is known');
  assert.deepEqual(fs.readdirSync(path.join(s.dataDir, 'seats')).sort(), [path.basename(s.dirA), 'claude-cccccccc']);
  assert.deepEqual(fs.readdirSync(unknown), []);
  assert.deepEqual(s.linkLogs(), [['info', 'seat links', { seat: accA, created: [], fixed: [], conflicts: [] }]], 'start logs a seat with nothing to do, the polls do not');
});

test('the main settings changed: the next look puts them in the seat, long before the next /usage run; logged once', async (t) => {
  const s = setup(t, [ACC_B], { verifySeats: true, cliUsage: { enabled: true } });
  await s.p.start();
  await until(() => s.usage.length === 1);
  s.logs.length = 0;
  s.replaceHome('settings.json', '{"theme":"light"}');
  await s.step(5 * MIN);
  assert.deepEqual([s.linked(s.dirB), s.usage.length], [LINK_FILES, 1]);
  await s.step(6 * MIN);
  await until(() => s.usage.length === 2);
  assert.deepEqual(s.usage.at(-1), { seat: s.dirB, rules: '{"theme":"light"}' });
  assert.deepEqual(s.linkLogs(), [['info', 'seat links', { seat: accB, created: [], fixed: ['settings.json'], conflicts: [] }]]);
  await s.step(11 * MIN);
  await until(() => s.usage.length === 3);
  assert.equal(s.linkLogs().length, 1, 'nothing changed: no line');
  assert.deepEqual(backups(s.dirB), []);
});

test('the 30 min login check repairs a seat that is not signed in (the /usage poll leaves it out)', async (t) => {
  const s = setup(t, [ACC_B], { verifySeats: true, cliUsage: { enabled: true } });
  fs.unlinkSync(path.join(s.dirB, 'signed-in.marker'));
  await s.p.start();
  await until(() => s.auth.length === 1);
  fs.unlinkSync(path.join(s.dirB, 'agents'));
  await s.step(29 * MIN);
  assert.equal(fs.existsSync(path.join(s.dirB, 'agents')), false);
  await s.step(2 * MIN);
  await until(() => s.auth.length === 2);
  assert.ok(fs.lstatSync(path.join(s.dirB, 'agents')).isSymbolicLink());
  assert.equal(s.usage.length, 0);
});

test('an error in one seat stops neither the others nor the start; a lasting one is logged once', async (t) => {
  const s = setup(t, [ACC_B], { verifySeats: true, cliUsage: { enabled: true } });
  fs.writeFileSync(s.dirA, 'a file where the seat folder should be'); // ensureSharedBrain throws on it
  s.replaceHome('settings.json', '{"theme":"light"}');
  await s.p.start();
  assert.deepEqual(s.linked(s.dirB), LINK_FILES);
  const failed = () => s.linkLogs().filter((l) => l[1] === 'seat links check failed');
  assert.deepEqual(failed().map((l) => [l[0], (l[2] as { seat: string }).seat]), [['warn', accA]]);
  s.replaceHome('settings.json', '{"theme":"dark-daltonized"}');
  await until(() => s.auth.length === 1);
  await s.step(31 * MIN);
  await until(() => s.auth.length === 2);
  assert.deepEqual(s.linked(s.dirB), LINK_FILES, 'the periodic pass goes on too');
  assert.equal(failed().length, 1);
  assert.deepEqual([...new Set(s.auth)], [s.dirB], 'nothing runs in the other one');
});

test('a conflict in one seat: logged once, its folder untouched, its files and the other seat repaired', async (t) => {
  const s = setup(t, [ACC_A, ACC_B], { verifySeats: true, cliUsage: { enabled: true } });
  fs.unlinkSync(path.join(s.dirA, 'agents'));
  fs.mkdirSync(path.join(s.dirA, 'agents'));
  fs.writeFileSync(path.join(s.dirA, 'agents', 'own.md'), 'mine');
  s.replaceHome('settings.json', '{"theme":"light"}');
  await s.p.start();
  assert.deepEqual(s.linkLogs(), [
    ['warn', 'seat links incomplete', { seat: accA, created: [], fixed: ['settings.json'], conflicts: ['agents'] }],
    ['info', 'seat links', { seat: accB, created: [], fixed: ['settings.json'], conflicts: [] }],
  ]);
  assert.equal(fs.readFileSync(path.join(s.dirA, 'agents', 'own.md'), 'utf8'), 'mine');
  assert.deepEqual([s.linked(s.dirA), s.linked(s.dirB)], [LINK_FILES, LINK_FILES]);
  await until(() => s.usage.length === 1);
  await s.step(11 * MIN);
  await until(() => s.usage.length === 2);
  assert.equal(s.linkLogs().length, 2, 'the same conflict is not logged again by the poll');
  assert.deepEqual([...new Set([...s.auth, ...s.usage.map((u) => u.seat)])], [s.dirB], 'nothing runs in a seat with a conflict');
});

test('SHIFT_DRY_RUN=1: the start and the polls write nothing into a seat', async (t) => {
  const s = setup(t, [ACC_B], { verifySeats: true, cliUsage: { enabled: true } }, { SHIFT_DRY_RUN: '1' });
  await s.p.start();
  await until(() => s.usage.length === 1);
  s.replaceHome('settings.json', '{"theme":"light"}');
  await s.step(31 * MIN);
  await s.step(31 * MIN);
  assert.deepEqual([s.linked(s.dirB), s.usage.length], [['CLAUDE.md'], 1], 'the new settings are not put there, so nothing runs in it any more');
  assert.deepEqual(backups(s.dirB), []);
  assert.deepEqual(s.linkLogs(), [['info', 'launcher dry run: seat links', { seat: accB }]]);
});

test('a task handed to a Claude terminal repairs the links; while a shared folder is not linked nothing starts, also for a Codex task', async (t) => {
  const s = setup(t, [ACC_B], { verifySeats: true });
  await s.p.start();
  await s.p.ready();
  s.replaceHome('settings.json', '{"theme":"light"}');
  const own = s.p.accounts().find((a) => a.id === accA)!.tasks[0];
  const req = (accountId: string, transferId: string): HandoffRequest => ({ transferId, task: { ...own, accountId }, transcriptPath: null, briefPath: path.join(s.dataDir, 'brief.md'), continuePrompt: 'continue please', method: 'claude_cli', permissionMode: 'inherit' });
  assert.deepEqual(await s.p.receiveHandoff(accB, req('codex:main', 'tr_1')), { state: 'running', detail: null });
  assert.deepEqual(s.linked(s.dirB), LINK_FILES);
  assert.deepEqual(s.launcher.calls[0].spec!.args, ['continue please'], 'still a new session');
  // a real folder where the junction to the transcripts should be
  fs.unlinkSync(path.join(s.dirB, 'projects'));
  fs.mkdirSync(path.join(s.dirB, 'projects'));
  fs.writeFileSync(path.join(s.dirB, 'projects', 'own.txt'), 'mine');
  for (const [from, id] of [['codex:main', 'tr_2'], [accA, 'tr_3']]) assert.deepEqual(await s.p.receiveHandoff(accB, req(from, id)), { state: 'failed', detail: 'surface.cli_links' });
  assert.equal(s.launcher.calls.length, 1);
});
