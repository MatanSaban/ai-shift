// Adding Claude accounts as new desktop profiles, placeholders, rescan,
// duplicates, numbering. Everything runs on the synthetic fixture under a fresh temp dir that each
// test removes again; the launcher only records.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AccountState, Launcher, ProviderContext } from '../../../src/shared/contract.ts';
import { createClaudeProvider, type ClaudeProviderOptions } from '../../../src/engine/claude/index.ts';
import { seatDirFor } from '../../../src/engine/claude/seats.ts';
import { existingProfileSuffixes, nextAddedId } from '../../../src/engine/claude/added.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { createEngine } from '../../../src/engine/index.ts';
import { buildClaudeFixture, ACC_A, ACC_B, ORG_B } from './fixture.ts';
import { BRAND } from '../../../src/shared/brand.ts';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const ACC_C = 'cccccccc-1111-4111-8111-000000000003';
const ORG_C = 'c0c0c0c0-2222-4222-8222-000000000003';
const TASK_C = '66666666-cccc-4ccc-8ccc-000000000006';
/** the profiles the app adds: this and a number */
const ADDED = BRAND.claudeProfile;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
    await sleep(10);
  }
}

function setup(t: { after(fn: () => void): void }, opts: ClaudeProviderOptions = {}, launcher: Launcher = createRecordingLauncher()) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-r4-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fx = buildClaudeFixture(root, NOW);
  const dataDir = path.join(root, 'shift');
  const ctx: ProviderContext = { dataDir, env: fx.env, now: () => NOW, log: () => {}, launcher, onChange: () => {} };
  const mk = (o: ClaudeProviderOptions = opts) =>
    createClaudeProvider(ctx, { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false }, profileScan: { idleMs: 60_000, pendingMs: 30 }, ...o });
  return { root, fx, dataDir, launcher, mk, p: mk() };
}

/** What the Claude app does on first start + sign-in of a new profile (AI-Shift never does this itself). */
function appCreatesProfile(lad: string, id: string, account: string, org: string, withSession = true): string {
  const dir = path.join(lad, 'Packages', 'Claude_testpub', 'LocalCache', 'Local', `ClaudeProfile-${id}`);
  const sess = path.join(dir, 'claude-code-sessions', account, org);
  fs.mkdirSync(sess, { recursive: true });
  if (withSession) {
    fs.writeFileSync(path.join(sess, `local_${TASK_C}.json`), JSON.stringify({
      recordKind: 'ccd', isArchived: false, sessionId: `local_${TASK_C}`, cliSessionId: TASK_C, title: 'First task in the new profile', cwd: null,
      createdAt: NOW - 60_000, lastActivityAt: NOW - 30_000, lastTurnEdgeAt: NOW - 30_000,
    }));
  }
  return dir;
}

const byId = (list: AccountState[], id: string) => list.find((a) => a.id === id);

test('existing accounts keep ids and default names, origin detected', async (t) => {
  const { p } = setup(t);
  await p.start();
  await p.ready();
  const accs = p.accounts();
  assert.deepEqual(accs.map((a) => [a.id, a.label, a.defaultLabel, a.origin, a.pending, a.removable, a.replaces]), [
    [`claude:${ACC_A.slice(0, 8)}`, 'Claude', 'Claude', 'detected', false, false, undefined],
    [`claude:${ACC_B.slice(0, 8)}`, 'Claude · Second', 'Claude · Second', 'detected', false, false, undefined],
  ]);
  await p.stop();
});

test('addAccount: record, launch through the Launcher, pending placeholder, then the real account with replaces', async (t) => {
  const { p, fx, dataDir, launcher, mk } = setup(t);
  await p.start();
  await p.ready();
  const id = await p.addAccount();
  assert.equal(id, `claude:new-${ADDED}2`);
  // the record is AI-Shift's own file
  const file = JSON.parse(fs.readFileSync(path.join(dataDir, 'claude-added.json'), 'utf8'));
  assert.deepEqual(file, { version: 1, profiles: [{ id: `${ADDED}2`, createdAt: NOW }] });
  // the window: desktop exe + plain --user-data-dir, through the Launcher only
  const rl = launcher as ReturnType<typeof createRecordingLauncher>;
  assert.equal(rl.calls.length, 1);
  assert.equal(rl.calls[0].spec!.kind, 'detached');
  assert.equal(rl.calls[0].spec!.file, fx.desktopExe);
  assert.deepEqual(rl.calls[0].spec!.args, [`--user-data-dir=${path.join(fx.localAppData, `ClaudeProfile-${ADDED}2`)}`]);
  // AI-Shift created no profile folder in either location
  assert.equal(fs.existsSync(path.join(fx.localAppData, `ClaudeProfile-${ADDED}2`)), false);
  assert.equal(fs.existsSync(path.join(fx.localAppData, 'Packages', 'Claude_testpub', 'LocalCache', 'Local', `ClaudeProfile-${ADDED}2`)), false);

  const ph = byId(p.accounts(), id)!;
  assert.deepEqual(
    { label: ph.label, defaultLabel: ph.defaultLabel, origin: ph.origin, pending: ph.pending, removable: ph.removable, health: ph.health, tasks: ph.tasks, seat: ph.seat, usage: ph.usage },
    { label: `Claude · ${ADDED}2`, defaultLabel: `Claude · ${ADDED}2`, origin: 'added', pending: true, removable: true, health: 'unknown', tasks: [], seat: { connected: false, detail: 'account.pending_claude' }, usage: { windows: [], source: 'none', dataAt: null, stale: false, note: 'account.pending_claude' } },
  );
  assert.equal(ph.surfaces.find((s) => s.kind === 'claude_desktop')!.ready, false);
  await assert.rejects(p.connectSeat(id), /account\.pending_claude/);
  await p.openAccount(id); // starts that profile's window again
  assert.deepEqual(rl.calls[1].spec!.args, rl.calls[0].spec!.args);

  // the app creates the profile and the user signs in: the real account replaces the placeholder (5 s cadence = 30 ms here)
  appCreatesProfile(fx.localAppData, `${ADDED}2`, ACC_C, ORG_C);
  const realId = `claude:${ACC_C.slice(0, 8)}`;
  await until(() => !!byId(p.accounts(), realId));
  const real = byId(p.accounts(), realId)!;
  assert.deepEqual([real.origin, real.pending, real.removable, real.replaces, real.defaultLabel], ['added', false, false, id, `Claude · ${ADDED}2`]);
  assert.equal(real.tasks.length, 1);
  assert.equal(byId(p.accounts(), id), undefined, 'the placeholder is gone');
  await assert.rejects(p.removeAccount(realId), /account\.not_removable/);
  await p.stop();
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'claude-added.json'), 'utf8')).profiles[0].account8, ACC_C.slice(0, 8));

  // after a restart: same id, still `added` + replaces (the mapping lives in claude-added.json)
  const p2 = mk();
  await p2.start();
  await p2.ready();
  const again = byId(p2.accounts(), realId)!;
  assert.deepEqual([again.origin, again.replaces, again.pending], ['added', id, false]);
  assert.equal(p2.accounts().filter((a) => a.pending).length, 0);
  await p2.stop();
});

test('a signed-in profile without any Code session yet already counts (its account folder)', async (t) => {
  const { p, fx } = setup(t);
  await p.start();
  await p.ready();
  await p.addAccount();
  appCreatesProfile(fx.localAppData, `${ADDED}2`, ACC_C, ORG_C, false);
  await until(() => !!byId(p.accounts(), `claude:${ACC_C.slice(0, 8)}`));
  assert.equal(byId(p.accounts(), `claude:${ACC_C.slice(0, 8)}`)!.tasks.length, 0);
  await p.stop();
});

test('numbering: smallest AIShift<N> >= 2 free in both folder locations and among records', async (t) => {
  const { p, fx, launcher } = setup(t);
  fs.mkdirSync(path.join(fx.localAppData, `ClaudeProfile-${ADDED}2`), { recursive: true });
  fs.mkdirSync(path.join(fx.localAppData, 'Packages', 'Claude_testpub', 'LocalCache', 'Local', `ClaudeProfile-${ADDED.toLowerCase()}3`), { recursive: true });
  const ex = existingProfileSuffixes(fx.env);
  assert.ok(ex.has('second') && ex.has(`${ADDED.toLowerCase()}2`) && ex.has(`${ADDED.toLowerCase()}3`));
  assert.equal(nextAddedId(new Set(), []), `${ADDED}2`);
  assert.equal(nextAddedId(new Set([`${ADDED.toLowerCase()}2`, `${ADDED.toLowerCase()}4`]), [{ id: `${ADDED}3`, createdAt: 0 }]), `${ADDED}5`);
  await p.start();
  await p.ready();
  assert.equal(await p.addAccount(), `claude:new-${ADDED}4`);
  assert.equal(await p.addAccount(), `claude:new-${ADDED}5`, 'a pending record holds its number');
  assert.deepEqual(p.accounts().filter((a) => a.pending).map((a) => a.id), [`claude:new-${ADDED}4`, `claude:new-${ADDED}5`]);
  assert.equal((launcher as ReturnType<typeof createRecordingLauncher>).calls.length, 2);
  await p.stop();
});

test('addAccount without the desktop app rejects before creating anything; a failed launch rolls back', async (t) => {
  const { p, dataDir, launcher } = setup(t, { desktopExe: null });
  await p.start();
  await p.ready();
  await assert.rejects(p.addAccount(), /account\.claude_app_missing/);
  assert.equal(fs.existsSync(path.join(dataDir, 'claude-added.json')), false);
  assert.equal((launcher as ReturnType<typeof createRecordingLauncher>).calls.length, 0);
  assert.equal(p.accounts().filter((a) => a.pending).length, 0);
  await p.stop();

  const broken: Launcher = { async launch() { throw new Error('spawn failed'); }, async openExternal() {} };
  const s2 = setup(t, {}, broken);
  await s2.p.start();
  await s2.p.ready();
  await assert.rejects(s2.p.addAccount(), /account\.add_failed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s2.dataDir, 'claude-added.json'), 'utf8')).profiles, []);
  assert.equal(s2.p.accounts().filter((a) => a.pending).length, 0);
  await s2.p.stop();
});

test('removeAccount: only the pending record goes, never a profile folder; other ids are not removable', async (t) => {
  const { p, fx, dataDir } = setup(t);
  await p.start();
  await p.ready();
  const id = await p.addAccount();
  // the app already created the folder, but nobody signed in yet
  const folder = path.join(fx.localAppData, 'Packages', 'Claude_testpub', 'LocalCache', 'Local', `ClaudeProfile-${ADDED}2`);
  fs.mkdirSync(path.join(folder, 'Cache'), { recursive: true });
  await assert.rejects(p.removeAccount(`claude:${ACC_A.slice(0, 8)}`), /account\.not_removable/);
  await assert.rejects(p.removeAccount(`claude:new-${ADDED}9`), /account\.not_removable/);
  await p.removeAccount(id);
  assert.equal(byId(p.accounts(), id), undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'claude-added.json'), 'utf8')).profiles, []);
  assert.ok(fs.existsSync(path.join(folder, 'Cache')), 'the profile folder is untouched');
  assert.equal(await p.addAccount(), `claude:new-${ADDED}3`, 'the folder still holds number 2');
  await p.stop();
});

test('disconnectAccount: only the sign-in of that account goes; the account, its conversations and the user\'s Claude folder stay', async (t) => {
  const { p, fx, dataDir } = setup(t);
  const seat = seatDirFor(dataDir, ACC_A);
  const other = seatDirFor(dataDir, ACC_B);
  for (const dir of [seat, other]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sign-in.txt'), 'demo');
  }
  // conversations that a sign-in folder holds itself (its link to the user's folder was never made) are kept
  fs.mkdirSync(path.join(seat, 'projects', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(seat, 'projects', 'demo', 'a.jsonl'), '{}');
  const own = () => fs.readdirSync(fx.homeClaudeDir, { recursive: true }).sort();
  await p.start();
  await p.ready();
  const before = own();
  const [a, b] = [ACC_A, ACC_B].map((x) => `claude:${x.slice(0, 8)}`);
  assert.deepEqual([byId(p.accounts(), a)?.disconnectable, byId(p.accounts(), a)?.removable], [true, false]);
  await assert.rejects(p.disconnectAccount!('claude:none'), /account\.nothing_to_disconnect/);

  assert.equal(await p.disconnectAccount!(a), path.join(seat, 'projects'));
  assert.deepEqual(fs.readdirSync(seat), ['projects'], 'the sign-in is gone');
  assert.ok(fs.existsSync(path.join(seat, 'projects', 'demo', 'a.jsonl')));
  assert.ok(fs.existsSync(path.join(other, 'sign-in.txt')), 'the other sign-in is untouched');
  assert.deepEqual(own(), before);
  const left = byId(p.accounts(), a)!;
  assert.deepEqual([left.seat.connected, left.tasks.length > 0], [false, true]);
  assert.equal(byId(p.accounts(), b)?.disconnectable, true);

  assert.equal(await p.disconnectAccount!(b), null);
  assert.equal(fs.existsSync(other), false);
  await assert.rejects(p.disconnectAccount!(b), /account\.nothing_to_disconnect/);
  await p.stop();
});

test('found: what the first search for the Claude app came to', async (t) => {
  const { p } = setup(t);
  assert.equal(p.found!(), 'looking');
  await p.start();
  await p.ready();
  assert.equal(p.found!(), 'ok');
  await p.stop();

  // the Claude app is there, but it is not started, and there is no account
  for (const [why, found] of [['place', 'refused'], ['signature', 'refused'], ['unreadable', 'unreadable']] as const) {
    const s = setup(t, { profiles: [], trust: Object.assign(async () => false, { why: () => why }) });
    await s.p.start();
    await s.p.ready();
    assert.deepEqual([s.p.found!(), s.p.accounts()], [found, []]);
    await s.p.stop();
  }
});

test('same account in two profiles: the detected profile keeps it, the added one shows account.duplicate, stable', async (t) => {
  const { p, fx } = setup(t);
  await p.start();
  await p.ready();
  const id = await p.addAccount();
  appCreatesProfile(fx.localAppData, `${ADDED}2`, ACC_B, ORG_B); // signed in to the account the second profile already holds
  await until(() => byId(p.accounts(), id)?.seat.detail === 'account.duplicate');
  for (let i = 0; i < 5; i++) {
    await p.refresh();
    const accs = p.accounts();
    const ids = accs.map((a) => a.id);
    assert.equal(new Set(ids).size, ids.length, 'no duplicate ids');
    const b = byId(accs, `claude:${ACC_B.slice(0, 8)}`)!;
    assert.deepEqual([b.origin, b.defaultLabel, b.replaces], ['detected', 'Claude · Second', undefined]);
    const ph = byId(accs, id)!;
    assert.deepEqual([ph.pending, ph.removable, ph.seat.detail, ph.usage.note], [true, true, 'account.duplicate', 'account.duplicate']);
    assert.ok(b.tasks.some((tk) => tk.id === TASK_C), 'the new profile\'s sessions still belong to that account');
  }
  await p.stop();
});

test('rescan: a profile created outside AI-Shift appears without a restart (detected); a vanished one drops out', async (t) => {
  const { p, fx } = setup(t, { profileScan: { idleMs: 30, pendingMs: 30 } });
  await p.start();
  await p.ready();
  assert.equal(p.accounts().length, 2);
  const dir = appCreatesProfile(fx.localAppData, 'Work', ACC_C, ORG_C); // e.g. started by hand with its own --user-data-dir
  const cid = `claude:${ACC_C.slice(0, 8)}`;
  await until(() => !!byId(p.accounts(), cid));
  assert.deepEqual([byId(p.accounts(), cid)!.origin, byId(p.accounts(), cid)!.defaultLabel, byId(p.accounts(), cid)!.removable], ['detected', 'Claude · Work', false]);
  fs.rmSync(dir, { recursive: true, force: true });
  await until(() => !byId(p.accounts(), cid));
  assert.equal(p.accounts().length, 2);
  await p.stop();
});

test('refresh rescans the profiles at once', async (t) => {
  const { p, fx } = setup(t, { profileScan: { idleMs: 3_600_000, pendingMs: 3_600_000 } });
  await p.start();
  await p.ready();
  appCreatesProfile(fx.localAppData, 'Work', ACC_C, ORG_C);
  await p.refresh();
  assert.ok(byId(p.accounts(), `claude:${ACC_C.slice(0, 8)}`));
  await p.stop();
});

test('engine + Claude provider: account.add with a name, the name follows the placeholder to the real account', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-r4e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fx = buildClaudeFixture(root, NOW);
  const dataDir = path.join(root, 'shift');
  const launcher = createRecordingLauncher();
  const engine = createEngine({
    dataDir,
    env: fx.env,
    now: () => NOW,
    launcher,
    tickMs: 20,
    // the pretend Claude app has no signature: past the engine's own check of what may be started (../core/trust.test.ts)
    providers: [{ id: 'claude', create: (ctx) => createClaudeProvider({ ...ctx, launcher }, { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false }, profileScan: { idleMs: 60_000, pendingMs: 30 } }) }],
  });
  await engine.start();
  await engine.dispatch({ type: 'account.add', provider: 'claude', label: '  Laptop  ' });
  let s = engine.getState();
  const ph = byId(s.accounts, `claude:new-${ADDED}2`)!;
  assert.deepEqual([ph.label, ph.defaultLabel, ph.pending], ['Laptop', `Claude · ${ADDED}2`, true]);
  assert.deepEqual(s.settings.accounts[`claude:new-${ADDED}2`], { label: 'Laptop', enabled: true, hidden: false, target: false });
  assert.deepEqual(s.settings.transfer.order, [`claude:new-${ADDED}2`]);
  assert.ok(s.activity.some((a) => a.text === 'activity.account_added' && a.params?.account === 'Laptop'));
  assert.equal(s.notices.filter((n) => n.kind === 'error').length, 0);

  appCreatesProfile(fx.localAppData, `${ADDED}2`, ACC_C, ORG_C);
  const realId = `claude:${ACC_C.slice(0, 8)}`;
  await until(() => !!byId(engine.getState().accounts, realId));
  s = engine.getState();
  assert.equal(byId(s.accounts, realId)!.label, 'Laptop');
  assert.equal(s.settings.accounts[`claude:new-${ADDED}2`], undefined);
  assert.deepEqual(s.settings.accounts[realId], { label: 'Laptop', enabled: true, hidden: false, target: false });
  assert.deepEqual(s.settings.transfer.order, [realId]);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
  assert.deepEqual(onDisk.transfer.order, [realId]);

  // the sign-in terminal of a renamed account carries the user's name
  await engine.dispatch({ type: 'settings.patch', patch: { accounts: { [`claude:${ACC_B.slice(0, 8)}`]: { label: 'Renamed' } } } });
  await engine.dispatch({ type: 'seat.connect', accountId: `claude:${ACC_B.slice(0, 8)}` });
  const term = launcher.calls.find((c) => c.spec?.kind === 'terminal')!;
  assert.match(term.spec!.title ?? '', /Renamed/);
  await engine.stop();
});
