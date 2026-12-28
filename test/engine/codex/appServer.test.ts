import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_SERVER_ARGS, AppServerMonitor, FILE_STORE, LOGIN_STATUS_TIMEOUT_MS, NOT_CONNECTED_RECHECK_MS, ON_DEMAND_MIN_MS, POLL_MS } from '../../../src/engine/codex/appServer.ts';
import type { AppServerMode } from '../../../src/engine/codex/appServer.ts';
import { RpcSession } from '../../../src/engine/codex/rpc.ts';
import { FakeClock, FakeLauncher, tempDir, waitFor } from './helpers.ts';
import type { FakeLauncherOptions } from './helpers.ts';

const EXE = 'C:\\fake\\OpenAI.Codex_1.0.0.0_x64__abc\\app\\resources\\codex.exe';

function setup(opts: FakeLauncherOptions & { mode?: AppServerMode; seat?: boolean; checkHome?: () => void } = {}) {
  const dir = tempDir('monitor');
  const seatHome = join(dir, 'seats', 'codex');
  if (opts.seat !== false) mkdirSync(seatHome, { recursive: true });
  const clock = new FakeClock();
  const launcher = new FakeLauncher(dir, opts);
  let updates = 0;
  const m = new AppServerMonitor({
    launcher,
    seatHome,
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: 'must-not-pass', ANTHROPIC_BASE_URL: 'x', CODEX_HOME: 'C:\\wrong-home' },
    checkHome: () => opts.checkHome?.(),
    getExe: async () => EXE,
    onLaunchFailure: () => {},
    now: clock.now,
    timers: clock,
    log: () => {},
    onUpdate: () => {
      updates++;
    },
    mode: opts.mode ?? 'per_poll',
  });
  const t0 = clock.now();
  /** Fire due timers up to `t` and wait until the poll they started has finished. */
  const runTo = async (t: number): Promise<void> => {
    const before = m.pollCount;
    clock.advanceTo(t);
    if (m.pollCount > before || m.running) await m.idle();
  };
  return { dir, seatHome, clock, launcher, m, t0, runTo, updates: () => updates };
}

test('handshake, full read, and the exact methods sent (per-poll child is gone after the read)', async (t) => {
  const s = setup();
  t.after(() => { s.m.stop(); s.launcher.killAll(); });
  s.m.start();
  await s.runTo(s.t0);
  assert.equal(s.m.seat, 'connected');
  assert.equal(s.m.lastError, null);
  assert.equal(s.m.account?.key, 'cccc3333');
  assert.equal(s.m.account?.planType, 'pro');
  assert.equal((s.m.rateLimits as { rateLimits: { primary: { usedPercent: number } } }).rateLimits.primary.usedPercent, 42);
  assert.equal(s.m.lastReadAt, s.t0);
  assert.deepEqual(s.launcher.received().map((r) => r.method), ['initialize', 'initialized', 'account/read', 'account/rateLimits/read']);
  // login status ran first, then exactly one app-server; both under the seat home
  assert.deepEqual(s.launcher.specs.map((x) => x.args.slice(0, 2)), [['login', 'status'], ['-s', 'read-only']]);
  const spec = s.launcher.appServerSpawns()[0];
  assert.equal(spec.kind, 'child');
  assert.equal(spec.file, EXE);
  assert.deepEqual(spec.args, [...APP_SERVER_ARGS, ...FILE_STORE]);
  assert.equal(spec.env?.CODEX_HOME, s.seatHome);
  assert.equal(spec.env?.PATH, process.env.PATH, 'complete environment, not additions');
  assert.ok(!Object.keys(spec.env ?? {}).some((k) => /^(CLAUDE|ANTHROPIC_)/i.test(k)), 'session variables dropped');
  assert.equal(spec.cwd, s.seatHome);
  assert.ok(!spec.args.some((a) => /bypass|dangerously|full-access|approve-for-me/i.test(a)));
  await waitFor(() => s.launcher.liveChildren() === 0, 5000, 'child killed');
  assert.equal(s.clock.nextAt(), s.t0 + POLL_MS);
});

test('what the hidden server does not need is switched off in the settings: a Codex that does not know one of the names still starts', () => {
  const off = ['plugins', 'plugin_discovery_prefetch', 'remote_plugin', 'in_app_updates', 'apps', 'daemon_auto_start'];
  assert.deepEqual(APP_SERVER_ARGS.slice(-2 * off.length), off.flatMap((name) => ['-c', `features.${name}=false`]));
  assert.deepEqual(APP_SERVER_ARGS.filter((a) => /^--(?:dis|en)able/.test(a)), [], 'behind these an unknown name ends it');
});

test('poll pacing: scheduled every 300 s, an explicit refresh at most 60 s after the previous poll', async (t) => {
  const s = setup();
  t.after(() => { s.m.stop(); s.launcher.killAll(); });
  s.m.start();
  await s.runTo(s.t0);
  assert.equal(s.m.pollCount, 1);
  assert.deepEqual(s.clock.pendingTimes(), [s.t0 + POLL_MS]);
  assert.equal(POLL_MS, 300_000);
  s.clock.advance(10_000);
  await s.m.refresh();
  await s.m.refresh(true);
  assert.equal(s.m.pollCount, 1, 'refresh inside the 60 s window does not poll');
  assert.deepEqual(s.clock.pendingTimes(), [s.t0 + ON_DEMAND_MIN_MS], 'it waits for the on-demand slot');
  await s.runTo(s.t0 + ON_DEMAND_MIN_MS - 1);
  assert.equal(s.m.pollCount, 1);
  await s.runTo(s.t0 + ON_DEMAND_MIN_MS);
  assert.equal(s.m.pollCount, 2);
  assert.equal(s.launcher.appServerSpawns().length, 2);
  assert.equal(s.launcher.specs.filter((x) => x.args[0] === 'login').length, 1, 'login status is not repeated once connected');
  // the next scheduled poll is POLL_MS after the previous one
  const p2 = s.t0 + ON_DEMAND_MIN_MS;
  assert.deepEqual(s.clock.pendingTimes(), [p2 + POLL_MS]);
  await s.runTo(p2 + POLL_MS);
  assert.equal(s.m.pollCount, 3);
  // once 60 s have passed, refresh() polls right away (and replaces the pending timer)
  s.clock.t = p2 + POLL_MS + ON_DEMAND_MIN_MS + 1;
  await s.m.refresh();
  assert.equal(s.m.pollCount, 4);
  assert.deepEqual(s.clock.pendingTimes(), [s.clock.t + POLL_MS]);
  // stopped monitor: refresh does nothing
  s.m.stop();
  await s.m.refresh();
  assert.equal(s.m.pollCount, 4);
  assert.equal(s.clock.nextAt(), null);
});

test('a sign-in that ends just after a poll has asked "signed in?" is seen by the next allowed poll, not 5 minutes later', async (t) => {
  for (const allowedAt of ['now', 'later']) {
    let signedIn = false;
    const s = setup({ loginStatusCode: () => (signedIn ? 0 : 1) });
    t.after(() => { s.m.stop(); s.launcher.killAll(); });
    // the first answer, "not signed in", is on its way while the sign-in ends
    let arrive: (() => void) | null = null;
    const launch = s.launcher.launch.bind(s.launcher);
    s.launcher.launch = async (spec) => {
      const h = await launch(spec);
      if (arrive) return h;
      return { ...h, onExit: (cb) => h.onExit((code) => { arrive = () => cb(code); }) };
    };
    s.m.start();
    s.clock.advanceTo(s.t0);
    await waitFor(() => arrive !== null, 5000, 'the first answer');
    if (allowedAt === 'now') s.clock.advance(ON_DEMAND_MIN_MS);
    signedIn = true;
    await s.m.refresh(true); // the sign-in terminal has closed
    arrive!();
    await waitFor(() => s.m.seat !== 'unknown', 5000, 'the end of the first poll');
    if (allowedAt === 'later') {
      await s.m.idle();
      assert.equal(s.clock.nextAt(), s.t0 + ON_DEMAND_MIN_MS);
      await s.runTo(s.t0 + ON_DEMAND_MIN_MS);
    }
    await s.m.idle();
    assert.deepEqual([s.m.seat, s.m.pollCount, s.m.lastReadAt], ['connected', 2, s.t0 + ON_DEMAND_MIN_MS]);
    assert.equal(s.clock.nextAt(), s.t0 + ON_DEMAND_MIN_MS + POLL_MS, 'and then back to the normal pace');
  }
});

test('what the app-server says about its account during a poll does not start another poll', async (t) => {
  const s = setup({ scenario: () => 'unauth_updated' });
  t.after(() => { s.m.stop(); s.launcher.killAll(); });
  s.m.start();
  await s.runTo(s.t0);
  assert.equal(s.m.seat, 'not_connected');
  assert.equal(s.clock.nextAt(), s.t0 + NOT_CONNECTED_RECHECK_MS);
});

test('nothing runs on a seat home that is refused, and it is asked every time', async (t) => {
  let refuse = false;
  const s = setup({ checkHome: () => { if (refuse) throw new Error('refused'); } });
  t.after(() => { s.m.stop(); s.launcher.killAll(); });
  s.m.start();
  await s.runTo(s.t0);
  const before = s.launcher.specs.length;
  refuse = true;
  await s.runTo(s.t0 + POLL_MS);
  assert.deepEqual([s.m.pollCount, s.m.lastError, s.launcher.specs.length], [2, 'refused', before]);
});

test('unauthenticated seat (real wire shape): account null, no rate-limit read, slow recheck', async (t) => {
  const s = setup({ scenario: () => 'unauth', loginStatusCode: () => 0 });
  t.after(() => { s.m.stop(); s.launcher.killAll(); });
  s.m.start();
  await s.runTo(s.t0);
  assert.equal(s.m.seat, 'not_connected');
  assert.equal(s.m.account, null);
  assert.equal(s.m.rateLimits, null);
  assert.deepEqual(s.launcher.received().map((r) => r.method), ['initialize', 'initialized', 'account/read']);
  assert.equal(s.clock.nextAt(), s.t0 + NOT_CONNECTED_RECHECK_MS);
});

test('rate-limit read refused with "authentication required" marks the seat not connected', async (t) => {
  const s = setup({ scenario: () => 'unauth_rl' });
  t.after(() => { s.m.stop(); s.launcher.killAll(); });
  s.m.start();
  await s.runTo(s.t0);
  assert.equal(s.m.seat, 'not_connected');
  assert.match(s.m.lastError ?? '', /rateLimits\/read with error -32600/, 'without the words of the server');
});

test('login status says not signed in: no app-server is started; missing seat home: nothing is started', async (t) => {
  const s = setup({ loginStatusCode: () => 1 });
  t.after(() => { s.m.stop(); s.launcher.killAll(); });
  s.m.start();
  await s.runTo(s.t0);
  assert.equal(s.m.seat, 'not_connected');
  assert.equal(s.launcher.appServerSpawns().length, 0);
  assert.equal(s.clock.nextAt(), s.t0 + NOT_CONNECTED_RECHECK_MS);

  const s2 = setup({ seat: false });
  t.after(() => { s2.m.stop(); });
  s2.m.start();
  await s2.runTo(s2.t0);
  assert.equal(s2.m.seat, 'missing');
  assert.equal(s2.launcher.specs.length, 0);
});

test('login status that takes too long says nothing: the status stays, and it is asked again after a minute until it answers', async (t) => {
  for (const before of ['unknown', 'not_connected'] as const) {
    let code: number | null = before === 'unknown' ? null : 1;
    const s = setup({ loginStatusCode: () => code });
    t.after(() => { s.m.stop(); s.launcher.killAll(); });
    s.m.start();
    let at = s.t0;
    if (code !== null) {
      await s.runTo(at);
      code = null;
      at += NOT_CONNECTED_RECHECK_MS;
    }
    for (const n of [1, 2, 3, 4]) {
      const asked = s.launcher.specs.length;
      s.clock.advanceTo(at);
      await waitFor(() => s.launcher.specs.length === asked + 1, 5000, 'login status');
      await new Promise((r) => setTimeout(r, 5));
      s.clock.advance(LOGIN_STATUS_TIMEOUT_MS);
      await s.m.idle();
      assert.deepEqual([s.m.seat, s.m.late, s.clock.nextAt()], [before, n, at + ON_DEMAND_MIN_MS]);
      at += ON_DEMAND_MIN_MS;
    }
    assert.equal(s.launcher.appServerSpawns().length, 0);
    code = 0;
    await s.runTo(at);
    assert.deepEqual([s.m.seat, s.m.late, s.clock.nextAt()], ['connected', 0, at + POLL_MS]);
  }
});

test('a child that dies mid-poll: error backoff 5, 10, 15 min (cap)', async (t) => {
  const s = setup({ scenario: () => 'die_on_account_read' });
  t.after(() => { s.m.stop(); s.launcher.killAll(); });
  s.m.start();
  const gaps: number[] = [];
  let at = s.t0;
  for (let i = 0; i < 6; i++) {
    await s.runTo(at);
    assert.equal(s.m.consecutiveFailures, i + 1);
    const next = s.clock.nextAt() as number;
    gaps.push(next - at);
    at = next;
  }
  assert.deepEqual(gaps, [300_000, 600_000, 900_000, 900_000, 900_000, 900_000]);
  assert.match(s.m.lastError ?? '', /exited/);
});

test('persistent mode: a dying child is restarted with a capped backoff, never faster than the poll pace', async (t) => {
  const s = setup({ mode: 'persistent', scenario: () => 'die_after_read' });
  t.after(() => { s.m.stop(); s.launcher.killAll(); });
  s.m.start();
  const gaps: number[] = [];
  let at = s.t0;
  for (let i = 0; i < 7; i++) {
    await s.runTo(at);
    assert.equal(s.m.lastError, null, 'the read itself succeeds');
    const deaths = s.m.deaths;
    await waitFor(() => s.m.deaths === deaths + 1, 5000, 'child death');
    const next = s.clock.nextAt() as number;
    gaps.push(next - at);
    at = next;
  }
  // restart backoff 15 s ... 5 min (cap); the 300 s poll pace dominates
  assert.deepEqual(gaps, [300_000, 300_000, 300_000, 300_000, 300_000, 300_000, 300_000]);
  assert.equal(s.launcher.appServerSpawns().length, 7);
});

test('persistent mode: a sparse account/rateLimits/updated is merged into the last full read', async (t) => {
  const s = setup({ mode: 'persistent', pushUpdate: true });
  t.after(() => { s.m.stop(); s.launcher.killAll(); });
  s.m.start();
  await s.runTo(s.t0);
  s.clock.advance(5_000);
  const rl = () => s.m.rateLimits as { rateLimits: { primary: { usedPercent: number; windowDurationMins: number; resetsAt: number } }; rateLimitsByLimitId: Record<string, { primary: { usedPercent: number } }> };
  await waitFor(() => rl().rateLimits.primary.usedPercent === 91, 5000, 'merged update');
  assert.equal(rl().rateLimits.primary.windowDurationMins, 10080);
  assert.equal(rl().rateLimits.primary.resetsAt, 1796900000);
  assert.equal(rl().rateLimitsByLimitId.codex.primary.usedPercent, 91);
  assert.equal(rl().rateLimitsByLimitId.codex_second.primary.usedPercent, 10);
  assert.equal(s.m.lastReadAt, s.t0 + 5_000);
  assert.equal(s.launcher.liveChildren(), 1, 'persistent child stays up');
  s.m.stop();
  await waitFor(() => s.launcher.liveChildren() === 0, 5000, 'stop() kills the child');
  assert.equal(s.clock.nextAt(), null, 'no timers after stop');
});

test('RpcSession refuses any method outside the read-only allow-list', async () => {
  const handle = { pid: 1, onExit: () => {}, kill: () => {}, write: () => {}, onStdout: () => {} };
  const clock = new FakeClock();
  const s = new RpcSession(handle, clock, () => {});
  await assert.rejects(s.request('thread/start', {}, 1000), /not allowed/);
  await assert.rejects(s.request('turn/start', {}, 1000), /not allowed/);
  assert.throws(() => s.notify('account/logout', {}), /not allowed/);
});

test('the reset-credit method does not appear anywhere in the Codex provider source', () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'src', 'engine', 'codex');
  for (const f of readdirSync(src)) {
    const text = readFileSync(join(src, f), 'utf8');
    assert.ok(!/rateLimitResetCredit/i.test(text), `${f} mentions the reset-credit method`);
    assert.ok(!/auth\.json/.test(text.replace(/\/\/.*$/gm, '')), `${f} references auth.json in code`);
  }
});
