// The Codex side of drafts and lists: send detection from the app's prompt history (one shared, stat-gated read of
// the global state), the catalog's read gating, and the cache sweep at provider start. Temp homes
// only; nothing here touches a real Codex home.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CodexCatalog, CATALOG_FORCE_COALESCE_MS, CATALOG_MIN_READ_MS } from '../../../src/engine/codex/catalog.ts';
import { GlobalStateReader, digestGlobalState } from '../../../src/engine/codex/globalState.ts';
import { createCodexProvider, DRAFT_WATCH_EVERY_MS } from '../../../src/engine/codex/index.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { FakeClock, tempDir } from './helpers.ts';

const BS = String.fromCharCode(92);
const THREAD = '00000000-0000-4000-8000-0000000000aa';
const SENT_STRING = '20261120-090000-55555555.md';
const SENT_MARKDOWN = '20261120-091000-66666666.md';
const SENT_THREAD = '20261120-092000-77777777.md';
const UNSENT = '20261120-093000-88888888.md';
const handoffs = (sep: string) => ['D:', 'Home', 'demo', 'AppData', 'Local', 'AI-Shift', 'handoffs', ''].join(sep);

/** A global-state file shaped like the app's: sent prompts in prompt-history, an unsent one only as a composer draft. */
function globalState(o: { withSent?: boolean } = {}): object {
  const history: Record<string, unknown[]> = { 'chatgpt-global': ['an unrelated prompt'], global: [] };
  if (o.withSent !== false) {
    history['chatgpt-global'].push(`Read the brief ${handoffs(BS)}${SENT_STRING} and continue`);
    history.global.push({ markdown: `Read the brief ${handoffs(BS + BS)}${SENT_MARKDOWN}`, document: { type: 'doc' } });
    history[THREAD] = [`see ${handoffs('/')}${SENT_THREAD}`];
  }
  return {
    'electron-persisted-atom-state': {
      'prompt-history': history,
      'composer-prompt-drafts-v2': { home: `Read the brief ${handoffs(BS)}${UNSENT}` },
      'settings-workspace-owner-v1': { '["account","user"]': {} },
    },
    'thread-workspace-root-hints': {},
  };
}

test('prompt history: string entry, markdown object, doubled backslash, another scope; a draft that was never sent does not count; no text is kept', () => {
  const d = digestGlobalState(globalState(), 'k');
  assert.equal(d.sentBriefs.get(SENT_STRING), 'chatgpt-global');
  assert.equal(d.sentBriefs.get(SENT_MARKDOWN), 'global');
  assert.equal(d.sentBriefs.get(SENT_THREAD), 'thread');
  assert.equal(d.sentBriefs.has(UNSENT), false, 'a composer draft is not a send');
  assert.equal(d.sentBriefs.size, 3);
  assert.deepEqual(d.owners, ['chatgpt:account:user']);
  const kept = JSON.stringify({ ...d, sentBriefs: [...d.sentBriefs] });
  assert.doesNotMatch(kept, /Read the brief|unrelated prompt|continue/);
});

test('provider: a send shows up after the background check; the Codex home is only read', async (t) => {
  const dir = tempDir('r15-watch');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const file = path.join(home, '.codex-global-state.json');
  fs.writeFileSync(file, JSON.stringify(globalState({ withSent: false })));
  const clock = new FakeClock(Date.UTC(2026, 11, 7, 12, 0, 0));
  const p = createCodexProvider({ dataDir: path.join(dir, 'shift'), env: {}, now: clock.now, log() {}, launcher: createRecordingLauncher(), onChange() {} },
    { defaultCodexHome: home, install: null, timers: clock });
  t.after(() => p.stop());
  await p.start();
  assert.equal(p.draftSentScope(SENT_STRING), null);
  await new Promise((r) => setTimeout(r, 50)); // let that first check finish (file unchanged: no parse)
  fs.writeFileSync(file, JSON.stringify(globalState()));
  const bytes = fs.readFileSync(file);
  const listing = fs.readdirSync(home).sort();
  // asked again within the watch interval: no new check yet
  clock.advance(DRAFT_WATCH_EVERY_MS / 2);
  assert.equal(p.draftSentScope(SENT_STRING), null);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(p.draftSentScope(SENT_STRING), null);
  clock.advance(DRAFT_WATCH_EVERY_MS);
  assert.equal(p.draftSentScope(SENT_STRING), null); // starts the background read
  const deadline = Date.now() + 2000;
  while (p.draftSentScope(SENT_STRING) === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.equal(p.draftSentScope(SENT_STRING), 'chatgpt-global');
  assert.equal(p.draftSentScope(SENT_MARKDOWN), 'global');
  assert.equal(p.draftSentScope(UNSENT), null);
  assert.deepEqual(fs.readdirSync(home).sort(), listing, 'no file was created in the Codex home');
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('the global state is read + parsed once per file change, shared by the catalog and the watcher', async () => {
  const dir = tempDir('r15-shared');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const file = path.join(home, '.codex-global-state.json');
  fs.writeFileSync(file, JSON.stringify(globalState()));
  const reader = new GlobalStateReader(file);
  const catalog = new CodexCatalog(home, path.join(dir, 'cache'), 'codex:main', true, reader);
  const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
  await catalog.refresh(true, NOW);
  assert.equal(reader.reads, 1);
  await Promise.all([reader.read(), reader.read()]);
  assert.equal(reader.reads, 1, 'unchanged file: the watcher reuses the catalog read');
  fs.writeFileSync(file, JSON.stringify({ ...globalState(), extra: 1 }));
  await reader.read();
  await catalog.refresh(false, NOW + CATALOG_MIN_READ_MS + 1000);
  assert.equal(catalog.reads, 2, 'the catalog saw the change');
  assert.equal(reader.reads, 2, 'and did not parse the same file version again');
});

function seatHome(dir: string, rows: number): string {
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, source TEXT, archived INTEGER, agent_path TEXT, attached_thread_parent_id TEXT, rollout_path TEXT, title TEXT, cwd TEXT, created_at INTEGER, updated_at INTEGER)');
  for (let i = 0; i < rows; i++) db.prepare('INSERT OR REPLACE INTO threads VALUES (?, ?, 0, NULL, NULL, NULL, ?, NULL, 1, 1)').run(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, 'cli', `t${i}`);
  db.close();
  return home;
}

test('catalog: no read while the files are unchanged, at most one per minute while they change, forced reads coalesced to one per 5 s', async () => {
  const dir = tempDir('r15-gate');
  const home = seatHome(dir, 1);
  const c = new CodexCatalog(home, path.join(dir, 'cache'), 'codex:s2', false);
  const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
  await c.refresh(true, NOW);
  assert.equal(c.reads, 1);
  assert.equal(c.current().length, 1);
  await c.refresh(false, NOW + 1000);
  await c.refresh(false, NOW + 10 * CATALOG_MIN_READ_MS);
  assert.equal(c.reads, 1, 'nothing changed: no read, also not once a minute');
  seatHome(dir, 2);
  await c.refresh(false, NOW + 10 * CATALOG_MIN_READ_MS + 1000);
  assert.equal(c.reads, 2, 'a change is read');
  assert.equal(c.current().length, 2);
  seatHome(dir, 3);
  await c.refresh(false, NOW + 10 * CATALOG_MIN_READ_MS + 20_000);
  assert.equal(c.reads, 2, 'changing again within the minute: not yet');
  await c.refresh(false, NOW + 10 * CATALOG_MIN_READ_MS + 1000 + CATALOG_MIN_READ_MS);
  assert.equal(c.reads, 3);
  assert.equal(c.current().length, 3);
  const F = NOW + 20 * CATALOG_MIN_READ_MS;
  await c.refresh(true, F);
  await c.refresh(true, F + CATALOG_FORCE_COALESCE_MS - 1000);
  assert.equal(c.reads, 4, 'two forced refreshes within 5 s read once');
  await c.refresh(true, F + CATALOG_FORCE_COALESCE_MS);
  assert.equal(c.reads, 5);
});

test('provider start sweeps what a crash left behind: database copies and working copies of conversations, whatever their age', async (t) => {
  const dir = tempDir('r15-sweep');
  const dataDir = path.join(dir, 'shift');
  const cache = path.join(dataDir, 'cache', 'codex-tasks');
  fs.mkdirSync(cache, { recursive: true });
  const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const files: Record<string, boolean> = {
    [`${u(1)}.sqlite`]: false, [`${u(1)}.sqlite-wal`]: false, [`${u(2)}.sqlite-shm`]: false, [`${u(3)}.sqlite-journal`]: false,
    [`${u(4)}.0a1b2c3d.jsonl`]: false, [`${u(5)}.jsonl`]: false, [`${u(5)}.jsonl.12.ab34.tmp`]: false, // working copies, also with the names of older versions
    'notes.txt': true, 'other.sqlite': true, [`${u(7)}.md`]: true,
  };
  for (const name of Object.keys(files)) fs.writeFileSync(path.join(cache, name), 'x');
  const logs: Array<{ m: string; d: unknown }> = [];
  const p = createCodexProvider({ dataDir, env: {}, now: () => Date.now(), log: (_l, m, d) => logs.push({ m, d }), launcher: createRecordingLauncher(), onChange() {} },
    { install: null, timers: new FakeClock() }); // env without USERPROFILE: no default home
  t.after(() => p.stop());
  await p.start();
  assert.deepEqual(fs.readdirSync(cache).sort(), Object.keys(files).filter((n) => files[n]).sort());
  assert.deepEqual(logs.find((x) => x.m === 'codex cache swept')?.d, { copies: 4, transcripts: 3 });
});
