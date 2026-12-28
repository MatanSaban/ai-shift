// Extra ChatGPT accounts (added Codex seats).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { FILE_STORE, POLL_MS, WINDOW_ARGS } from '../../../src/engine/codex/appServer.ts';
import { CODEX_ACCOUNT_ID, SEAT_STAGGER_MS, createCodexProvider } from '../../../src/engine/codex/index.ts';
import type { CodexProviderOptions } from '../../../src/engine/codex/index.ts';
import { deleteSeatDir, nextSeatNumber, seatNumberOf } from '../../../src/engine/codex/seats.ts';
import type { CodexInstall, ResolverFs } from '../../../src/engine/codex/binary.ts';
import { checkedLauncher, type ProgramTrust, type Refusal } from '../../../src/engine/trust.ts';
import { QUIT_GRACE_MS } from '../../../src/engine/util.ts';
import type { AccountState, HandoffRequest, Launcher, LaunchSpec } from '../../../src/shared/contract.ts';
import { BRAND } from '../../../src/shared/brand.ts';
import { FakeClock, FakeLauncher, makeCtx, tempDir, waitFor } from './helpers.ts';
import type { FakeLauncherOptions } from './helpers.ts';

const PKG = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.100.200.0_x64__2p2nqsd0c76g0';
const INSTALL: CodexInstall = {
  exe: `${PKG}\\app\\resources\\codex.exe`,
  installDir: PKG,
  version: '26.100.200.0',
  packageFamilyName: 'OpenAI.Codex_2p2nqsd0c76g0',
  appUserModelId: 'OpenAI.Codex_2p2nqsd0c76g0!App',
  asarPath: null,
  via: 'alias',
};

/** seat folder name of a spawn ('codex', 'codex-s2', ...) */
const seatOf = (spec: LaunchSpec): string => basename(spec.env?.CODEX_HOME ?? '');

interface SetupOpts {
  launcher?: FakeLauncherOptions;
  provider?: CodexProviderOptions;
  mainSeat?: boolean;
  records?: number[];       // pre-existing added seats (record + folder)
  checked?: (l: Launcher) => Launcher;
}

function setup(o: SetupOpts = {}) {
  const dir = tempDir('seats');
  const clock = new FakeClock();
  const launcher = new FakeLauncher(dir, o.launcher);
  if (o.mainSeat) mkdirSync(join(dir, 'seats', 'codex'), { recursive: true });
  if (o.records) {
    for (const n of o.records) mkdirSync(join(dir, 'seats', `codex-s${n}`), { recursive: true });
    writeFileSync(join(dir, 'codex-seats.json'), JSON.stringify({ version: 1, seats: o.records.map((n) => ({ id: `s${n}`, createdAt: 1 })) }));
  }
  const ctx = makeCtx(dir, o.checked?.(launcher) ?? launcher, clock);
  const updates: Array<[string, string, string | null]> = [];
  (ctx as { onHandoffUpdate?: unknown }).onHandoffUpdate = (id: string, state: string, detail: string | null) => updates.push([id, state, detail]);
  const p = createCodexProvider(ctx, {
    timers: clock,
    install: INSTALL,
    defaultCodexHome: join(dir, 'default-codex-home'),
    deepLinkSupported: true,
    ...o.provider,
  });
  const home = (n: number) => join(dir, 'seats', `codex-s${n}`);
  const acc = (id: string): AccountState | undefined => p.accounts().find((a) => a.id === id);
  return { dir, clock, launcher, ctx, p, home, acc, updates };
}

const req = (dir: string, cwd: string | null, transferId = 't1'): HandoffRequest => ({
  transferId,
  task: { id: 'task1', accountId: 'claude:aaaa', title: 'Fix it', cwd, model: null, permissionMode: null, lastActivityAt: 0, status: 'limit_stopped', limit: null, transfer: null },
  transcriptPath: 'C:\\x\\t.jsonl',
  briefPath: join(dir, 'handoffs', '20261205-t1.md'),
  continuePrompt: 'continue',
  method: 'codex_brief',
  permissionMode: 'inherit',
});

const readRecords = (dir: string) => JSON.parse(readFileSync(join(dir, 'codex-seats.json'), 'utf8'));
const distinctIdentity = (spec: LaunchSpec) => ({ email: `${seatOf(spec)}@example.test`, accountId: `acct-${seatOf(spec)}-0000` });

test('the main account: its id, and what tells it from an added one', async (t) => {
  const s = setup();
  t.after(() => s.p.stop());
  const a = s.p.accounts();
  assert.equal(a.length, 1);
  assert.equal(a[0].id, CODEX_ACCOUNT_ID);
  assert.equal(a[0].label, 'Codex');
  assert.equal(a[0].defaultLabel, 'Codex');
  assert.equal(a[0].origin, 'detected');
  assert.equal(a[0].pending, false);
  assert.equal(a[0].removable, false);
});

test('addAccount: record, folder, official login in a visible terminal with CODEX_HOME = the new seat', async (t) => {
  const s = setup({ launcher: { loginStatusCode: () => 1 } });
  t.after(() => s.p.stop());
  await s.p.start();
  const id = await s.p.addAccount();
  assert.equal(id, 'codex:s2');
  assert.ok(existsSync(s.home(2)), 'seat folder created');
  const rec = readRecords(s.dir);
  assert.equal(rec.version, 1);
  assert.deepEqual(rec.seats.map((x: { id: string }) => x.id), ['s2']);
  assert.equal(typeof rec.seats[0].createdAt, 'number');
  const term = s.launcher.terminals.find((x) => x.spec.args[0] === 'login');
  assert.deepEqual(term?.spec, {
    kind: 'terminal',
    file: INSTALL.exe,
    args: ['login', ...FILE_STORE],
    cwd: s.home(2),
    env: { USERPROFILE: s.dir, SystemRoot: 'C:\\Windows', CODEX_HOME: s.home(2) },
    title: `${BRAND.productName} - sign in: Codex 2`,
  });
  const a = s.acc('codex:s2');
  assert.ok(a, 'listed at once');
  assert.equal(a.label, 'Codex 2');
  assert.equal(a.defaultLabel, 'Codex 2');
  assert.equal(a.origin, 'added');
  assert.equal(a.pending, true);
  assert.equal(a.removable, true);
  assert.deepEqual(a.tasks, []);
  assert.deepEqual(a.usage, { windows: [], source: 'none', dataAt: null, stale: false, note: 'account.pending_codex' });
  assert.deepEqual(a.seat, { connected: false, detail: 'account.pending_codex' });
  assert.deepEqual(a.surfaces, [{ kind: 'codex_cli', ready: false, detail: 'account.pending_codex' }]);
  assert.equal(a.health, 'unknown');

  // a second provider over the same data dir sees the record
  const again = createCodexProvider(makeCtx(s.dir, new FakeLauncher(s.dir), s.clock), { timers: s.clock, install: INSTALL, defaultCodexHome: join(s.dir, 'x') });
  assert.deepEqual(again.accounts().map((x) => [x.id, x.pending]), [['codex:main', false], ['codex:s2', true]]);
});

test('addAccount refuses without the binary and writes nothing', async (t) => {
  const s = setup({ provider: { install: null } });
  t.after(() => s.p.stop());
  await assert.rejects(s.p.addAccount(), /codex\.not_installed/);
  assert.equal(existsSync(join(s.dir, 'codex-seats.json')), false);
  assert.equal(existsSync(s.home(2)), false);
  assert.equal(s.launcher.specs.length, 0);
});

test('pending until account/read reports a signed-in account, then live numbers', async (t) => {
  let signedIn = false;
  const s = setup({ launcher: { loginStatusCode: () => (signedIn ? 0 : 1), identity: distinctIdentity } });
  t.after(() => { s.p.stop(); s.launcher.killAll(); });
  await s.p.start();
  await s.p.addAccount();
  await waitFor(() => s.launcher.specs.some((x) => x.args[0] === 'login' && x.args[1] === 'status' && seatOf(x) === 'codex-s2'), 5000, 'first login check');
  assert.equal(s.acc('codex:s2')?.pending, true);
  assert.equal(s.launcher.appServerSpawns().filter((x) => seatOf(x) === 'codex-s2').length, 0, 'no app-server while not signed in');

  signedIn = true; // the user finished the official sign-in
  s.clock.advance(61_000);
  s.launcher.terminals.find((x) => x.spec.args[0] === 'login')?.exit(0);
  await waitFor(() => s.acc('codex:s2')?.pending === false, 8000, 'connected');
  const a = s.acc('codex:s2') as AccountState;
  assert.deepEqual(a.seat, { connected: true, detail: null });
  assert.equal(a.usage.source, 'app_server');
  assert.equal(a.plan, 'pro');
  assert.deepEqual(a.usage.windows.map((w) => [w.id, w.usedPercent]), [
    ['codex:10080', 42], ['codex:codex_second:300', 10], ['codex:codex_second:10080', 20],
  ]);
  assert.deepEqual(a.surfaces, [{ kind: 'codex_cli', ready: true, detail: null }]);
  for (const spec of s.launcher.specs.filter((x) => x.kind === 'child')) assert.equal(spec.env?.CODEX_HOME, s.home(2));
});

test('several seats: staggered start, polled independently, one failing seat does not affect the others', async (t) => {
  const s = setup({
    mainSeat: true,
    records: [2, 3],
    launcher: {
      identity: distinctIdentity,
      scenario: (spec) => (seatOf(spec) === 'codex-s3' ? 'die_on_account_read' : 'ok'),
    },
  });
  t.after(() => { s.p.stop(); s.launcher.killAll(); });
  const t0 = s.clock.now();
  await s.p.start();
  const times = s.clock.pendingTimes();
  assert.ok(times.includes(t0), 'main polls at once');
  assert.ok(times.includes(t0 + SEAT_STAGGER_MS), 's2 starts one step later');
  assert.ok(times.includes(t0 + 2 * SEAT_STAGGER_MS), 's3 starts two steps later');

  s.clock.advanceTo(t0);
  await waitFor(() => s.acc(CODEX_ACCOUNT_ID)?.usage.source === 'app_server', 8000, 'main');
  assert.equal(s.launcher.specs.filter((x) => seatOf(x) !== 'codex').length, 0, 'added seats not started yet');
  s.clock.advanceTo(t0 + SEAT_STAGGER_MS);
  await waitFor(() => s.acc('codex:s2')?.usage.source === 'app_server', 8000, 's2');
  s.clock.advanceTo(t0 + 2 * SEAT_STAGGER_MS);
  await waitFor(() => s.launcher.appServerSpawns().some((x) => seatOf(x) === 'codex-s3'), 8000, 's3 spawn');
  await waitFor(() => s.ctx.logs.some((l) => /\[codex:s3\] codex app-server poll failed/.test((l as { msg: string }).msg)), 8000, 's3 failure');

  const homes = new Set(s.launcher.appServerSpawns().map(seatOf));
  assert.deepEqual([...homes].sort(), ['codex', 'codex-s2', 'codex-s3'], 'one app-server per seat, each under its own home');
  assert.equal(s.acc(CODEX_ACCOUNT_ID)?.usage.source, 'app_server');
  assert.equal(s.acc('codex:s2')?.usage.source, 'app_server');
  assert.equal(s.acc('codex:s2')?.seat.connected, true);
  const s3 = s.acc('codex:s3') as AccountState;
  assert.equal(s3.usage.windows.length, 0);
  assert.equal(s3.surfaces[0].ready, false);

  // the next polls keep the spacing: main at +300 s, s2 at +310 s
  const next = s.clock.pendingTimes();
  assert.ok(next.includes(t0 + 300_000) && next.includes(t0 + SEAT_STAGGER_MS + 300_000), `spacing kept: ${next.map((x) => x - t0)}`);
});

test('same ChatGPT account in two seats: the later seat shows account.duplicate and no numbers', async (t) => {
  const s = setup({
    mainSeat: true,
    records: [2, 3],
    // main and s2 share one identity; s3 is another account
    launcher: { identity: (spec) => (seatOf(spec) === 'codex-s3' ? { email: 'other@example.test', accountId: 'acct-b' } : { email: 'Same@Example.test', accountId: 'acct-a' }) },
  });
  t.after(() => { s.p.stop(); s.launcher.killAll(); });
  const t0 = s.clock.now();
  await s.p.start();
  s.clock.advanceTo(t0);
  await waitFor(() => s.acc(CODEX_ACCOUNT_ID)?.usage.source === 'app_server', 8000, 'main');
  s.clock.advanceTo(t0 + SEAT_STAGGER_MS);
  await waitFor(() => s.acc('codex:s2')?.seat.connected === true, 8000, 's2');
  s.clock.advanceTo(t0 + 2 * SEAT_STAGGER_MS);
  await waitFor(() => s.acc('codex:s3')?.usage.source === 'app_server', 8000, 's3');

  assert.equal(s.acc(CODEX_ACCOUNT_ID)?.seat.detail, null, 'the earlier seat keeps its numbers');
  const d = s.acc('codex:s2') as AccountState;
  assert.deepEqual(d.seat, { connected: true, detail: 'account.duplicate' });
  assert.equal(d.pending, false);
  assert.deepEqual(d.usage, { windows: [], source: 'none', dataAt: null, stale: false, note: 'account.duplicate' });
  assert.equal(d.plan, null);
  assert.deepEqual(d.surfaces, [{ kind: 'codex_cli', ready: false, detail: 'account.duplicate' }]);
  assert.equal(s.acc('codex:s3')?.seat.detail, null);
  assert.deepEqual(await s.p.receiveHandoff('codex:s2', req(s.dir, null)), { state: 'failed', detail: 'account.duplicate' });
  // nothing identifying is kept in the snapshot or the log
  const dump = JSON.stringify(s.p.accounts()) + JSON.stringify(s.ctx.logs);
  assert.ok(!/example\.test/i.test(dump), 'no email in state or logs');
});

test('hand-over into an added seat: interactive codex CLI in a visible terminal, no approval or sandbox flag', async (t) => {
  const s = setup({ records: [2], launcher: { identity: distinctIdentity } });
  t.after(() => { s.p.stop(); s.launcher.killAll(); });
  const t0 = s.clock.now();
  await s.p.start();
  s.clock.advanceTo(t0 + SEAT_STAGGER_MS);
  await waitFor(() => s.acc('codex:s2')?.surfaces[0].ready === true, 8000, 's2 ready');

  const cwd = join(s.dir, 'פרויקט עם רווח');
  mkdirSync(cwd);
  const r = await s.p.receiveHandoff('codex:s2', req(s.dir, cwd));
  assert.equal(r.state, 'running');
  assert.equal(r.detail, null);
  const term = s.launcher.terminals.at(-1);
  assert.ok(term);
  const spec = term.spec;
  assert.equal(spec.kind, 'terminal');
  assert.equal(spec.file, INSTALL.exe);
  assert.equal(spec.cwd, cwd);
  assert.deepEqual(spec.env, { USERPROFILE: s.dir, SystemRoot: 'C:\\Windows', CODEX_HOME: s.home(2) });
  const prompt = spec.args[0];
  assert.deepEqual(spec.args, [r.prompt, ...WINDOW_ARGS], 'the initial prompt, where the sign-in is kept, and no background server');
  assert.ok(prompt.includes(join(s.dir, 'handoffs', '20261205-t1.md')), 'points at the brief');
  assert.ok(prompt.includes(cwd), 'names the task folder');
  assert.ok(/[\u0590-\u05FF]/.test(prompt) && prompt.includes('\n'), 'Hebrew and newlines kept in one argument');
  assert.ok(!prompt.startsWith('-'), 'cannot be read as a flag');
  assert.ok(!/[\u2013\u2014]/.test(prompt));
  assert.equal(s.launcher.urls.length, 0, 'no deep link');

  await assert.rejects(s.p.removeAccount('codex:s2'), /account\.remove_open/, 'its window is still open');
  term.exit(0);
  assert.deepEqual(s.updates.at(-1), ['t1', 'done', null]);

  assert.equal((await s.p.receiveHandoff('codex:s2', req(s.dir, cwd, 't2'))).state, 'running');
  s.launcher.terminals.at(-1)?.exit(1);
  assert.deepEqual(s.updates.at(-1), ['t2', 'failed', 'transfer.exit_failed'], 'a failing exit reports failed');

  // no folder, or one that is gone: nothing starts, also not in the folder of the briefs
  const before = s.launcher.terminals.length;
  mkdirSync(join(s.dir, 'handoffs'), { recursive: true });
  const file = join(s.dir, 'a file');
  writeFileSync(file, 'x');
  for (const c of [null, '', join(s.dir, 'gone'), 'handoffs', file]) assert.deepEqual(await s.p.receiveHandoff('codex:s2', req(s.dir, c, 't3')), { state: 'failed', detail: 'transfer.no_cwd' }, String(c));
  assert.equal(s.launcher.terminals.length, before);
});

test('the folder of a conversation is asked about in the background, before the look for the program; one on a server that does not answer counts as gone', async (t) => {
  const dir = tempDir('far');
  const clock = new FakeClock();
  const launcher = new FakeLauncher(dir, { identity: distinctIdentity });
  const order: string[] = [];
  const trust: ProgramTrust = Object.assign(async () => { order.push('program'); return true; }, { why: () => null });
  const resolverFs: ResolverFs = { readdir: async () => [], readlink: async () => '', isFile: async (p) => p === INSTALL.exe, readText: async () => `CODEX_CLI_PATH = '${INSTALL.exe}'` };
  mkdirSync(join(dir, 'seats', 'codex-s2'), { recursive: true });
  writeFileSync(join(dir, 'codex-seats.json'), JSON.stringify({ version: 1, seats: [{ id: 's2', createdAt: 1 }] }));
  const p = createCodexProvider({ ...makeCtx(dir, launcher, clock), trust }, { timers: clock, resolverFs, defaultCodexHome: join(dir, 'default-codex-home'), deepLinkSupported: true, folderAnswerMs: 100 });
  t.after(() => { p.stop(); launcher.killAll(); });
  const t0 = clock.now();
  await p.start();
  clock.advanceTo(t0 + SEAT_STAGGER_MS);
  await waitFor(() => p.accounts().find((a) => a.id === 'codex:s2')?.surfaces[0].ready === true, 8000, 's2 ready');

  const work = join(dir, 'work');
  mkdirSync(work);
  const far = '\\\\server.invalid\\codex\\demo-app';
  const { stat } = fs.promises;
  t.mock.method(fs.promises, 'stat', (p: string) => {
    if (p === work || p === far) order.push('folder');
    return p === far ? new Promise(() => {}) : stat(p);
  });
  // a question in the foreground would hold up the bar as well
  for (const name of ['existsSync', 'statSync', 'lstatSync'] as const) {
    const real = fs[name] as (p: string, ...more: unknown[]) => unknown;
    t.mock.method(fs, name, (p: string, ...more: unknown[]) => { assert.notEqual(p, far, name); return real(p, ...more); });
  }

  order.length = 0;
  assert.equal((await p.receiveHandoff('codex:s2', req(dir, work))).state, 'running');
  assert.deepEqual([order, launcher.terminals.length], [['folder', 'program'], 1]);
  assert.deepEqual(await p.receiveHandoff('codex:s2', req(dir, far, 't2')), { state: 'failed', detail: 'transfer.no_cwd' });
  assert.equal(launcher.terminals.length, 1);
  // the Codex app opens all the same: a new conversation there can do without a folder
  order.length = 0;
  const main = await p.receiveHandoff(CODEX_ACCOUNT_ID, req(dir, far, 't3'));
  assert.deepEqual([main.state, new URL(launcher.urls[0]).searchParams.get('path'), order], ['awaiting_user', null, ['program']], 'the question that is still open is not asked again');
});

test('a hand-over that is not wanted any more: called off during the waits, or while the program is checked, it opens nothing', async (t) => {
  let wanted = true;
  const check = Object.assign(async () => true, { hold: async (file: string) => { wanted = false; return { file, release() {} }; } });
  for (const deepLinkSupported of [true, false]) {
    const s = setup({ records: [2], launcher: { identity: distinctIdentity }, provider: { deepLinkSupported }, checked: (l) => checkedLauncher(l, check, 'codex', {}) });
    t.after(() => { s.p.stop(); s.launcher.killAll(); });
    const t0 = s.clock.now();
    await s.p.start();
    s.clock.advanceTo(t0 + SEAT_STAGGER_MS);
    await waitFor(() => s.acc('codex:s2')?.surfaces[0].ready === true, 8000, 's2 ready');
    const opened = (): number => s.launcher.terminals.length + s.launcher.urls.length + s.launcher.specs.filter((x) => x.kind === 'detached').length;
    const off = async (to: string, stillOk: () => boolean): Promise<void> => {
      wanted = true;
      assert.deepEqual([await s.p.receiveHandoff(to, { ...req(s.dir, s.dir), stillOk }), opened()], [{ state: 'failed', detail: null }, 0], to);
    };
    for (const to of ['codex:s2', CODEX_ACCOUNT_ID]) {
      await off(to, () => false);
      assert.equal(wanted, true, `${to}: a program is not checked for nothing`);
    }
    await off('codex:s2', () => wanted); // the program of a window is checked, that of a link is not
    assert.equal(wanted, false);
    // Windows would give the link to another program, so the app itself is opened: that is a step of its own
    let asked = 0;
    s.launcher.openExternal = async () => { throw new Error('link.other_app'); };
    await off(CODEX_ACCOUNT_ID, () => ++asked < (deepLinkSupported ? 2 : 1));
    assert.deepEqual([asked, (s.ctx.logs as Array<{ msg: string }>).filter((l) => l.msg === 'codex hand-off failed')], [deepLinkSupported ? 2 : 1, []]);
  }
});

test('hand-over refusals for added seats: pending seat, unknown seat, wrong method', async (t) => {
  const s = setup({ records: [2], launcher: { loginStatusCode: () => 1 } });
  t.after(() => s.p.stop());
  assert.deepEqual(await s.p.receiveHandoff('codex:s2', req(s.dir, null)), { state: 'failed', detail: 'account.pending_codex' });
  assert.deepEqual(await s.p.receiveHandoff('codex:s7', req(s.dir, null)), { state: 'failed', detail: 'account.pending_codex' });
  assert.deepEqual(await s.p.receiveHandoff('codex:s2', { ...req(s.dir, null), method: 'claude_cli' }), { state: 'failed', detail: 'handoff.method_unsupported' });
  assert.equal(s.launcher.terminals.length, 0);
  await assert.rejects(s.p.openAccount('codex:s2'), /account\.pending_codex/);
});

test('openAccount of a signed-in added seat: its own interactive codex CLI, no prompt', async (t) => {
  const s = setup({ records: [2], launcher: { identity: distinctIdentity } });
  t.after(() => { s.p.stop(); s.launcher.killAll(); });
  const t0 = s.clock.now();
  await s.p.start();
  s.clock.advanceTo(t0 + SEAT_STAGGER_MS);
  await waitFor(() => s.acc('codex:s2')?.pending === false, 8000, 's2');
  await s.p.openAccount('codex:s2');
  const spec = s.launcher.terminals.at(-1)?.spec;
  assert.deepEqual(spec, { kind: 'terminal', file: INSTALL.exe, args: [...WINDOW_ARGS], cwd: s.dir, env: { USERPROFILE: s.dir, SystemRoot: 'C:\\Windows', CODEX_HOME: s.home(2) }, title: `${BRAND.productName} - conversation: Codex 2` });
});

test('connectSeat on an added seat repeats the sign-in for that seat only', async (t) => {
  const s = setup({ records: [2], launcher: { loginStatusCode: () => 1 } });
  t.after(() => s.p.stop());
  await s.p.connectSeat('codex:s2');
  const term = s.launcher.terminals.at(-1);
  assert.deepEqual(term?.spec.args, ['login', ...FILE_STORE]);
  assert.equal(term?.spec.env?.CODEX_HOME, s.home(2));
  await s.p.connectSeat(CODEX_ACCOUNT_ID);
  assert.equal(s.launcher.terminals.at(-1)?.spec.env?.CODEX_HOME, join(s.dir, 'seats', 'codex'));
});

test('removeAccount: stops polling, deletes only that folder with the sign-in in it, drops the record', async (t) => {
  const s = setup({ mainSeat: true, records: [2, 3], launcher: { identity: distinctIdentity } });
  t.after(() => { s.p.stop(); s.launcher.killAll(); });
  const sentinel = join(s.dir, 'seats', 'codex', 'keep.txt');
  writeFileSync(sentinel, 'x');
  writeFileSync(join(s.home(2), 'auth.json'), 'x');
  const t0 = s.clock.now();
  await s.p.start();
  s.clock.advanceTo(t0 + 2 * SEAT_STAGGER_MS);
  await waitFor(() => s.acc('codex:s2')?.pending === false && s.acc('codex:s3')?.pending === false, 8000, 'both connected');

  await assert.rejects(s.p.removeAccount(CODEX_ACCOUNT_ID), /account\.not_removable/);
  await assert.rejects(s.p.removeAccount('codex:s9'), /account\.not_removable/);
  await assert.rejects(s.p.removeAccount('claude:abcd1234'), /account\.not_removable/);

  const started = () => s.launcher.specs.filter((x) => seatOf(x) === 'codex-s2').length;
  const before = started();
  await s.p.removeAccount('codex:s2');
  assert.equal(existsSync(s.home(2)), false, 'seat folder deleted');
  assert.ok(existsSync(s.home(3)) && existsSync(sentinel), 'other seats untouched');
  assert.deepEqual(readRecords(s.dir).seats.map((x: { id: string }) => x.id), ['s3']);
  assert.deepEqual(s.p.accounts().map((a) => a.id), ['codex:main', 'codex:s3']);

  s.clock.advance(3 * 300_000);
  await waitFor(() => s.launcher.appServerSpawns().filter((x) => seatOf(x) === 'codex-s3').length >= 2, 8000, 's3 keeps polling');
  assert.equal(started(), before, 'no codex process for the removed seat');
});

test('disconnectAccount: the main sign-in goes with its folder, the account stays, the added ones and the user\'s folder are untouched', async (t) => {
  const s = setup({ mainSeat: true, records: [2], launcher: { identity: distinctIdentity } });
  t.after(() => { s.p.stop(); s.launcher.killAll(); });
  const main = join(s.dir, 'seats', 'codex');
  const own = join(s.dir, 'default-codex-home');
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, 'keep.txt'), 'x');
  await s.p.start();
  s.clock.advanceTo(s.clock.now() + SEAT_STAGGER_MS);
  await waitFor(() => s.acc(CODEX_ACCOUNT_ID)?.seat.connected === true, 8000, 'connected');
  assert.deepEqual([s.acc(CODEX_ACCOUNT_ID)?.disconnectable, s.acc(CODEX_ACCOUNT_ID)?.removable], [true, false]);
  await assert.rejects(s.p.disconnectAccount!('codex:s2'), /account\.nothing_to_disconnect/, 'an added account is removed instead');

  assert.equal(await s.p.disconnectAccount!(CODEX_ACCOUNT_ID), null);
  assert.deepEqual([existsSync(main), existsSync(s.home(2)), existsSync(join(own, 'keep.txt'))], [false, true, true]);
  const left = s.acc(CODEX_ACCOUNT_ID)!;
  assert.deepEqual([left.seat.connected, left.disconnectable ?? false], [false, false]);
  await assert.rejects(s.p.disconnectAccount!(CODEX_ACCOUNT_ID), /account\.nothing_to_disconnect/);
});

test('without Codex there is no Codex account to connect, and the bar can say why', async (t) => {
  const s = setup({ provider: { install: null } });
  t.after(() => s.p.stop());
  await s.p.start();
  await waitFor(() => s.p.found!() !== 'looking', 8000, 'searched');
  assert.deepEqual([s.p.found!(), s.p.accounts()], ['missing', []]);
});

test('Codex that is there and is not started: refused, or its file cannot be checked right now', async (t) => {
  for (const [why, found] of [['place', 'refused'], ['signature', 'refused'], ['unreadable', 'unreadable']] as const) {
    const dir = tempDir('found');
    const clock = new FakeClock();
    const trust: ProgramTrust = Object.assign(async () => false, { why: (): Refusal => why });
    const resolverFs: ResolverFs = { readdir: async () => [], readlink: async () => '', isFile: async (p) => p === INSTALL.exe, readText: async () => `CODEX_CLI_PATH = '${INSTALL.exe}'` };
    const p = createCodexProvider({ ...makeCtx(dir, new FakeLauncher(dir), clock), trust }, { timers: clock, resolverFs, defaultCodexHome: join(dir, 'default-codex-home') });
    t.after(() => p.stop());
    await p.start();
    await waitFor(() => p.found!() !== 'looking', 8000, 'searched');
    assert.deepEqual([p.found!(), p.accounts().map((a) => a.seat)], [found, [{ connected: false, detail: `codex.refused_${why}` }]]);
  }
});

test('codex login status takes too long: the accounts stay as they are, and say so after three in a row', async (t) => {
  let code: number | null = null;
  const s = setup({ mainSeat: true, records: [2], launcher: { loginStatusCode: () => code, identity: distinctIdentity } });
  t.after(() => { s.p.stop(); s.launcher.killAll(); });
  const both = [[CODEX_ACCOUNT_ID, 'codex'], ['codex:s2', 'codex-s2']] as const;
  const seats = () => both.map(([id]) => s.acc(id)!.seat);
  const asked = () => both.map(([, dir]) => s.launcher.specs.filter((x) => x.args[1] === 'status' && seatOf(x) === dir).length);
  /** `ms` in steps of 5 seconds, with a moment for what each step starts */
  const pass = async (ms: number) => { for (let i = 0; i < ms; i += 5000) { s.clock.advance(5000); await new Promise((r) => setTimeout(r, 5)); } };
  await s.p.start();
  const before = seats();
  await pass(110_000);
  assert.deepEqual([asked(), seats()], [[2, 2], before], 'a minute apart');
  await pass(60_000);
  assert.deepEqual([asked(), seats()], [[3, 3], before.map((x) => ({ ...x, note: 'seat.auth_status_timeout' }))]);
  code = 0;
  await pass(20_000);
  await waitFor(() => seats().every((x) => x.connected), 8000, 'both connected');
  assert.deepEqual(seats(), both.map(() => ({ connected: true, detail: null })));
});

test('removeAccount and disconnectAccount start no program, whether Codex is there or not: with the folder the whole sign-in is gone', async (t) => {
  for (const install of [INSTALL, null]) {
    const s = setup({ mainSeat: true, records: [2], provider: { install }, launcher: { identity: distinctIdentity } });
    t.after(() => { s.p.stop(); s.launcher.killAll(); });
    const main = join(s.dir, 'seats', 'codex');
    for (const home of [main, s.home(2)]) writeFileSync(join(home, 'auth.json'), 'x');
    const t0 = s.clock.now();
    await s.p.start();
    s.clock.advanceTo(t0 + SEAT_STAGGER_MS);
    if (install) await waitFor(() => [CODEX_ACCOUNT_ID, 'codex:s2'].every((id) => s.acc(id)?.seat.connected), 8000, 'both connected');
    await s.p.stop();
    const before = s.launcher.specs.length;
    await s.p.removeAccount('codex:s2');
    await s.p.disconnectAccount!(CODEX_ACCOUNT_ID);
    assert.deepEqual([existsSync(s.home(2)), existsSync(main)], [false, false]);
    assert.deepEqual(s.launcher.specs.slice(before), []);
  }
});

test('every Codex on the folder of an account keeps the sign-in in that folder, and those of MCP servers too', async (t) => {
  assert.deepEqual(FILE_STORE, ['-c', 'cli_auth_credentials_store="file"', '-c', 'mcp_oauth_credentials_store="file"']);
  assert.deepEqual(WINDOW_ARGS, [...FILE_STORE, '-c', 'features.daemon_auto_start=false']);
  const s = setup({ mainSeat: true, records: [2], launcher: { identity: distinctIdentity } });
  t.after(() => { s.p.stop(); s.launcher.killAll(); });
  const t0 = s.clock.now();
  await s.p.start();
  s.clock.advanceTo(t0 + SEAT_STAGGER_MS);
  await waitFor(() => [CODEX_ACCOUNT_ID, 'codex:s2'].every((id) => s.acc(id)?.seat.connected), 8000, 'both connected');
  for (const id of [CODEX_ACCOUNT_ID, 'codex:s2']) await s.p.connectSeat(id);
  await s.p.openAccount('codex:s2');
  const work = join(s.dir, 'work');
  mkdirSync(work);
  assert.equal((await s.p.receiveHandoff('codex:s2', req(s.dir, work))).state, 'running');
  const specs = s.launcher.specs.filter((x) => x.env?.CODEX_HOME);
  assert.deepEqual([specs.length, specs.filter((x) => x.kind === 'terminal').length], [8, 4], 'two checks, two reads, two sign-ins, two windows');
  for (const x of specs) {
    const ends: readonly string[] = x.kind === 'terminal' && x.args[0] !== 'login' ? WINDOW_ARGS : FILE_STORE;
    assert.deepEqual(x.args.slice(-ends.length), [...ends], x.args.join(' '));
  }
});

test('while the sign-in of an account is being deleted, no window starts on it', async (t) => {
  const s = setup({ mainSeat: true, records: [2], launcher: { identity: distinctIdentity } });
  t.after(() => { s.p.stop(); s.launcher.killAll(); });
  const t0 = s.clock.now();
  await s.p.start();
  s.clock.advanceTo(t0 + SEAT_STAGGER_MS);
  await waitFor(() => [CODEX_ACCOUNT_ID, 'codex:s2'].every((id) => s.acc(id)?.seat.connected), 8000, 'both connected');
  const work = join(s.dir, 'work');
  mkdirSync(work);
  // two polls run and do not end: the removal gives them 25 seconds
  const launch = s.launcher.launch.bind(s.launcher);
  let polls = 0;
  s.launcher.launch = (spec) => (spec.kind === 'child' ? (polls++, new Promise(() => {})) : launch(spec));
  s.clock.advance(POLL_MS);
  await waitFor(() => polls === 2, 5000, 'both polls');
  // two sign-ins are on their way already, as far as they get without the disk: their folders are being made
  const late = Promise.allSettled([s.p.connectSeat('codex:s2'), s.p.connectSeat(CODEX_ACCOUNT_ID)]);
  for (let i = 0; i < 50; i++) await null;
  const gone = [s.p.removeAccount('codex:s2'), s.p.disconnectAccount!(CODEX_ACCOUNT_ID)];
  assert.deepEqual((await late).map((x) => x.status === 'rejected' && String(x.reason)), Array(2).fill('Error: account.disconnect_in_use'));
  for (const go of [() => s.p.openAccount('codex:s2'), () => s.p.connectSeat('codex:s2'), () => s.p.connectSeat(CODEX_ACCOUNT_ID)]) await assert.rejects(go(), /^Error: account\.disconnect_in_use$/);
  assert.equal((await s.p.receiveHandoff('codex:s2', req(s.dir, work))).state, 'failed');
  assert.deepEqual([s.launcher.terminals.length, existsSync(s.home(2)), existsSync(join(s.dir, 'seats', 'codex'))], [0, true, true]);
  s.clock.advance(25_000);
  await Promise.all(gone);
  assert.deepEqual([existsSync(s.home(2)), existsSync(join(s.dir, 'seats', 'codex'))], [false, false], 'and no folder is made again');
});

test('an account is removed while a window is about to start on it: the last look before the start counts', async (t) => {
  // the look for the program takes its time: the removal begins, and in the second case also ends, meanwhile
  for (const over of [false, true]) {
    const dir = tempDir('late');
    const clock = new FakeClock();
    const launcher = new FakeLauncher(dir);
    let hold: Promise<void> | null = null;
    const trust: ProgramTrust = Object.assign(async () => { await hold; return true; }, { why: () => null });
    const resolverFs: ResolverFs = { readdir: async () => [], readlink: async () => '', isFile: async (p) => p === INSTALL.exe, readText: async () => `CODEX_CLI_PATH = '${INSTALL.exe}'` };
    const home = join(dir, 'seats', 'codex-s2');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(dir, 'codex-seats.json'), JSON.stringify({ version: 1, seats: [{ id: 's2', createdAt: 1 }] }));
    const p = createCodexProvider({ ...makeCtx(dir, launcher, clock), trust }, { timers: clock, resolverFs, defaultCodexHome: join(dir, 'default-codex-home') });
    t.after(() => p.stop());
    let go = (): void => {};
    hold = new Promise((r) => { go = r; });
    const connecting = p.connectSeat('codex:s2');
    const removal = p.removeAccount('codex:s2');
    if (over) await removal;
    go();
    await assert.rejects(connecting, /^Error: account\.disconnect_in_use$/, String(over));
    await removal;
    assert.deepEqual([launcher.specs, existsSync(home)], [[], false], String(over));
  }
});

test('removeAccount: the folder is checked before anything is ended or deleted', async (t) => {
  for (const how of ['seat is a link', 'default home is a link']) {
    const theirs = join(tempDir('theirs'), '.codex');
    const s = setup({ records: [2], provider: { defaultCodexHome: theirs }, launcher: { loginStatusCode: () => 1 } });
    t.after(() => s.p.stop());
    if (how === 'seat is a link') {
      rmdirSync(s.home(2));
      mkdirSync(theirs);
      symlinkSync(theirs, s.home(2), 'junction');
    } else symlinkSync(s.home(2), theirs, 'junction');
    writeFileSync(join(theirs, 'auth.json'), 'their own sign-in');
    await assert.rejects(s.p.removeAccount('codex:s2'), /account\.folder_refused/, how);
    assert.deepEqual(s.launcher.specs, [], `${how}: nothing is started`);
    assert.equal(readFileSync(join(theirs, 'auth.json'), 'utf8'), 'their own sign-in');
    assert.ok(s.acc('codex:s2'), 'still in the list');
    assert.deepEqual(readRecords(s.dir).seats.length, 1);
  }
});

test('removeAccount: links to a volume that is not there, inside the seat and in the place of ~/.codex, do not stop it', { skip: process.platform !== 'win32' }, async (t) => {
  const volume = '\\\\?\\Volume{bbbbbbbb-1111-4111-8111-000000000002}\\'; // the name is made up
  for (const gone of [volume, `${volume}some\\folder`]) {
    const theirs = join(tempDir('theirs'), '.codex');
    symlinkSync(gone, theirs, 'junction');
    const s = setup({ records: [2], provider: { defaultCodexHome: theirs }, launcher: { loginStatusCode: () => 1 } });
    t.after(() => s.p.stop());
    writeFileSync(join(s.home(2), 'auth.json'), 'x');
    symlinkSync(gone, join(s.home(2), 'link'), 'junction');
    await s.p.removeAccount('codex:s2');
    assert.deepEqual([existsSync(s.home(2)), s.acc('codex:s2'), readRecords(s.dir).seats], [false, undefined, []]);
    assert.deepEqual(readdirSync(dirname(theirs)), ['.codex'], 'the link of the user stays');
  }
});

test('stop: a poll that runs ends by itself and starts nothing new; after two seconds, or at once when the data is removed, it is ended', async () => {
  for (const [how, atOnce] of [['ends', false], ['hangs', false], ['hangs', true]] as const) {
    const s = setup({ mainSeat: true, records: [2] });
    const launch = s.launcher.launch.bind(s.launcher);
    let killed = 0;
    const answers: Array<() => void> = [];
    s.launcher.launch = async (spec) => {
      if (spec.args[0] !== 'login') return launch(spec);
      s.launcher.specs.push(spec);
      return { pid: null, onExit: (cb) => void answers.push(() => cb(0)), kill: () => void killed++ };
    };
    const t0 = s.clock.now();
    await s.p.start();
    s.clock.advanceTo(t0 + SEAT_STAGGER_MS);
    await waitFor(() => answers.length === 2, 5000, 'both seats are asked');
    let stopped = false;
    const stop = s.p.stop(atOnce).then(() => { stopped = true; });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual([stopped, killed], atOnce ? [true, 2] : [false, 0], `${how}, ${atOnce}`);
    if (how === 'ends') for (const a of answers) a();
    else s.clock.advance(QUIT_GRACE_MS);
    await stop;
    assert.equal(killed, how === 'ends' ? 0 : 2);
    s.clock.advance(3 * 300_000);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(s.launcher.specs.map((x) => x.args[0]), ['login', 'login'], 'no app-server after it, no further poll');
  }
});

test('removeAccount: another file is in use = the sign-in is gone all the same, the account is still in the list, and removed the next time', async (t) => {
  // Codex says "signed in" as long as the file is there
  const s = setup({ records: [2], launcher: { identity: distinctIdentity, loginStatusCode: (spec) => (existsSync(join(spec.env?.CODEX_HOME ?? '', 'auth.json')) ? 0 : 1) } });
  t.after(() => { s.p.stop(); s.launcher.killAll(); });
  for (const f of ['auth.json', 'logs.sqlite']) writeFileSync(join(s.home(2), f), 'x');
  const t0 = s.clock.now();
  await s.p.start();
  s.clock.advanceTo(t0 + SEAT_STAGGER_MS);
  await waitFor(() => s.acc('codex:s2')?.seat.connected === true, 8000, 's2');

  const unlink = fs.unlinkSync;
  const inUse = t.mock.method(fs, 'unlinkSync', ((p: string) => {
    if (basename(p) === 'logs.sqlite') throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    unlink(p);
  }) as typeof fs.unlinkSync);
  await assert.rejects(s.p.removeAccount('codex:s2'), /account\.remove_in_use/);
  assert.deepEqual(readdirSync(s.home(2)), ['logs.sqlite']);
  const state = () => { const a = s.acc('codex:s2')!; return [a.seat.connected, a.pending, a.removable, a.usage.windows.length, a.plan]; };
  assert.deepEqual(state(), [false, true, true, 0, null], 'at once');
  s.clock.advance(1);
  await waitFor(() => s.launcher.specs.at(-1)?.args[1] === 'status', 5000, 'Codex is asked again');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(state(), [false, true, true, 0, null], 'and after that');

  inUse.mock.restore();
  await s.p.removeAccount('codex:s2');
  assert.deepEqual([existsSync(s.home(2)), s.acc('codex:s2'), readRecords(s.dir).seats], [false, undefined, []]);
});

test('removeAccount: a window that an earlier run of the app opened counts too, the own sign-in window does not', async (t) => {
  const s = setup({ records: [2], launcher: { loginStatusCode: () => 1 } });
  t.after(() => s.p.stop());
  const asked: unknown[] = [];
  let open = true;
  (s.launcher as { terminalOpenOn?: unknown }).terminalOpenOn = (dir: string, except: unknown) => { asked.push([dir, except]); return open; };
  await assert.rejects(s.p.removeAccount('codex:s2'), /account\.remove_open/);
  assert.deepEqual([s.launcher.specs, asked], [[], [[s.home(2), undefined]]]);
  const launch = s.launcher.launch.bind(s.launcher);
  s.launcher.launch = async (spec) => ({ ...(await launch(spec)), ...(spec.kind === 'terminal' ? { pid: 4711 } : {}) });
  await s.p.connectSeat('codex:s2');
  open = false;
  await s.p.removeAccount('codex:s2');
  assert.deepEqual(asked.at(-1), [s.home(2), 4711]);
  assert.equal(s.launcher.terminals[0].killed, true);
});

test('numbering: smallest free number, a removed number is reused, a leftover folder is skipped', async (t) => {
  const s = setup({ launcher: { loginStatusCode: () => 1 } });
  t.after(() => s.p.stop());
  mkdirSync(join(s.dir, 'seats', 'codex-s3'), { recursive: true }); // leftover folder without a record
  assert.equal(await s.p.addAccount(), 'codex:s2');
  assert.equal(await s.p.addAccount(), 'codex:s4', 's3 folder still exists: never reused for a new seat');
  await s.p.removeAccount('codex:s2');
  assert.equal(await s.p.addAccount(), 'codex:s2', 'folder gone: number free again');
  assert.deepEqual(readRecords(s.dir).seats.map((x: { id: string }) => x.id), ['s2', 's4']);
  assert.ok(existsSync(join(s.dir, 'seats', 'codex-s3')), 'leftover folder is not touched');
});

test('seat folder guard: a link or a file with the name of a seat is refused, links inside are not followed', async () => {
  const dir = tempDir('guard4');
  const outside = tempDir('outside');
  writeFileSync(join(outside, 'precious.txt'), 'keep');
  mkdirSync(join(dir, 'seats'), { recursive: true });
  // a junction named like a seat that points outside
  symlinkSync(outside, join(dir, 'seats', 'codex-s5'), 'junction');
  await assert.rejects(deleteSeatDir(dir, 5), /refusing.*link/);
  assert.ok(existsSync(join(outside, 'precious.txt')), 'link target untouched');
  // a file named like a seat
  writeFileSync(join(dir, 'seats', 'codex-s6'), 'x');
  await assert.rejects(deleteSeatDir(dir, 6), /refusing/);
  await deleteSeatDir(dir, 7); // missing folder: nothing to refuse
  // a real seat folder with a link inside: the link goes, its target stays
  mkdirSync(join(dir, 'seats', 'codex-s8'));
  symlinkSync(outside, join(dir, 'seats', 'codex-s8', 'inner-link'), 'junction');
  await deleteSeatDir(dir, 8);
  assert.equal(existsSync(join(dir, 'seats', 'codex-s8')), false);
  assert.ok(existsSync(join(outside, 'precious.txt')), 'links inside are not followed');
});

test('ids: seatNumberOf and nextSeatNumber', () => {
  assert.equal(seatNumberOf('codex:s2'), 2);
  assert.equal(seatNumberOf('codex:s12'), 12);
  for (const bad of ['codex:main', 'codex:s1', 'codex:s0', 'codex:s02', 'codex:sx', 'claude:s2', 'codex:s2 ']) assert.equal(seatNumberOf(bad), null, bad);
  const dir = tempDir('num');
  assert.equal(nextSeatNumber(dir, []), 2);
  assert.equal(nextSeatNumber(dir, [2, 3, 5]), 4);
});

test('unreadable records file: no added seats, a warning, nothing deleted', async (t) => {
  const dir = tempDir('badrec');
  mkdirSync(join(dir, 'seats', 'codex-s2'), { recursive: true });
  writeFileSync(join(dir, 'codex-seats.json'), '{not json');
  const clock = new FakeClock();
  const ctx = makeCtx(dir, new FakeLauncher(dir), clock);
  const p = createCodexProvider(ctx, { timers: clock, install: INSTALL, defaultCodexHome: join(dir, 'x') });
  t.after(() => p.stop());
  assert.deepEqual(p.accounts().map((a) => a.id), ['codex:main']);
  assert.ok(ctx.logs.some((l) => /records unreadable/.test((l as { msg: string }).msg)));
  assert.ok(existsSync(join(dir, 'seats', 'codex-s2')));
  assert.equal(await p.addAccount(), 'codex:s3', 'the existing folder keeps its number');
});
