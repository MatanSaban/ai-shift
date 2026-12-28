import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { CodexCatalog, readDatabase, taskUrl } from '../../../src/engine/codex/catalog.ts';
import { readCodexTranscript } from '../../../src/engine/codex/transcript.ts';
import { createCodexProvider } from '../../../src/engine/codex/index.ts';
import { buildBrief } from '../../../src/engine/handoff/brief.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { tempDir } from './helpers.ts';

const ID = '00000000-0000-4000-8000-000000000001';
const WORK = '00000000-0000-4000-8000-000000000002';
const OTHER = '00000000-0000-4000-8000-000000000003';
const NOW = Date.parse('2026-12-07T12:00:00Z');
const event = (payload: Record<string, unknown>) => JSON.stringify({ type: 'event_msg', timestamp: new Date(NOW).toISOString(), payload });
function fixture() {
  const dir = tempDir('catalog'), home = path.join(dir, 'home'), cache = path.join(dir, 'cache');
  const sessions = path.join(home, 'sessions', '2026', '12', '07');
  fs.mkdirSync(sessions, { recursive: true });
  fs.mkdirSync(path.join(home, 'sqlite'));
  const original = path.join(sessions, `rollout-2026-12-07-${ID}.jsonl`);
  const rollout = original + '.zst';
  const lines = [event({ type: 'user_message', message: 'Add a search box to the recipe page' }), event({ type: 'agent_message', message: 'Implemented the requested fix' }), event({ type: 'task_complete' })];
  fs.writeFileSync(rollout, zstdCompressSync(Buffer.from(lines.join('\n') + '\n')));
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, archived INTEGER, has_user_event INTEGER, agent_path TEXT, attached_thread_parent_id TEXT, rollout_path TEXT, title TEXT, cwd TEXT, created_at INTEGER, updated_at INTEGER)');
  db.prepare('INSERT INTO threads VALUES (?, ?, 0, 0, NULL, NULL, ?, ?, ?, ?, ?)').run(ID, 'vscode', original, 'Recipes', dir, NOW / 1000, NOW / 1000);
  db.close();
  const app = new DatabaseSync(path.join(home, 'sqlite', 'codex.db'));
  app.exec('CREATE TABLE local_thread_catalog (thread_id TEXT, host_id TEXT, display_title TEXT, source_kind TEXT, conversation_origin TEXT, missing_candidate INTEGER, source_created_at INTEGER, source_updated_at INTEGER, cwd TEXT)');
  app.exec('CREATE TABLE active_chat_turns (thread_id TEXT, observed_at_ms INTEGER)');
  const insert = app.prepare('INSERT INTO local_thread_catalog VALUES (?, ?, ?, ?, ?, 0, ?, ?, NULL)');
  insert.run(WORK, 'chatgpt:account:user', 'Current Work', 'chatgpt', 'tpp', NOW / 1000, NOW / 1000);
  insert.run(OTHER, 'chatgpt:other:user', 'Other account', 'chatgpt', 'tpp', NOW / 1000, NOW / 1000);
  app.prepare('INSERT INTO active_chat_turns VALUES (?, ?)').run(WORK, NOW);
  app.close();
  fs.writeFileSync(path.join(home, '.codex-global-state.json'), JSON.stringify({
    'electron-persisted-atom-state': { 'settings-workspace-owner-v1': { '["account","user"]': {} } },
    'thread-workspace-root-hints': { [WORK]: dir },
  }));
  return { dir, home, cache, rollout, catalog: new CodexCatalog(home, cache, 'codex:main', true) };
}

test('catalog includes migrated local threads with has_user_event=0 and only the current Work account', async () => {
  const s = fixture();
  await s.catalog.refresh(true, NOW);
  assert.deepEqual(s.catalog.current().map(r => r.task.id).sort(), [ID, WORK]);
  assert.equal(s.catalog.find(ID)?.rolloutPath, s.rollout);
  assert.equal(s.catalog.find(ID)?.task.transferable, true);
  assert.equal(s.catalog.find(WORK)?.task.transferable, false);
  assert.equal(s.catalog.find(WORK)?.task.status, 'running');
  assert.equal(s.catalog.find(WORK)?.task.cwd, s.dir);
  const link = new URL(taskUrl(s.catalog.find(WORK)!));
  assert.equal(link.pathname, '/' + WORK);
  assert.equal(link.searchParams.get('hostId'), 'chatgpt:account:user');
  await s.catalog.refresh(false, NOW + 6 * 60_000);
  assert.equal(s.catalog.find(WORK)?.task.status, 'idle', 'an abandoned active marker expires');
  assert.equal(s.catalog.reads, 1, 'the expiry needs no re-read of unchanged files');
});

test('unknown Work owner is never guessed from cached account history', async () => {
  const s = fixture();
  fs.writeFileSync(path.join(s.home, '.codex-global-state.json'), '{}');
  await s.catalog.refresh(true, NOW);
  assert.deepEqual(s.catalog.current().map(r => r.task.id), [ID]);
});

test('readDatabase includes uncheckpointed WAL rows without writing into the source folder', async () => {
  const dir = tempDir('wal'), source = path.join(dir, 'source.sqlite');
  const db = new DatabaseSync(source);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE things (id INTEGER); INSERT INTO things VALUES (42)');
  const before = [source, source + '-wal', source + '-shm'].map(p => fs.readFileSync(p));
  const result = await readDatabase(source, path.join(dir, 'copy'), copy => copy.prepare('SELECT id FROM things').get());
  assert.equal(result?.id, 42);
  [source, source + '-wal', source + '-shm'].forEach((p, i) => assert.deepEqual(fs.readFileSync(p), before[i]));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'copy')), []);
  db.close();
});

test('unreadable catalog keeps the last complete view and retries after recovery', async () => {
  const s = fixture(); await s.catalog.refresh(true, NOW);
  const file = path.join(s.home, 'sqlite', 'codex.db'), bytes = fs.readFileSync(file);
  // forced reads are coalesced to one per 5 s, so each step is 6 s later
  fs.writeFileSync(file, 'not a database'); await s.catalog.refresh(true, NOW + 6_000);
  assert.equal(s.catalog.current().length, 2);
  fs.writeFileSync(file, bytes); await s.catalog.refresh(true, NOW + 12_000);
  assert.equal(s.catalog.current().length, 2);
  assert.equal(s.catalog.reads, 3);
});

test('archived and delegated conversations do not enter the task list; outside-home paths cannot be transferred', async () => {
  const s = fixture();
  const db = new DatabaseSync(path.join(s.home, 'state_5.sqlite'));
  db.prepare('INSERT INTO threads VALUES (?, ?, 0, 1, NULL, NULL, NULL, ?, NULL, ?, ?)').run(OTHER, '{"subagent":{}}', 'Agent', NOW / 1000, NOW / 1000);
  db.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(path.join(s.dir, 'auth.json'), ID);
  db.close(); await s.catalog.refresh(true, NOW);
  assert.equal(s.catalog.find(OTHER), null);
  assert.equal(s.catalog.find(ID)?.task.transferable, false);
});

test('Codex transcripts retain messages, ignore tool results, and never infer a limit from usage alone', async () => {
  const s = fixture();
  const parsed = await readCodexTranscript(s.rollout, NOW);
  assert.equal(parsed.status, 'idle');
  assert.equal(parsed.recent.length, 2);
  assert.match(JSON.stringify(parsed.first), /Add a search box to the recipe page/);
  const plain = path.join(s.dir, 'plain.jsonl');
  fs.writeFileSync(plain, [event({ type: 'task_started' }), event({ type: 'token_count', rate_limits: { primary: { used_percent: 100 } } }), JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'NEVER_KEEP_TOOL_RESULT' } }), event({ type: 'task_complete' })].join('\n'));
  const complete = await readCodexTranscript(plain, NOW);
  assert.equal(complete.status, 'idle'); assert.equal(complete.limit, null);
  assert.doesNotMatch(JSON.stringify(complete), /NEVER_KEEP_TOOL_RESULT/);
  fs.writeFileSync(plain, [event({ type: 'task_started' }), event({ type: 'error', codex_error_info: 'usageLimitExceeded', message: 'Usage limit reached' }), event({ type: 'task_complete' })].join('\n'));
  assert.equal((await readCodexTranscript(plain, NOW)).status, 'limit_stopped');
});

test('provider lists both catalogs, opens a Work deep link, and prepares a useful Codex handoff', async (t) => {
  const s = fixture(), launcher = createRecordingLauncher();
  const p = createCodexProvider({ dataDir: path.join(s.dir, 'shift'), env: {}, now: () => NOW, log() {}, launcher, onChange() {} }, { defaultCodexHome: s.home, install: { exe: path.join(s.dir, 'codex.exe'), installDir: null, version: null, packageFamilyName: null, appUserModelId: null, asarPath: null, via: 'env' } });
  t.after(() => p.stop());
  await p.start();
  assert.equal(p.accounts()[0].tasks.length, 2);
  await p.openTask(WORK);
  assert.ok(JSON.stringify(launcher).includes(WORK));
  const file = await p.prepareTranscript!(ID);
  assert.ok(file);
  const brief = buildBrief({ transcriptPath: file!, sourceTranscriptPath: s.rollout, now: NOW, task: { title: 'Recipes', cwd: s.dir, model: null, sourceProvider: 'codex', limitMove: false, limitMessage: null, wasRunning: false } });
  assert.match(brief.markdown, /from Codex/);
  assert.match(brief.markdown, /Add a search box to the recipe page/);
  assert.match(brief.markdown, /Implemented the requested fix/);
  assert.match(brief.markdown, /zstd compressed/);
  await assert.rejects(() => p.prepareTranscript!(WORK), /codex.work_open_only/);
});
