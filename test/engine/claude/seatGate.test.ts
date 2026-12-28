// Nothing runs on a seat that is not whole (src/engine/claude/seatGate.ts) or whose sign-in is being deleted, no check
// makes the user's Claude folder, and a check that gave no answer changes nothing. Real folders and links, for a
// pretend user.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { HandoffRequest, ProviderContext } from '../../../src/shared/contract.ts';
import { createClaudeProvider } from '../../../src/engine/claude/index.ts';
import type { ProbeRunner } from '../../../src/engine/claude/probe.ts';
import { namedFolder, seatProblem } from '../../../src/engine/claude/seatGate.ts';
import { ensureSharedBrain, LINK_DIRS, seatDirFor } from '../../../src/engine/claude/seats.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import type { ProgramTrust } from '../../../src/engine/trust.ts';
import { dictionaries } from '../../../src/renderer/i18n.ts';
import { buildClaudeFixture, signInSeat, ACC_A, ACC_B, ORG_B } from './fixture.ts';
import { tempDir } from '../core/tmp.ts';

const NOW = Date.parse('2026-12-07T14:10:00Z');
const MIN = 60_000;
const accA = `claude:${ACC_A.slice(0, 8)}`;
const accB = `claude:${ACC_B.slice(0, 8)}`;

/** Takes a link, a file or an empty folder away, never what is behind a link. */
const take = (p: string): void => (fs.lstatSync(p).isDirectory() ? fs.rmdirSync(p) : fs.unlinkSync(p));
const link = (target: string, p: string): void => fs.symlinkSync(target, p, 'junction');

test('whole = the seat folder passed its check, the user has a Claude folder, every shared folder is linked to it, and the user\'s settings are there', () => {
  const root = tempDir('shift-gate-');
  const home = path.join(root, 'user', '.claude');
  const dataDir = path.join(root, 'data');
  const seat = seatDirFor(dataDir, ACC_B);
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  const problem = () => { const p = seatProblem(dataDir, seat, home); return p && [p.what, p.detail]; };
  ensureSharedBrain(seat, home, 1);
  assert.equal(problem(), null);

  const one = path.join(seat, 'workflows');
  const wrong: Record<string, () => void> = {
    'no link': () => {},
    'a real folder': () => fs.mkdirSync(one),
    'a file': () => fs.writeFileSync(one, 'x'),
    'a link to another folder': () => link(other, one),
    'a link to another shared folder': () => link(path.join(home, 'agents'), one),
    'a link that leads nowhere': () => link(path.join(root, 'gone'), one),
  };
  for (const [name, put] of Object.entries(wrong)) {
    if (fs.readdirSync(seat).includes('workflows')) take(one);
    put();
    assert.deepEqual(problem(), ['links', 'workflows'], name);
  }
  take(one);
  link(path.join(home, 'workflows'), one);
  assert.equal(problem(), null, 'linked again');
  fs.rmdirSync(path.join(home, 'agents'));
  assert.deepEqual(problem(), ['links', 'agents'], 'the right link, with nothing behind it');
  fs.mkdirSync(path.join(home, 'agents'));

  // the user's settings: made or changed since the last look, there as a link or as a copy, changed in the seat
  const rules = '{"permissions":{"deny":["Bash(rm:*)"]}}';
  const [main, inSeat] = [path.join(home, 'settings.json'), path.join(seat, 'settings.json')];
  fs.writeFileSync(main, '{}');
  assert.deepEqual(problem(), ['settings', 'settings.json']);
  ensureSharedBrain(seat, home, 1);
  assert.equal(problem(), null, 'as a link');
  fs.unlinkSync(main);
  fs.writeFileSync(main, rules);
  assert.deepEqual(problem(), ['settings', 'settings.json'], 'the seat still has the text from before');
  fs.unlinkSync(inSeat);
  fs.copyFileSync(main, inSeat);
  assert.equal(problem(), null, 'as a copy');

  // the user's Claude folder: gone, a file, a link that leads nowhere, a link to a folder
  const away = path.join(root, 'away');
  fs.renameSync(home, away);
  assert.equal(problem()?.[0], 'home');
  fs.writeFileSync(home, 'x');
  assert.equal(problem()?.[0], 'home');
  take(home);
  link(path.join(root, 'gone'), home);
  assert.equal(problem()?.[0], 'home');
  take(home);
  link(away, home);
  assert.equal(problem(), null, 'moved to another place, with a link in the old one');

  // the seat folder: none, a link to a folder that has all the links, the user's own folder around it
  const elsewhere = path.join(root, 'elsewhere');
  fs.renameSync(seat, elsewhere);
  assert.deepEqual(problem(), ['links', LINK_DIRS.join()]);
  link(elsewhere, seat);
  assert.equal(problem()?.[0], 'folder');
  assert.match(problem()![1], /is a link/);
  assert.equal(seatProblem(path.join(home, 'data'), seatDirFor(path.join(home, 'data'), ACC_B), home)?.what, 'folder');

  const d = dictionaries();
  for (const lang of ['he', 'en'] as const) for (const what of ['folder', 'moved', 'home', 'links', 'settings']) assert.ok(d[lang][`surface.cli_${what}` as keyof typeof d.en].length > 40, `${lang} ${what}`);
});

test('CLAUDE_CONFIG_DIR names another Claude folder: a reason of its own, but not for the usual folder in another spelling, and a server is not asked', (t) => {
  const root = tempDir('shift-gate-');
  const home = path.join(root, 'user', '.claude');
  const dataDir = path.join(root, 'data');
  const seat = seatDirFor(dataDir, ACC_B);
  const at = (...p: string[]): string => path.join(root, ...p);
  const problem = (configDir?: string) => { const p = seatProblem(dataDir, seat, home, namedFolder(configDir)); return p && [p.what, p.detail]; };
  ensureSharedBrain(seat, home, 1);
  fs.mkdirSync(at('other'));
  link(home, at('to the usual one'));
  link(at('user'), at('to its parent'));
  link(at('other'), at('to another one'));
  link(dataDir, at('to the data'));
  const usual: Record<string, string | undefined> = {
    'not set': undefined, empty: '', 'as it is': home, capitals: home.toUpperCase(), slashes: home.replaceAll('\\', '/'), 'at the end one more': `${home}\\`, 'with ..': `${home}\\projects\\..`, 'the long form': `\\\\?\\${home}`,
    'through a link': at('to the usual one'), 'through a link further up': at('to its parent', '.claude'),
    'AI-Shift was started from a window on one of its accounts': seat, 'the same through a link': at('to the data', 'seats', path.basename(seat)), 'an account that is not there any more': at('data', 'seats', 'claude-aaaaaaaa'),
  };
  for (const [name, dir] of Object.entries(usual)) assert.equal(problem(dir), null, name);
  const moved = ['moved', 'CLAUDE_CONFIG_DIR names another folder'];
  // Claude Code makes nothing of these: `~`, a variable and quotes stay as they are (tried with the installed version)
  const others = { 'another folder': at('other'), 'through a link': at('to another one'), 'not there': at('nowhere', '.claude'), 'in the usual one': path.join(home, 'projects'), 'around it': at('user'), 'beside the data': `${dataDir}-2`,
    'a space at the end': `${home} `, 'only a space': ' ', 'with ~': '~/.claude', 'with a variable': '%USERPROFILE%\\.claude', 'in quotes': `"${home}"` };
  for (const [name, dir] of Object.entries(others)) assert.deepEqual(problem(dir), moved, name);

  const real = fs.realpathSync.native;
  const looks: string[] = [];
  const mocked = t.mock.method(fs.realpathSync, 'native', (p: string) => {
    looks.push(p);
    if (p.includes('demo-server')) throw new Error('nobody answers');
    return real(p);
  });
  for (const dir of ['\\\\demo-server\\share\\.claude', '//demo-server/share/.claude', '\\\\?\\UNC\\demo-server\\share\\.claude']) assert.deepEqual(problem(dir), moved, dir);
  assert.deepEqual([looks.length > 0, looks.filter((p) => p.includes('demo-server'))], [true, []], 'the whole app would wait for one that does not answer');
  mocked.mock.restore();

  // the usual one is gone: each reason where its advice helps
  fs.renameSync(home, at('moved'));
  assert.deepEqual([problem()?.[0], problem(home)?.[0], problem(at('moved'))?.[0]], ['home', 'home', 'moved']);
  link(at('moved'), home);
  assert.equal(problem(at('moved')), null, 'a link in its place leads to the folder that the variable names');
});

/** The provider with the seat of account B: signed in, linked, and checked once. The 12 s poll is stepped by hand. */
async function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const root = tempDir('shift-claude-gate-');
  const fx = buildClaudeFixture(root, NOW);
  const dataDir = path.join(root, 'shift');
  const seat = seatDirFor(dataDir, ACC_B);
  signInSeat(seat, ORG_B);
  const clock = { now: NOW };
  const claude = {
    starts: true, readable: true, // can Windows start it, can its file be read
    held: null as Promise<void> | null, // how long the look at its file takes right before a start
    status: 'answers' as 'answers' | 'takes too long' | 'runs on', // `auth status`; one that runs on ends when AI-Shift ends it
  };
  const runs: string[] = []; // what ran on the seat
  const probe: ProbeRunner = async (file, args, o) => {
    if (o.env.CLAUDE_CONFIG_DIR && !claude.starts) return { code: null, stdout: '', stderr: 'spawn EBUSY', timedOut: false, notRun: true };
    if (o.env.CLAUDE_CONFIG_DIR) runs.push(args.includes('auth') ? 'auth' : args[1]);
    if (args.includes('auth') && claude.status !== 'answers') {
      const cut = { code: null, stdout: '', stderr: '', timedOut: claude.status === 'takes too long' };
      return cut.timedOut ? cut : new Promise((r) => o.signal!.addEventListener('abort', () => r(cut)));
    }
    return fx.probe(file, args, o);
  };
  const trust: ProgramTrust = Object.assign(async () => claude.readable, {
    why: () => (claude.readable ? null : 'unreadable' as const),
    hold: async (file: string) => (await claude.held, claude.readable ? { file, release() {} } : null),
  });
  const launcher = createRecordingLauncher();
  const logs: Array<{ msg: string; data: { seat?: string; what?: string } }> = [];
  const ctx: ProviderContext = { dataDir, env: fx.env, now: () => clock.now, log: (_level, msg, data) => void logs.push({ msg, data: data as { seat?: string } }), launcher, onChange: () => {}, onHandoffUpdate: () => {} };
  const make = () => createClaudeProvider(ctx, { probe, trust, desktopExe: fx.desktopExe, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: true } });
  let p = make();
  t.after(() => p.stop());
  const settle = () => new Promise((r) => setTimeout(r, 30));
  /** `ms` later the next poll fires */
  const step = async (ms: number) => { await settle(); clock.now += ms; t.mock.timers.tick(12_000); await settle(); };
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(cond(), 'condition not reached');
  };
  /** what the user sees of the account */
  const shown = () => {
    const a = p.accounts().find((x) => x.id === accB)!;
    const cli = a.surfaces.find((x) => x.kind === 'claude_cli')!;
    return { connected: a.seat.connected, ready: cli.ready, detail: cli.detail, plan: a.plan, week: a.usage.windows.find((x) => x.id === 'seven_day')?.usedPercent };
  };
  const task = (method: HandoffRequest['method'] = 'claude_cli'): HandoffRequest => {
    const own = p.accounts().find((a) => a.id === accA)!.tasks[0];
    return { transferId: 'tr_1', task: { ...own, accountId: accA }, transcriptPath: null, briefPath: null, continuePrompt: 'go on', method, permissionMode: 'inherit' };
  };
  const start = async () => { await p.start(); await p.ready(); };
  await start();
  await until(() => runs.includes('/usage') && shown().week === 28);
  await settle();
  const fine = { connected: true, ready: true, detail: '2.1.400', plan: 'Max 5x', week: 28 };
  assert.deepEqual(shown(), fine);
  runs.length = logs.length = 0;
  return {
    p: () => p, fx, dataDir, seat, claude, runs, logs, launcher, settle, step, until, shown, fine, task,
    note: () => p.accounts().find((x) => x.id === accB)!.seat.note ?? null,
    /** AI-Shift is closed and started again */
    restart: async () => { await p.stop(); p = make(); await start(); },
    logged: (msg: string) => logs.filter((l) => l.msg === msg).map((l) => l.data),
  };
}

test('the Claude folder is moved away: neither a check nor the next start makes a new one, nothing runs, and the account says why', async (t) => {
  const s = await setup(t);
  const away = `${s.fx.homeClaudeDir}-away`;
  fs.renameSync(s.fx.homeClaudeDir, away);
  for (const ms of [MIN, 11 * MIN, 31 * MIN]) await s.step(ms);
  const waits = { ...s.fine, ready: false, detail: 'surface.cli_home' };
  assert.deepEqual([fs.existsSync(s.fx.homeClaudeDir), s.runs, s.shown()], [false, [], waits], 'the sign-in and the last numbers stay');
  assert.deepEqual(s.logged('seat not whole: nothing runs on it'), [{ seat: accB, what: 'home', detail: 'no Claude folder' }], 'said once');
  await s.restart();
  for (const ms of [MIN, 31 * MIN]) await s.step(ms);
  assert.deepEqual([fs.existsSync(s.fx.homeClaudeDir), s.runs, s.shown()], [false, [], waits]);

  fs.renameSync(away, s.fx.homeClaudeDir);
  await s.step(MIN);
  await s.until(() => s.runs.includes('auth') && s.runs.includes('/usage'));
  assert.deepEqual([s.shown(), s.logged('seat whole again')], [s.fine, [{ seat: accB }]], 'a minute later everything goes on');
});

test('a sign-in, and a conversation that moves to the account, make the Claude folder with the shared folders again', async (t) => {
  const s = await setup(t);
  const move = async () => {
    // the main settings.json went with the folder, and the account still has what it said: the user says what counts
    assert.deepEqual(await s.p().receiveHandoff(accB, s.task()), { state: 'failed', detail: 'surface.cli_settings_choice' });
    await s.p().chooseSettings!(accB, 'main');
    assert.deepEqual(await s.p().receiveHandoff(accB, s.task()), { state: 'running', detail: null });
  };
  for (const go of [() => s.p().connectSeat(accB), move]) {
    fs.rmSync(s.fx.homeClaudeDir, { recursive: true });
    await go();
    assert.deepEqual(fs.readdirSync(s.fx.homeClaudeDir, { recursive: true }).sort(), [...LINK_DIRS].sort());
  }
  assert.equal(s.launcher.calls.length, 2);
});

test('the Claude folder was moved with CLAUDE_CONFIG_DIR: nothing runs, no sign-in and no conversation starts, nothing is made in the usual place, nothing is asked, and the account says why', async (t) => {
  const s = await setup(t);
  const elsewhere = path.join(path.dirname(s.dataDir), 'elsewhere');
  const usual = s.fx.homeClaudeDir;
  fs.mkdirSync(elsewhere);
  s.fx.env.CLAUDE_CONFIG_DIR = elsewhere;
  // the usual folder is still there, without one of the shared folders and with other settings than before
  fs.rmdirSync(path.join(usual, 'workflows'));
  fs.unlinkSync(path.join(s.seat, 'settings.json'));
  fs.writeFileSync(path.join(s.seat, 'settings.json'), '{}');
  fs.unlinkSync(path.join(usual, 'settings.json'));
  fs.writeFileSync(path.join(usual, 'settings.json'), '{"permissions":{"deny":["Bash(rm:*)"]}}');
  const real = fs.realpathSync.native;
  let looks = 0;
  t.mock.method(fs.realpathSync, 'native', (p: string) => { if (p === elsewhere) looks++; return real(p); });
  const nothing = async (place: string[] | null) => {
    s.runs.length = s.logs.length = looks = 0;
    await s.restart();
    for (const ms of [MIN, 11 * MIN, 31 * MIN]) await s.step(ms);
    await assert.rejects(s.p().connectSeat(accB), /^Error: surface\.cli_moved$/);
    assert.deepEqual(await s.p().receiveHandoff(accB, s.task()), { state: 'failed', detail: 'surface.cli_moved' });
    assert.deepEqual([s.runs, s.launcher.calls, s.shown()], [[], [], { ...s.fine, ready: false, detail: 'surface.cli_moved' }]);
    assert.deepEqual(s.logged('seat not whole: nothing runs on it'), [{ seat: accB, what: 'moved', detail: 'CLAUDE_CONFIG_DIR names another folder' }], 'said once');
    assert.equal(s.p().accounts().find((a) => a.id === accB)!.seatSettings, undefined, 'which settings count is no question now');
    assert.deepEqual([fs.existsSync(usual) ? fs.readdirSync(usual).sort() : null, fs.readdirSync(elsewhere)], [place, []]);
    assert.equal(looks, 1, 'a drive that does not answer holds the app up once, not at every look');
  };
  await nothing(fs.readdirSync(usual).sort());
  const away = `${usual}-away`;
  fs.renameSync(usual, away);
  await nothing(null);

  const goesOn = async () => {
    s.runs.length = 0;
    await s.restart();
    await s.until(() => s.runs.includes('auth'));
    assert.equal(s.shown().detail, 'surface.cli_settings_choice', 'now it is one');
    fs.rmdirSync(path.join(usual, 'workflows')); // it was made again
  };
  // what README.md says: a link in the usual place leads to the folder that the variable names
  fs.rmdirSync(elsewhere);
  fs.renameSync(away, elsewhere);
  link(elsewhere, usual);
  await goesOn();
  // or the folder is back there, and the variable is gone
  take(usual);
  fs.renameSync(elsewhere, usual);
  delete s.fx.env.CLAUDE_CONFIG_DIR;
  await goesOn();
});

test('the seat folder is replaced by a link: nothing runs in it, and what the link leads to is not touched', async (t) => {
  const s = await setup(t);
  const theirs = path.join(path.dirname(s.dataDir), 'their-folder');
  fs.renameSync(s.seat, theirs);
  link(theirs, s.seat);
  const before = fs.readdirSync(theirs).sort();
  for (const ms of [MIN, 11 * MIN, 31 * MIN]) await s.step(ms);
  await s.p().refresh();
  await s.restart();
  await s.step(31 * MIN);
  assert.deepEqual([s.runs, fs.readdirSync(theirs).sort()], [[], before]);
  assert.deepEqual(s.shown(), { ...s.fine, ready: false, detail: 'surface.cli_folder' });
  await assert.rejects(s.p().connectSeat(accB), /^Error: account\.folder_refused$/);
  assert.deepEqual(await s.p().receiveHandoff(accB, s.task()), { state: 'failed', detail: 'account.folder_refused' });
  assert.deepEqual(s.launcher.calls, []);
});

test('one shared folder is not linked: nothing runs, no sign-in and no conversation starts; a minute after it is put right everything goes on', async (t) => {
  const s = await setup(t);
  const own = path.join(s.seat, 'agent-memory');
  take(own);
  fs.mkdirSync(own);
  fs.writeFileSync(path.join(own, 'notes.md'), 'only here');
  for (const ms of [MIN, 11 * MIN, 31 * MIN]) await s.step(ms);
  await assert.rejects(s.p().connectSeat(accB), /^Error: surface\.cli_links$/);
  assert.deepEqual(await s.p().receiveHandoff(accB, s.task()), { state: 'failed', detail: 'surface.cli_links' });
  assert.deepEqual([s.runs, s.launcher.calls, s.shown()], [[], [], { ...s.fine, ready: false, detail: 'surface.cli_links' }]);
  assert.deepEqual(s.logged('seat not whole: nothing runs on it'), [{ seat: accB, what: 'links', detail: 'agent-memory' }]);
  // what README.md says: move the files, delete the empty folder
  fs.renameSync(path.join(own, 'notes.md'), path.join(s.fx.homeClaudeDir, 'agent-memory', 'notes.md'));
  fs.rmdirSync(own);
  await s.step(MIN);
  await s.until(() => s.runs.includes('auth') && s.runs.includes('/usage'));
  assert.deepEqual(s.shown(), s.fine);
  assert.equal(fs.readFileSync(path.join(own, 'notes.md'), 'utf8'), 'only here', 'through the link');
});

test('Claude Code cannot be started, or its file cannot be read, for a moment: the sign-in and the numbers stay, and it is tried again soon', async (t) => {
  const s = await setup(t);
  s.claude.starts = false;
  await s.step(31 * MIN);
  await s.step(30_000);
  assert.deepEqual([s.runs, s.shown()], [[], s.fine], 'nothing ran, nothing changed');
  s.claude.starts = true;
  await s.step(12_000);
  assert.deepEqual(s.runs, [], 'not at every poll');
  await s.step(20_000);
  await s.until(() => s.runs.includes('auth') && s.runs.includes('/usage'));
  assert.deepEqual(s.shown(), s.fine);

  s.runs.length = 0;
  s.claude.readable = false;
  await s.step(31 * MIN);
  await s.step(12_000);
  assert.deepEqual([s.runs, s.shown()], [[], { ...s.fine, ready: false, detail: 'surface.cli_unreadable' }]);
  s.claude.readable = true;
  await s.step(12_000);
  await s.until(() => s.runs.includes('auth'));
  assert.deepEqual(s.shown(), s.fine, 'at the next poll');
  await s.step(MIN);
  await s.until(() => s.runs.includes('/usage'));
});

test('the check of the sign-in takes too long: the status and the numbers stay, it is tried again after a minute, and the account says so after three in a row', async (t) => {
  const s = await setup(t);
  const checks = () => s.runs.filter((r) => r === 'auth').length;
  const late = 'seat.auth_status_timeout';
  /** the next check is due, and it and the ones after it take too long: what the account says after each */
  const slow = async (said: Array<string | null>) => {
    s.claude.status = 'takes too long';
    for (const [i, note] of said.entries()) {
      const before = checks();
      await s.step(i ? MIN : 31 * MIN);
      await s.until(() => checks() === before + 1);
      await s.step(12_000);
      assert.equal(checks(), before + 1, 'not at every poll');
      assert.deepEqual([s.shown(), s.note()], [s.fine, note], `check ${i + 1}`);
    }
  };
  await slow([null, null, late, late]);
  s.claude.status = 'answers';
  await s.step(MIN);
  await s.until(() => s.note() === null);
  assert.deepEqual(s.shown(), s.fine);
  await slow([null, null]); // after an answer it is counted from the beginning
});

test('no status yet, and the checks take too long: the account is not connected, and after three it says why nothing happens', async (t) => {
  const s = await setup(t);
  await s.p().disconnectAccount!(accB);
  s.claude.status = 'takes too long';
  await s.p().connectSeat(accB);
  signInSeat(s.seat, ORG_B);
  for (const said of [null, null, 'seat.auth_status_timeout']) {
    await s.step(MIN);
    assert.deepEqual([s.shown().connected, s.note()], [false, said]);
  }
  s.claude.status = 'answers';
  await s.step(MIN);
  await s.until(() => s.shown().connected);
  assert.equal(s.note(), null);
});

test('the sign-in is deleted while its check runs: the run is ended, nothing of it is kept, and nothing runs there afterwards', async (t) => {
  const s = await setup(t);
  s.claude.status = 'runs on';
  await s.step(31 * MIN);
  await s.until(() => s.runs.includes('auth'));
  assert.equal(await s.p().disconnectAccount!(accB), null);
  s.runs.length = 0;
  for (const ms of [0, MIN, 11 * MIN, 31 * MIN]) await s.step(ms);
  const kept = JSON.parse(fs.readFileSync(path.join(s.dataDir, 'claude-seats.json'), 'utf8'));
  assert.deepEqual([fs.existsSync(s.seat), kept.seats, s.runs], [false, {}, []]);
  assert.deepEqual(s.p().accounts().find((a) => a.id === accB)!.seat, { connected: false, detail: null });
});

test('the sign-in is deleted in the moment before a run starts: it does not start, and the folder does not come back', async (t) => {
  const s = await setup(t);
  let go = () => {};
  s.claude.held = new Promise((r) => { go = r; });
  await s.step(31 * MIN); // `/usage` and `auth status` are due, and the file of Claude Code is still looked at
  const gone = s.p().disconnectAccount!(accB);
  const moved = s.p().receiveHandoff(accB, s.task());
  go();
  assert.equal(await gone, null);
  assert.deepEqual(await moved, { state: 'failed', detail: 'surface.no_seat' });
  await s.settle();
  assert.deepEqual([s.runs, s.launcher.calls, fs.existsSync(s.seat)], [[], [], false]);
});

test('what was noted about a seat goes with its sign-in: a new one starts without it', async (t) => {
  const s = await setup(t);
  // its check took too long three times, and then the Claude folder was gone
  s.claude.status = 'takes too long';
  for (const ms of [31 * MIN, MIN, MIN]) await s.step(ms);
  await s.until(() => s.note() !== null);
  fs.rmSync(s.fx.homeClaudeDir, { recursive: true });
  await s.step(MIN);
  assert.equal(s.logged('seat not whole: nothing runs on it').length, 1);
  await s.p().disconnectAccount!(accB);
  assert.equal(s.note(), null);
  s.claude.status = 'answers';
  await s.p().connectSeat(accB);
  signInSeat(s.seat, ORG_B);
  await s.step(MIN);
  await s.until(() => s.shown().connected);
  await s.step(12_000);
  await s.until(() => s.shown().week === 28);
  assert.deepEqual([s.shown(), s.note(), s.logged('seat whole again')], [s.fine, null, []], 'nothing is said about the one before');
});
