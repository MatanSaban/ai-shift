// A Codex conversation: what counts as still writing after a limit, and how it is opened (its own folder or not at all;
// a link only while Windows gives it to the Codex app).
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { POLL_MS, WINDOW_ARGS } from '../../../src/engine/codex/appServer.ts';
import { createCodexProvider } from '../../../src/engine/codex/index.ts';
import type { CodexInstall } from '../../../src/engine/codex/binary.ts';
import { FakeClock, FakeLauncher, makeCtx, tempDir, waitFor } from './helpers.ts';

const ID = '00000000-0000-4000-8000-000000000001';
const T0 = Date.parse('2030-01-07T10:00:00Z');
const iso = (at: number): string => new Date(at).toISOString();
const INSTALL: CodexInstall = {
  exe: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.3.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe',
  installDir: null, version: '1.2.3.0', packageFamilyName: 'OpenAI.Codex_2p2nqsd0c76g0', appUserModelId: 'OpenAI.Codex_2p2nqsd0c76g0!App', asarPath: null, via: 'alias',
};

function setup(t: TestContext, events: Array<[number, object]>) {
  const dir = tempDir('working');
  const home = path.join(dir, 'home');
  const cwd = path.join(dir, 'project');
  const sessions = path.join(home, 'sessions', '2030', '01', '07');
  fs.mkdirSync(sessions, { recursive: true });
  fs.mkdirSync(cwd);
  const rollout = path.join(sessions, `rollout-2030-01-07T09-00-00-${ID}.jsonl`);
  const line = ([at, payload]: [number, object]): string => JSON.stringify({ type: 'event_msg', timestamp: iso(at), payload });
  fs.writeFileSync(rollout, `${events.map(line).join('\n')}\n`);
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, archived INTEGER, agent_path TEXT, attached_thread_parent_id TEXT, rollout_path TEXT, title TEXT, cwd TEXT, created_at INTEGER, updated_at INTEGER)');
  db.prepare('INSERT INTO threads VALUES (?, ?, 0, NULL, NULL, ?, ?, ?, ?, ?)').run(ID, 'vscode', rollout, 'Garden photos', cwd, T0 / 1000, T0 / 1000);
  db.close();
  const clock = new FakeClock(T0);
  const launcher = new FakeLauncher(dir);
  const p = createCodexProvider(makeCtx(path.join(dir, 'data'), launcher, clock), { timers: clock, install: INSTALL, defaultCodexHome: home, deepLinkSupported: true });
  t.after(() => p.stop());
  const ext = p as unknown as { stillWriting(id: string, since: number | null): boolean };
  return { dir, home, cwd, rollout, clock, launcher, p, writing: (since: number | null) => ext.stillWriting(ID, since), append: (at: number, payload: object) => fs.appendFileSync(rollout, `${line([at, payload])}\n`) };
}
const STOP = T0 - 120_000;
const stopped: Array<[number, object]> = [
  [T0 - 600_000, { type: 'user_message', message: 'Sort the garden photos by month' }],
  [T0 - 500_000, { type: 'task_started' }],
  [STOP, { type: 'error', codex_error_info: 'usageLimitExceeded', message: 'Usage limit reached' }],
];

test('stopped by a limit and quiet: not writing; events that go on after the stop: still writing, for 90 seconds', async (t) => {
  const s = setup(t, stopped);
  await s.p.start();
  assert.equal(s.p.accounts()[0].tasks[0].status, 'limit_stopped');
  assert.equal(s.writing(STOP + 5_000), false);
  s.append(T0 - 10_000, { type: 'agent_message', message: 'Leaving a note before I stop' });
  await s.p.refresh();
  assert.equal(s.writing(STOP + 5_000), true);
  assert.equal(s.writing(null), false, 'without a stop only an open turn says that it works');
  s.clock.t = T0 + 81_000;
  assert.equal(s.writing(STOP + 5_000), false);
  assert.equal((s.p as unknown as { stillWriting(id: string, since: number): boolean }).stillWriting('unknown', 0), false);
});

test('a conversation of the Codex app opens by a link; when another program would get it, only the app itself is opened', async (t) => {
  const s = setup(t, stopped);
  await s.p.start();
  await s.p.openTask(ID);
  assert.deepEqual(s.launcher.urls, [`codex://threads/${ID}`]);
  const before = s.launcher.specs.length;
  s.launcher.openExternal = async () => { throw new Error('link.other_app'); };
  await s.p.openTask(ID);
  const specs = s.launcher.specs.slice(before);
  assert.deepEqual(specs.map((x) => x.args), [['shell:AppsFolder\\OpenAI.Codex_2p2nqsd0c76g0!App']]);
  s.launcher.openExternal = async () => { throw new Error('no answer'); };
  await assert.rejects(s.p.openTask(ID), /no answer/);
});

test('a conversation whose folder is gone is not opened in another one; and none is opened while the sign-in is being deleted', async (t) => {
  const s = setup(t, stopped);
  const seat = path.join(s.dir, 'data', 'seats', 'codex');
  const gone = path.join(s.dir, 'gone');
  fs.mkdirSync(seat, { recursive: true });
  const other = '00000000-0000-4000-8000-000000000002';
  const db = new DatabaseSync(path.join(seat, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, archived INTEGER, agent_path TEXT, attached_thread_parent_id TEXT, rollout_path TEXT, title TEXT, cwd TEXT, created_at INTEGER, updated_at INTEGER)');
  db.prepare('INSERT INTO threads VALUES (?, ?, 0, NULL, NULL, NULL, ?, ?, ?, ?)').run(other, 'cli', 'In a terminal', gone, T0 / 1000, T0 / 1000);
  db.close();
  await s.p.start();
  s.clock.advanceTo(s.clock.now()); // the first poll is due at once
  await waitFor(() => s.p.accounts()[0].seat.connected, 8000, 'the sign-in of the account');
  const terminals = () => s.launcher.specs.filter((x) => x.kind === 'terminal');
  await assert.rejects(s.p.openTask(other), /^Error: transfer\.no_cwd$/);
  assert.equal(terminals().length, 0);
  fs.mkdirSync(gone);
  await s.p.openTask(other);
  assert.deepEqual(terminals().map((x) => [x.args, x.cwd]), [[['resume', other, ...WINDOW_ARGS], gone]]);

  // the sign-in of the account is being deleted, and a click opens the conversation meanwhile
  const launch = s.launcher.launch.bind(s.launcher);
  let polling = false;
  let end = (): void => {};
  s.launcher.launch = (spec) => {
    if (spec.kind !== 'child') return launch(spec);
    polling = true;
    return new Promise((_, reject) => { end = () => reject(new Error('ended')); }); // a poll that takes its time: the disconnect gives it 25 seconds
  };
  s.clock.advance(POLL_MS);
  await waitFor(() => polling, 5000, 'the poll');
  const done = s.p.disconnectAccount!('codex:main');
  assert.equal(s.p.accounts()[0].seat.connected, true, 'the row still says so');
  await assert.rejects(s.p.openTask(other), /^Error: account\.disconnect_in_use$/);
  assert.equal(terminals().length, 1);
  s.clock.advance(25_000);
  await done;
  end();
  assert.equal(fs.existsSync(seat), false);
});
