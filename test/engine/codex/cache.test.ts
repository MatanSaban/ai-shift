// Copies of the Codex databases and of conversations do not stay behind: not after a read, not after a brief, not
// after a kill in the middle of a read, not after another program held one.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CACHE_FOLDER, dropExtract, readDatabase, sweepCache, writeExtract } from '../../../src/engine/codex/catalog.ts';
import type { CodexInstall } from '../../../src/engine/codex/binary.ts';
import { CACHE_SWEEP_EVERY_MS, createCodexProvider } from '../../../src/engine/codex/index.ts';
import { FakeClock, FakeLauncher, makeCtx, tempDir, waitFor } from './helpers.ts';

const ID = '00000000-0000-4000-8000-000000000001';
const CATALOG = new URL('../../../src/engine/codex/catalog.ts', import.meta.url).href;
const PLANTED = 'Rework the Quartzbridge invoice list';
const INSTALL: CodexInstall = { exe: 'C:\\Apps\\codex.exe', installDir: 'C:\\Apps', version: '26.100.200.0', packageFamilyName: 'OpenAI.Codex_2p2nqsd0c76g0', appUserModelId: 'OpenAI.Codex_2p2nqsd0c76g0!App', asarPath: null, via: 'alias' };

/** A Codex home with one conversation. The database stays open in WAL mode, as it is while the Codex app runs. */
function setup(t: TestContext) {
  const dir = tempDir('cache');
  const home = path.join(dir, 'home');
  const data = path.join(dir, 'data');
  const cache = path.join(data, ...CACHE_FOLDER);
  const sessions = path.join(home, 'sessions', '2030', '01', '07');
  fs.mkdirSync(sessions, { recursive: true });
  const rollout = path.join(sessions, `rollout-2030-01-07T10-00-00-${ID}.jsonl`);
  const event = (payload: object): string => JSON.stringify({ type: 'event_msg', timestamp: '2030-01-07T10:00:00Z', payload });
  fs.writeFileSync(rollout, [event({ type: 'user_message', message: PLANTED }), event({ type: 'agent_message', message: 'Done' }), event({ type: 'task_complete' })].join('\n') + '\n');
  const source = path.join(home, 'state_5.sqlite');
  const db = new DatabaseSync(source);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, archived INTEGER, agent_path TEXT, attached_thread_parent_id TEXT, rollout_path TEXT, title TEXT, cwd TEXT, created_at INTEGER, updated_at INTEGER)');
  db.prepare('INSERT INTO threads VALUES (?, ?, 0, NULL, NULL, ?, ?, ?, 0, 0)').run(ID, 'vscode', rollout, PLANTED, dir);
  const clock = new FakeClock();
  const launcher = new FakeLauncher(dir);
  const provider = createCodexProvider(makeCtx(data, launcher, clock), { timers: clock, install: INSTALL, deepLinkSupported: true, defaultCodexHome: home });
  t.after(async () => { await provider.stop(); db.close(); });
  return { dir, data, cache, source, rollout, clock, provider, list: () => (fs.existsSync(cache) ? fs.readdirSync(cache).sort() : []) };
}

/** A process that is ended by force in the middle of a read of the database, as when the app is killed. */
function killedRead(source: string, cache: string): void {
  const code = `
    import { readDatabase } from ${JSON.stringify(CATALOG)};
    await readDatabase(process.argv[1], process.argv[2], (db) => {
      if (db.prepare('SELECT count(*) AS n FROM threads').get().n !== 1) process.exit(3);
      process.kill(process.pid, 'SIGKILL');
    });
    process.exit(4);`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, source, cache], { encoding: 'utf8', windowsHide: true });
  assert.ok(r.status !== 3 && r.status !== 4 && r.status !== 0, `the read was cut (status ${r.status}, ${r.stderr})`);
}

test('a read of a database that is in use leaves nothing behind, also when the reader fails', async (t) => {
  const s = setup(t);
  let during: string[] = [];
  const n = await readDatabase(s.source, s.cache, (db) => {
    during = s.list();
    return (db.prepare('SELECT count(*) AS n FROM threads').get() as { n: number }).n;
  });
  assert.equal(n, 1);
  assert.ok(during.some((f) => f.endsWith('.sqlite')) && during.some((f) => f.endsWith('.sqlite-wal')), 'it reads a copy, with the newest changes');
  assert.deepEqual(s.list(), []);
  assert.equal(await readDatabase(s.source, s.cache, () => { throw new Error('no such table'); }), null);
  assert.deepEqual(s.list(), []);
});

test('killed in the middle of a read: the complete copies stay, and the next start removes them', async (t) => {
  const s = setup(t);
  killedRead(s.source, s.cache);
  const left = s.list();
  assert.ok(left.some((f) => /\.sqlite$/.test(f)), `a copy was left behind: ${left.join(', ')}`);
  assert.ok(left.some((f) => fs.readFileSync(path.join(s.cache, f)).includes(PLANTED)), 'with the titles of the conversations in it');
  await s.provider.start();
  assert.equal(s.provider.accounts()[0].tasks[0]?.title, PLANTED, 'the start read the database itself');
  assert.deepEqual(s.list(), []);
});

test('a leftover that appears while the app runs goes when the timer looks the next time', async (t) => {
  const s = setup(t);
  await s.provider.start();
  killedRead(s.source, s.cache);
  const working = await writeExtract(s.cache, ID, [{ text: PLANTED }]); // a brief is being written from this one
  const before = s.list();
  assert.ok(before.length >= 2, before.join(', '));
  s.clock.advance(CACHE_SWEEP_EVERY_MS / 2);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(s.list(), before, 'not yet');
  s.clock.advance(CACHE_SWEEP_EVERY_MS / 2);
  await waitFor(() => s.list().length === 1, 8000, 'the sweep');
  assert.deepEqual(s.list(), [path.basename(working)], 'only what is worked with right now is left');
  await s.provider.stop();
  assert.deepEqual(s.list(), [], 'at exit everything goes');
});

test('a working copy of a conversation goes as soon as it is released; anything else is left alone', async (t) => {
  const s = setup(t);
  await s.provider.start();
  const file = await s.provider.prepareTranscript!(ID);
  assert.ok(file && fs.readFileSync(file, 'utf8').includes(PLANTED));
  const release = (s.provider as unknown as { releaseTranscript(f: string): void }).releaseTranscript;
  release(s.rollout);
  release(path.join(s.cache, 'other.jsonl'));
  assert.ok(fs.existsSync(s.rollout), 'the conversation itself');
  assert.deepEqual(s.list(), [path.basename(file!)]);
  release(file!);
  assert.deepEqual(s.list(), []);
});

test('two readers of one conversation have a copy each', async (t) => {
  const s = setup(t);
  const [a, b] = await Promise.all([writeExtract(s.cache, ID, [{ n: 1 }]), writeExtract(s.cache, ID, [{ n: 2 }])]);
  assert.notEqual(a, b);
  dropExtract(a);
  assert.equal(fs.readFileSync(b, 'utf8'), '{"n":2}\n');
  dropExtract(b);
});

test('the sweep: names of AI-Shift only, what is worked with stays, but not for ever', async (t) => {
  const s = setup(t);
  const old = '11111111-2222-4333-8444-555555555555';
  fs.mkdirSync(path.join(s.cache, `${old}.sqlite-wal`), { recursive: true }); // a folder is no copy
  const mine = [`${old}.sqlite`, `${old}.sqlite-shm`, `${old}.sqlite-journal`, `${old}.jsonl`, `${old}.0badcafe.jsonl`, `${old}.jsonl.4242.0badcafe.tmp`];
  const theirs = ['codex.db', 'state_5.sqlite', `${old}.txt`, `x${old}.sqlite`, 'notes.jsonl'];
  for (const f of [...mine, ...theirs]) fs.writeFileSync(path.join(s.cache, f), 'x');
  const used = await writeExtract(s.cache, ID, []);
  assert.deepEqual(sweepCache(s.data), { copies: 3, transcripts: 3 });
  assert.deepEqual(s.list(), [...theirs, `${old}.sqlite-wal`, path.basename(used)].sort());
  // forgotten for more than ten minutes
  const real = Date.now();
  t.mock.method(Date, 'now', () => real + 11 * 60_000);
  assert.deepEqual(sweepCache(s.data), { copies: 0, transcripts: 1 });
  assert.ok(!fs.existsSync(used));
});

test('a cache folder that is a link to somewhere else: nothing is deleted there, and the app goes on', async (t) => {
  const s = setup(t);
  const theirs = path.join(s.dir, 'theirs');
  fs.mkdirSync(theirs);
  const file = path.join(theirs, '11111111-2222-4333-8444-555555555555.sqlite');
  fs.writeFileSync(file, 'x');
  fs.mkdirSync(path.dirname(s.cache), { recursive: true });
  fs.symlinkSync(theirs, s.cache, 'junction');
  assert.throws(() => sweepCache(s.data), /not a plain folder/);
  await s.provider.start();
  assert.equal(s.provider.accounts()[0].tasks.length, 1);
  await s.provider.stop();
  assert.ok(fs.existsSync(file));
});

test('reading the databases adds no file to the Codex home itself', async (t) => {
  const s = setup(t);
  const home = path.dirname(s.source);
  const before = fs.readdirSync(home).sort();
  await s.provider.start();
  assert.deepEqual(fs.readdirSync(home).sort(), before);
});
