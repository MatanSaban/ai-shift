import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { FILE_STORE } from '../../../src/engine/codex/appServer.ts';
import { LOCAL_ACCOUNT_ID, createCodexProvider } from '../../../src/engine/codex/index.ts';
import type { CodexProviderOptions } from '../../../src/engine/codex/index.ts';
import type { CodexInstall } from '../../../src/engine/codex/binary.ts';
import type { HandoffRequest } from '../../../src/shared/contract.ts';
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

function writeRollout(defaultHome: string, clockNow: number): void {
  const d = join(defaultHome, 'sessions', '2026', '12', '04');
  mkdirSync(d, { recursive: true });
  const line = JSON.stringify({
    timestamp: '2026-12-04T10:15:00.500Z', type: 'event_msg',
    payload: {
      type: 'token_count', info: null,
      rate_limits: {
        limit_id: 'codex', limit_name: null,
        primary: { used_percent: 80, window_minutes: 10080, resets_at: Math.floor(clockNow / 1000) + 86400 },
        secondary: null, credits: null, plan_type: 'plus', rate_limit_reached_type: null,
      },
    },
  });
  const f = join(d, 'rollout-2026-12-04T10-00-00-x.jsonl.zst');
  writeFileSync(f, zstdCompressSync(Buffer.from(line + '\n')));
  utimesSync(f, new Date(clockNow - 1000), new Date(clockNow - 1000));
}

function setup(o: { launcher?: FakeLauncherOptions; provider?: CodexProviderOptions; seat?: boolean; rollout?: boolean } = {}) {
  const dir = tempDir('provider');
  const clock = new FakeClock();
  const launcher = new FakeLauncher(dir, o.launcher);
  const defaultHome = join(dir, 'default-codex-home');
  if (o.rollout) writeRollout(defaultHome, clock.now());
  if (o.seat) mkdirSync(join(dir, 'seats', 'codex'), { recursive: true });
  const ctx = makeCtx(dir, launcher, clock);
  const p = createCodexProvider(ctx, {
    timers: clock,
    install: INSTALL,
    defaultCodexHome: defaultHome,
    deepLinkSupported: true,
    ...o.provider,
  });
  return { dir, clock, launcher, ctx, p, seatHome: join(dir, 'seats', 'codex'), defaultHome };
}

const req = (dir: string, cwd: string | null): HandoffRequest => ({
  transferId: 't1',
  task: { id: 'task1', accountId: 'claude:aaaa', title: 'Fix it', cwd, model: null, permissionMode: null, lastActivityAt: 0, status: 'limit_stopped', limit: null, transfer: null },
  transcriptPath: 'C:\\x\\t.jsonl',
  briefPath: join(dir, 'handoffs', '20261205-t1.md'),
  continuePrompt: 'continue',
  method: 'codex_brief',
  permissionMode: 'inherit',
});

test('not connected: placeholder account, rollout fallback (stale, last_known), nothing spawned', async (t) => {
  const s = setup({ rollout: true });
  t.after(() => s.p.stop());
  await s.p.start();
  s.clock.advanceTo(s.clock.now());
  await waitFor(() => s.p.accounts()[0].usage.source === 'rollout', 5000, 'rollout fallback');
  const a = s.p.accounts()[0];
  assert.equal(a.id, LOCAL_ACCOUNT_ID);
  assert.equal(a.provider, 'codex');
  assert.equal(a.seat.connected, false);
  assert.equal(a.seat.detail, 'usage.needs_seat');
  assert.deepEqual(a.tasks, []);
  assert.equal(a.plan, 'plus');
  assert.equal(a.usage.stale, true);
  assert.equal(a.usage.note, 'usage.last_known');
  assert.equal(a.usage.dataAt, Date.parse('2026-12-04T10:15:00.500Z'));
  assert.deepEqual(a.usage.windows.map((w) => [w.id, w.kind, w.usedPercent]), [['codex:10080', 'weekly', 80]]);
  assert.equal(a.health, 'warn');
  assert.ok(s.ctx.changes > 0, 'onChange fired');
  assert.equal(s.launcher.specs.length, 0, 'no seat home: no codex process at all');
  assert.equal(s.p.transcriptPath('x'), null);
});

test('not connected and no rollout: needs_seat note, unknown health', async (t) => {
  const s = setup();
  t.after(() => s.p.stop());
  await s.p.start();
  s.clock.advanceTo(s.clock.now());
  await waitFor(() => s.ctx.changes > 0);
  const a = s.p.accounts()[0];
  assert.equal(a.usage.source, 'none');
  assert.equal(a.usage.note, 'usage.needs_seat');
  assert.equal(a.health, 'unknown');
  assert.deepEqual(a.surfaces, [
    { kind: 'codex_app', ready: true, detail: null },
    { kind: 'codex_cli', ready: false, detail: 'usage.needs_seat' },
  ]);
});

test('connected seat: live app-server numbers, account id from the server, per-model buckets', async (t) => {
  const s = setup({ seat: true, rollout: true });
  t.after(() => { s.p.stop(); s.launcher.killAll(); });
  await s.p.start();
  s.clock.advanceTo(s.clock.now());
  await waitFor(() => s.p.accounts()[0].usage.source === 'app_server', 8000, 'app-server data');
  const a = s.p.accounts()[0];
  assert.equal(a.id, 'codex:main', 'the id stays the same after the seat connects (no re-keying)');
  assert.equal(a.seat.connected, true);
  assert.equal(a.seat.detail, null);
  assert.equal(a.plan, 'pro');
  assert.equal(a.usage.stale, false);
  assert.equal(a.usage.note, null);
  assert.deepEqual(a.usage.windows.map((w) => [w.id, w.kind, w.model, w.usedPercent]), [
    ['codex:10080', 'weekly', null, 42],
    ['codex:codex_second:300', 'other', 'GPT-5.3-Codex-Spark', 10],
    ['codex:codex_second:10080', 'weekly_model', 'GPT-5.3-Codex-Spark', 20],
  ]);
  assert.equal(a.health, 'ok');
  assert.equal(a.surfaces[1].ready, true);
  for (const spec of s.launcher.specs) assert.equal(spec.env?.CODEX_HOME, s.seatHome, 'every codex process runs under the seat home');
  for (const spec of s.launcher.specs) assert.deepEqual(Object.keys(spec.env ?? {}).filter((k) => k.startsWith('CODEX_')), ['CODEX_HOME'], 'and keeps its databases there');
  // after 3 missed polls the numbers turn stale
  await s.p.stop();
  s.clock.t += 3 * 300_000 + 1; // STALE_AFTER = 3 polls of 300 s
  await s.p.refresh();
  assert.equal(s.p.accounts()[0].usage.stale, true);
});

test('connectSeat: visible terminal running the official login under the seat home', async (t) => {
  const s = setup();
  t.after(() => s.p.stop());
  await s.p.start();
  await s.p.connectSeat(LOCAL_ACCOUNT_ID);
  assert.ok(existsSync(s.seatHome), 'seat home created inside the data dir');
  const spec = s.launcher.specs.find((x) => x.kind === 'terminal');
  assert.deepEqual(spec, {
    kind: 'terminal',
    file: INSTALL.exe,
    args: ['login', ...FILE_STORE],
    cwd: s.seatHome,
    env: { USERPROFILE: s.dir, SystemRoot: 'C:\\Windows', CODEX_HOME: s.seatHome },
    title: `${BRAND.productName} - sign in: Codex`,
  });
});

test('handoff with deep-link support: pre-filled new thread, the user sends it', async (t) => {
  const s = setup();
  t.after(() => s.p.stop());
  const cwd = join(s.dir, 'project');
  mkdirSync(cwd);
  const r = await s.p.receiveHandoff(LOCAL_ACCOUNT_ID, req(s.dir, cwd));
  assert.equal(r.state, 'awaiting_user');
  assert.equal(r.detail, 'handoff.codex_prefilled');
  assert.ok(r.prompt?.includes(join(s.dir, 'handoffs', '20261205-t1.md')), 'prompt also returned for the copy button');
  assert.equal(s.launcher.urls.length, 1);
  const u = new URL(s.launcher.urls[0]);
  assert.equal(`${u.protocol}//${u.host}${u.pathname}`, 'codex://threads/new');
  const prompt = u.searchParams.get('prompt') ?? '';
  assert.ok(prompt.includes(join(s.dir, 'handoffs', '20261205-t1.md')), 'prompt points at the brief');
  assert.ok(prompt.includes(cwd), 'prompt names the task folder');
  assert.ok(!/[\u2013\u2014]/.test(prompt), 'no en/em dashes');
  assert.equal(u.searchParams.get('path'), cwd);
  assert.equal(s.launcher.specs.length, 0, 'nothing launched besides the link');
});

test('handoff link carries mode=work for STEPS_PROSE, mode=codex otherwise; one content-free log line', async (t) => {
  const cases: Array<[string | null, string, string | null]> = [
    ['conversationDetailMode = "STEPS_PROSE"\n', 'work', 'STEPS_PROSE'],
    ['conversationDetailMode = "STEPS_COMMANDS"\n', 'codex', 'STEPS_COMMANDS'],
    ['conversationDetailMode = "STEPS_EXECUTION"\n', 'codex', 'STEPS_EXECUTION'],
    ['model = "gpt"\n', 'codex', null],
    [null, 'codex', null], // no config.toml at all
  ];
  for (const [config, want, detail] of cases) {
    const s = setup();
    t.after(() => s.p.stop());
    mkdirSync(s.defaultHome, { recursive: true });
    if (config !== null) writeFileSync(join(s.defaultHome, 'config.toml'), config);
    writeFileSync(join(s.defaultHome, '.codex-global-state.json'), JSON.stringify({ 'electron-persisted-atom-state': { 'home-composer-mode-v1': 'chat' } }));
    const cwd = join(s.dir, 'project');
    mkdirSync(cwd);
    const r = await s.p.receiveHandoff(LOCAL_ACCOUNT_ID, req(s.dir, cwd));
    assert.equal(r.detail, 'handoff.codex_prefilled');
    const u = new URL(s.launcher.urls[0]);
    assert.deepEqual(u.searchParams.getAll('mode'), [want], `config ${JSON.stringify(config)}`);
    const line = (s.ctx.logs as Array<{ msg: string; data: unknown }>).filter((l) => l.msg === 'codex hand-off link');
    assert.equal(line.length, 1);
    assert.deepEqual(line[0].data, {
      mode: want, modeSupported: true, detail, homeModeBefore: 'chat', path: true, promptChars: (u.searchParams.get('prompt') ?? '').length,
    });
  }
});

test('handoff link without mode support: no mode parameter at all', async (t) => {
  const s = setup({ provider: { deepLinkModeSupported: false } });
  t.after(() => s.p.stop());
  mkdirSync(s.defaultHome, { recursive: true });
  writeFileSync(join(s.defaultHome, 'config.toml'), 'conversationDetailMode = "STEPS_PROSE"\n');
  const r = await s.p.receiveHandoff(LOCAL_ACCOUNT_ID, req(s.dir, null));
  assert.equal(r.detail, 'handoff.codex_prefilled');
  const u = new URL(s.launcher.urls[0]);
  assert.equal(u.searchParams.has('mode'), false);
  assert.equal(u.searchParams.has('path'), false);
  const line = (s.ctx.logs as Array<{ msg: string; data: Record<string, unknown> }>).find((l) => l.msg === 'codex hand-off link');
  assert.deepEqual(
    { mode: line?.data.mode, modeSupported: line?.data.modeSupported, homeModeBefore: line?.data.homeModeBefore, path: line?.data.path },
    { mode: null, modeSupported: false, homeModeBefore: null, path: false },
  );
});

test('handoff without deep-link support: opens the app, prompt goes to the copy button', async (t) => {
  const s = setup({ provider: { deepLinkSupported: false } });
  t.after(() => s.p.stop());
  const r = await s.p.receiveHandoff(LOCAL_ACCOUNT_ID, req(s.dir, 'C:\\does\\not\\exist'));
  assert.equal(r.state, 'awaiting_user');
  assert.equal(r.detail, 'transfer.awaiting_codex', 'detail is an i18n key');
  assert.ok(r.prompt?.includes('20261205-t1.md'));
  assert.ok(!r.prompt?.includes('C:\\does\\not\\exist'), 'missing folder is left out');
  assert.deepEqual(s.launcher.specs, [{ kind: 'detached', file: 'C:\\Windows\\explorer.exe', args: ['shell:AppsFolder\\OpenAI.Codex_2p2nqsd0c76g0!App'], title: 'Codex' }]);
  assert.equal(s.launcher.urls.length, 0);
});

test('handoff when another program gets the codex: links: only the app itself is opened, the prompt goes to the copy button', async (t) => {
  const s = setup();
  t.after(() => s.p.stop());
  const cwd = join(s.dir, 'project');
  mkdirSync(cwd);
  let asked = 0;
  s.launcher.openExternal = async () => { asked++; throw new Error('link.other_app'); }; // what src/main/launcher.ts answers then
  const r = await s.p.receiveHandoff(LOCAL_ACCOUNT_ID, req(s.dir, cwd));
  assert.equal(asked, 1);
  assert.deepEqual([r.state, r.detail], ['awaiting_user', 'transfer.awaiting_codex']);
  assert.ok(r.prompt?.includes('20261205-t1.md'));
  assert.deepEqual(s.launcher.specs, [{ kind: 'detached', file: 'C:\\Windows\\explorer.exe', args: ['shell:AppsFolder\\OpenAI.Codex_2p2nqsd0c76g0!App'], title: 'Codex' }], 'neither the prompt nor the folder leaves AI-Shift');
  // any other trouble with the link is a failed move, as before
  s.launcher.openExternal = async () => { throw new Error('no answer'); };
  assert.deepEqual(await s.p.receiveHandoff(LOCAL_ACCOUNT_ID, req(s.dir, cwd)), { state: 'failed', detail: 'handoff.failed' });
});

test('handoff refusals: wrong method, no brief, not installed', async (t) => {
  const s = setup();
  t.after(() => s.p.stop());
  assert.deepEqual(await s.p.receiveHandoff('x', { ...req(s.dir, null), method: 'claude_cli' }), { state: 'failed', detail: 'handoff.method_unsupported' });
  assert.deepEqual(await s.p.receiveHandoff('x', { ...req(s.dir, null), briefPath: null }), { state: 'failed', detail: 'handoff.no_brief' });
  const n = setup({ provider: { install: null } });
  t.after(() => n.p.stop());
  assert.deepEqual(await n.p.receiveHandoff('x', req(n.dir, null)), { state: 'failed', detail: 'codex.not_installed' });
  await n.p.start();
  assert.deepEqual([n.p.accounts(), n.p.found!()], [[], 'missing'], 'no Codex on this PC: no Codex account');
  await assert.rejects(n.p.connectSeat(LOCAL_ACCOUNT_ID), /codex.not_installed/);
});

test('openAccount starts the desktop app; its surface is ready with no detail', async (t) => {
  const s = setup();
  t.after(() => s.p.stop());
  await s.p.start();
  assert.deepEqual(s.p.accounts()[0].surfaces[0], { kind: 'codex_app', ready: true, detail: null });
  await s.p.openAccount(LOCAL_ACCOUNT_ID);
  assert.equal(s.launcher.specs[0].file, 'C:\\Windows\\explorer.exe');
});

test('refuses to run codex when the seat home would be the default home', async (t) => {
  const dir = tempDir('guard');
  const clock = new FakeClock();
  const launcher = new FakeLauncher(dir);
  const ctx = makeCtx(dir, launcher, clock);
  const p = createCodexProvider(ctx, { timers: clock, install: INSTALL, defaultCodexHome: join(dir, 'seats', 'codex') });
  t.after(() => p.stop());
  await assert.rejects(p.connectSeat(LOCAL_ACCOUNT_ID), /account\.folder_refused/);
  assert.match(JSON.stringify(ctx.logs), /user's own Claude or Codex folder|contains the user's own folders/);
  assert.deepEqual([launcher.specs.length, existsSync(join(dir, 'seats'))], [0, false]);
});

test('no sign-in, poll or resume on a seat home that is a link, or that a link of the user leads to', async (t) => {
  for (const how of ['seat is a link', 'default home is a link']) {
    const dir = tempDir('guard');
    const theirs = join(tempDir('theirs'), '.codex');
    const seat = join(dir, 'seats', 'codex');
    mkdirSync(join(dir, 'seats'));
    if (how === 'seat is a link') {
      mkdirSync(theirs);
      symlinkSync(theirs, seat, 'junction');
    } else {
      mkdirSync(seat);
      symlinkSync(seat, theirs, 'junction');
    }
    const clock = new FakeClock();
    const launcher = new FakeLauncher(dir);
    const ctx = makeCtx(dir, launcher, clock);
    const p = createCodexProvider(ctx, { timers: clock, install: INSTALL, defaultCodexHome: theirs });
    t.after(() => p.stop());
    await p.start();
    clock.advance(1);
    await waitFor(() => JSON.stringify(ctx.logs).includes('poll failed'), 5000, 'the first poll');
    await assert.rejects(p.connectSeat(LOCAL_ACCOUNT_ID), /account\.folder_refused/, how);
    assert.deepEqual(launcher.specs, [], how);
    assert.deepEqual(readdirSync(theirs), [], how);
  }
});
