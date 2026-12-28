// A limit stop superseded by fresh usage numbers (the engine's side), a skipped Codex draft still
// watched for its send, and the row's copy button (task.copy_prompt). Fake providers with a recording
// launcher, injected clock, temp data dirs; every test drives the real engine through its actions and rules pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountState, HandoffRequest, HandoffResult, Provider, ProviderContext, ProviderId } from '../../../src/shared/contract.ts';
import { DRAFT_REMIND_EVERY_MS, DRAFT_REMIND_FIRST_MS, DRAFT_SKIP_WATCH_MS, evaluate, latestByCreation } from '../../../src/engine/rules.ts';
import { defaultSettings } from '../../../src/engine/settings.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { account, allTargets, createEngine, stopped, task, win } from './helpers.ts';
import { tempDir } from './tmp.ts';

const MIN = 60_000;
const H = 3600_000;
const T0 = Date.UTC(2026, 11, 7, 14, 0, 0);
const A = 'claude:aaaa';
const B = 'claude:bbbb';
const CX = 'codex:main';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
    await sleep(10);
  }
}
const passes = () => sleep(80);

const blocked = () => ({ windows: [win('five_hour', 100, { kind: 'session', windowMinutes: 300, exhausted: true, resetsAt: T0 + 3 * H })], source: 'cli_usage' as const, dataAt: T0, stale: false, note: null });
const fine = () => ({ windows: [win('seven_day', 20)], source: 'cli_usage' as const, dataAt: T0 + 3 * MIN, stale: false, note: null });

interface Fake extends Provider {
  list: AccountState[];
  received: HandoffRequest[];
  ctx: ProviderContext | null;
  sent: Set<string>;
  asked: string[];
  transcripts: Map<string, string>;
}
function fake(id: ProviderId, list: AccountState[]): Fake {
  const p = {
    id, list, received: [] as HandoffRequest[], ctx: null as ProviderContext | null, sent: new Set<string>(), asked: [] as string[], transcripts: new Map<string, string>(),
    async start() {}, async stop() {},
    accounts() { return p.list; },
    async refresh() {},
    transcriptPath(taskId: string) { return p.transcripts.get(taskId) ?? null; },
    async receiveHandoff(_to: string, req: HandoffRequest): Promise<HandoffResult> {
      p.received.push(req);
      if (id === 'codex') return { state: 'awaiting_user', detail: 'handoff.codex_prefilled', prompt: `prompt for ${req.task.id}: ${req.briefPath}` };
      return { state: 'awaiting_user', detail: 'transfer.awaiting_takeover', prompt: req.continuePrompt || null };
    },
    async connectSeat() {}, async openAccount() {}, async openTask() {},
    async addAccount(): Promise<string> { throw new Error('x'); },
    async removeAccount() { throw new Error('x'); },
  } as unknown as Fake;
  if (id === 'codex') (p as unknown as { draftSentScope(n: string): string | null }).draftSentScope = (n: string) => { p.asked.push(n); return p.sent.has(n) ? 'chatgpt-global' : null; };
  return p;
}

function setup(o: { claudeAccounts?: AccountState[]; codexAccounts?: AccountState[]; settings?: object; state?: object; dir?: string; clock?: { now: number }; prepare?: (dir: string) => void } = {}) {
  const dir = o.dir ?? tempDir('shift-r16-');
  if (!o.dir) fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(o.settings ?? { transfer: { onLimit: 'auto', countdownSec: 20, order: [A, B, CX] } }));
  if (o.state) fs.writeFileSync(path.join(dir, 'engine-state.json'), JSON.stringify(o.state));
  o.prepare?.(dir);
  const clock = o.clock ?? { now: T0 };
  const claude = fake('claude', o.claudeAccounts ?? [account(A, { tasks: [task('one', A), task('two', A)] }), account(B, { usage: blocked() })]);
  const codex = fake('codex', o.codexAccounts ?? [account(CX)]);
  const logs: Array<{ m: string; d: unknown }> = [];
  const engine = createEngine({
    dataDir: dir, env: {}, now: () => clock.now, log: (_l, m, d) => logs.push({ m, d }), launcher: createRecordingLauncher(), tickMs: 10,
    providers: [{ id: 'claude', create: (ctx) => { claude.ctx = ctx; return claude; } }, { id: 'codex', create: (ctx) => { codex.ctx = ctx; return codex; } }],
  });
  return {
    dir, clock, claude, codex, logs, engine,
    tr: (taskId: string) => engine.getState().transfers.find((x) => x.taskId === taskId),
    changed: () => claude.ctx!.onChange(),
  };
}
type Setup = ReturnType<typeof setup>;
const briefName = (req: HandoffRequest) => req.briefPath!.split(/[\\/]/).pop()!;
const move = (s: Setup, taskId: string, to = CX) => {
  s.clock.now += 1;
  return s.engine.dispatch({ type: 'transfer.request', taskId, toAccountId: to, fromAccountId: A });
};
/** what the Claude provider shows once a fresh /usage reading lifted the stop: same stop, supersededAt set, account free */
function lift(s: Setup, taskId: string) {
  const acc = s.claude.list.find((a) => a.id === A)!;
  const tk = acc.tasks.find((x) => x.id === taskId)!;
  tk.limit = { ...tk.limit!, supersededAt: s.clock.now };
  acc.usage = fine();
  s.changed();
}

// ---- the engine side of a superseded limit stop ------------------------------------------------

test('a superseded limit stop creates no automatic move and no no-target notice; the account is a target again', async (t) => {
  const lim = stopped('lim', A, T0 - 3 * MIN, T0 + 3 * H);
  lim.limit = { ...lim.limit!, supersededAt: T0 - MIN };
  // B is blocked: without the supersede there would be a no-target notice (Codex is not in the way: hidden)
  const s = setup({ claudeAccounts: [account(A, { tasks: [lim] }), account(B, { usage: blocked() })], settings: { transfer: { onLimit: 'auto', countdownSec: 20, order: [A, B] }, accounts: { [CX]: { label: null, enabled: true, hidden: true } } } });
  t.after(() => s.engine.stop());
  await s.engine.start();
  await passes();
  assert.equal(s.engine.getState().transfers.length, 0, 'no move');
  assert.ok(!s.engine.getState().notices.some((n) => n.id.startsWith('notarget:')), 'no no-target notice');
  const a = s.engine.getState().accounts.find((x) => x.id === A)!;
  assert.equal(a.health, 'ok');
  assert.equal(a.tasks[0].status, 'limit_stopped', 'the conversation itself stays stopped until the user continues it');
  assert.equal(a.receiveMethod, 'claude_desktop', 'it can receive a move again');
  // the Claude account can continue its conversations again (a blocked account is refused)
  await s.engine.dispatch({ type: 'tasks.continue', accountId: A, taskIds: ['lim'] });
  assert.ok(!s.engine.getState().notices.some((n) => n.params?.error === 'continue.account_blocked'));
});

test('the no-target notice of a stop goes once that stop is superseded', async (t) => {
  const s = setup({
    claudeAccounts: [account(A, { usage: blocked(), tasks: [stopped('lim', A, T0 - MIN, T0 + 3 * H)] }), account(B, { usage: blocked() })],
    settings: { transfer: { onLimit: 'auto', countdownSec: 20, order: [A, B] }, accounts: { [CX]: { label: null, enabled: true, hidden: true } } },
  });
  t.after(() => s.engine.stop());
  await s.engine.start();
  await until(() => s.engine.getState().notices.some((n) => n.id.startsWith('notarget:')));
  s.clock.now = T0 + 3 * MIN;
  lift(s, 'lim');
  await until(() => !s.engine.getState().notices.some((n) => n.id.startsWith('notarget:')));
  assert.equal(s.engine.getState().transfers.length, 0);
});

test('an automatic move counting down when the stop is superseded is dropped quietly (limit_cleared); nothing is launched', async (t) => {
  const s = setup({ claudeAccounts: [account(A, { usage: blocked(), tasks: [stopped('lim', A, T0 - MIN, T0 + 3 * H)] }), account(B)] });
  t.after(() => s.engine.stop());
  await s.engine.start();
  await until(() => s.tr('lim')?.state === 'countdown');
  s.clock.now = T0 + 3 * MIN;
  lift(s, 'lim');
  await passes();
  s.clock.now = T0 + 4 * MIN; // the countdown is over
  await until(() => s.tr('lim')?.state === 'cancelled');
  assert.equal(s.tr('lim')?.detail, 'transfer.limit_cleared');
  assert.equal(s.claude.received.length + s.codex.received.length, 0, 'no hand-over');
  assert.ok(s.engine.getState().activity.some((x) => x.text === 'activity.limit_cleared'));
  assert.ok(!s.engine.getState().notices.some((n) => n.kind === 'error' || n.id === `transfer:${s.tr('lim')!.id}`), 'no error toast, no countdown card');
  assert.ok(s.logs.some((l) => l.m === 'limit move dropped: the limit stop was superseded'));
  // no loop: the same (lifted) event never creates a second move
  await passes();
  assert.equal(s.engine.getState().transfers.length, 1);
});

test('a move the user confirmed (ask mode) still goes when the stop was superseded meanwhile', async (t) => {
  const s = setup({ claudeAccounts: [account(A, { usage: blocked(), tasks: [stopped('lim', A, T0 - MIN, T0 + 3 * H)] }), account(B)], settings: { transfer: { onLimit: 'ask', order: [A, B, CX] } } });
  t.after(() => s.engine.stop());
  await s.engine.start();
  await until(() => s.tr('lim')?.state === 'pending');
  s.clock.now = T0 + 3 * MIN;
  lift(s, 'lim');
  await passes();
  await s.engine.dispatch({ type: 'transfer.confirm', transferId: s.tr('lim')!.id });
  await until(() => s.claude.received.length === 1);
  assert.equal(s.tr('lim')?.state, 'awaiting_user');
});

test('a queued limit move is cancelled as stale (unblocked) once the stop is superseded', async (t) => {
  const s = setup({ claudeAccounts: [account(A, { usage: blocked(), tasks: [task('one', A), stopped('lim', A, T0 - MIN, T0 + 3 * H)] }), account(B, { usage: blocked() })] });
  t.after(() => s.engine.stop());
  await s.engine.start();
  await move(s, 'one'); // the head draft in the Codex app
  await until(() => s.tr('one')?.state === 'awaiting_user');
  s.clock.now = T0 + 21_000;
  await until(() => s.tr('lim')?.detail === 'transfer.codex_queued');
  s.clock.now = T0 + 3 * MIN;
  lift(s, 'lim');
  await until(() => s.tr('lim')?.state === 'cancelled');
  assert.equal(s.tr('lim')?.detail, 'transfer.queue_stale');
  assert.deepEqual(s.logs.find((x) => x.m === 'draft queue: stale move cancelled')?.d, { transfer: s.tr('lim')!.id, reason: 'unblocked' });
});

test('repeat memory is kept: a new stop of a conversation already handed over stays silent inside the old block, and re-blocks', async (t) => {
  const s = setup({ claudeAccounts: [account(A, { usage: blocked(), tasks: [stopped('lim', A, T0 - MIN, T0 + 3 * H)] }), account(B)] });
  t.after(() => s.engine.stop());
  await s.engine.start();
  await until(() => s.tr('lim')?.state === 'countdown');
  s.clock.now = T0 + 21_000;
  await until(() => s.tr('lim')?.state === 'awaiting_user');
  await s.engine.dispatch({ type: 'notice.dismiss', id: `awaiting:${s.tr('lim')!.id}` });
  // renewal: the stop is lifted
  s.clock.now = T0 + 5 * MIN;
  lift(s, 'lim');
  await passes();
  assert.equal(s.engine.getState().accounts.find((x) => x.id === A)!.health, 'ok');
  // the user continues it on A and it stops on a limit again (newer limit.at, not superseded): the provider blocks A again
  s.clock.now = T0 + 30 * MIN;
  const acc = s.claude.list.find((a) => a.id === A)!;
  acc.tasks[0] = stopped('lim', A, T0 + 29 * MIN, T0 + 3 * H);
  acc.usage = blocked();
  s.changed();
  await passes();
  assert.equal(s.engine.getState().accounts.find((x) => x.id === A)!.health, 'exhausted', 're-blocked');
  assert.equal(s.engine.getState().transfers.filter((x) => x.taskId === 'lim').length, 1, 'repeat inside the old block: no second automatic move');
});

// ---- a skipped Codex draft is still watched for its send ------------------------------------------

test('skip, then the prompt is sent: done / draft_sent with afterSkip, through the normal settle; the queue is not touched', async (t) => {
  const s = setup();
  t.after(() => s.engine.stop());
  await s.engine.start();
  await move(s, 'one');
  await move(s, 'two');
  await until(() => s.tr('one')?.state === 'awaiting_user');
  const first = s.tr('one')!.id;
  const name = briefName(s.codex.received[0]);
  await s.engine.dispatch({ type: 'transfer.skip', transferId: first });
  assert.equal(s.tr('one')?.detail, 'transfer.draft_skipped');
  // the queue went on at the skip
  await until(() => s.tr('two')?.state === 'awaiting_user');
  // 19 s later the skipped prompt shows up as sent in the app
  s.clock.now += 19_000;
  s.codex.sent.add(name);
  await until(() => s.tr('one')?.state === 'done');
  assert.equal(s.tr('one')?.detail, 'transfer.draft_sent');
  assert.deepEqual(s.logs.find((x) => x.m === 'codex draft sent detected')?.d, { transfer: first, scope: 'chatgpt-global', afterSkip: true });
  const acts = s.engine.getState().activity.filter((x) => x.taskId === 'one').map((x) => x.text);
  assert.ok(acts.includes('activity.draft_skipped') && acts.includes('activity.draft_sent'));
  // the source row shows the transfer as sent (moved), the second draft still waits: nothing was re-blocked or released twice
  const row = s.engine.getState().accounts.find((x) => x.id === A)!.tasks.find((x) => x.id === 'one')!;
  assert.equal(row.transfer?.state, 'done');
  assert.equal(row.status, 'moved');
  assert.equal(s.tr('two')?.state, 'awaiting_user');
  assert.equal(s.codex.received.length, 2);
  // the watch is over once settled: the saved record carries no sentWatchUntil
  const savedRec = () => {
    try { return JSON.parse(fs.readFileSync(path.join(s.dir, 'engine-state.json'), 'utf8')).transfers.find((x: { info: { id: string } }) => x.info.id === first); } catch { return null; }
  };
  await until(() => savedRec()?.info.state === 'done');
  assert.equal(savedRec().sentWatchUntil, undefined);
});

test('the watch ends after DRAFT_SKIP_WATCH_MS; the send signal is asked for only while something is watched', async (t) => {
  const s = setup();
  t.after(() => s.engine.stop());
  await s.engine.start();
  await move(s, 'one');
  await until(() => s.tr('one')?.state === 'awaiting_user');
  const name = briefName(s.codex.received[0]);
  await s.engine.dispatch({ type: 'transfer.skip', transferId: s.tr('one')!.id });
  s.codex.asked.length = 0;
  await passes();
  assert.ok(s.codex.asked.includes(name), 'watched after the skip');
  s.clock.now = T0 + DRAFT_SKIP_WATCH_MS + MIN;
  await passes();
  s.codex.asked.length = 0;
  s.codex.sent.add(name);
  await passes();
  assert.deepEqual(s.codex.asked, [], 'nothing asked once the watch is over (no background refresh)');
  assert.equal(s.tr('one')?.state, 'cancelled');
});

// ---- the row's copy button ---------------------------------------------------------------------

test('copy reuses the LATEST stored prompt of the conversation (any state), creates nothing and logs no text', async (t) => {
  const s = setup();
  t.after(() => s.engine.stop());
  await s.engine.start();
  await move(s, 'one');
  await until(() => s.tr('one')?.state === 'awaiting_user');
  await s.engine.dispatch({ type: 'transfer.skip', transferId: s.tr('one')!.id });
  s.clock.now += MIN;
  await move(s, 'one');
  await until(() => s.engine.getState().transfers.filter((x) => x.taskId === 'one').length === 2 && s.tr('one')?.state === 'awaiting_user');
  const latest = s.engine.getState().transfers.filter((x) => x.taskId === 'one').sort((a, b) => b.updatedAt - a.updatedAt)[0];
  const n = s.engine.getState().transfers.length;
  const r = await s.engine.dispatch({ type: 'task.copy_prompt', taskId: 'one', accountId: A });
  assert.deepEqual(r, { prompt: latest.prompt, source: 'stored' });
  assert.equal(s.engine.getState().transfers.length, n, 'no transfer record');
  assert.equal(s.engine.getState().accounts.find((x) => x.id === A)!.tasks.find((x) => x.id === 'one')!.promptCopy, 'stored');
  const line = s.logs.find((x) => x.m === 'prompt copy');
  assert.ok(line && !JSON.stringify(line.d).includes('prompt for'), 'the log carries no prompt text');
});

test('copying the stored prompt of a skipped draft watches it again, so a later send settles it', async (t) => {
  const s = setup();
  t.after(() => s.engine.stop());
  await s.engine.start();
  await move(s, 'one');
  await until(() => s.tr('one')?.state === 'awaiting_user');
  const name = briefName(s.codex.received[0]);
  await s.engine.dispatch({ type: 'transfer.skip', transferId: s.tr('one')!.id });
  s.clock.now = T0 + DRAFT_SKIP_WATCH_MS + MIN; // the skip's own watch is over
  await passes();
  const r = await s.engine.dispatch({ type: 'task.copy_prompt', taskId: 'one', accountId: A });
  assert.equal(r && 'source' in r ? r.source : null, 'stored');
  s.codex.sent.add(name);
  await until(() => s.tr('one')?.state === 'done');
  assert.equal(s.tr('one')?.detail, 'transfer.draft_sent');
});

test('no stored prompt: a brief is written on demand and the app-agnostic prompt names it and the folder; nothing moves', async (t) => {
  const s = setup();
  t.after(() => s.engine.stop());
  const transcript = path.join(s.dir, 'one.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', timestamp: '2026-12-07T13:00:00Z', cwd: 'C:\\work\\demo', message: { content: 'Build the demo widget' } })}\n`);
  s.claude.transcripts.set('one', transcript);
  await s.engine.start();
  const r = await s.engine.dispatch({ type: 'task.copy_prompt', taskId: 'one', accountId: A });
  assert.ok(r && 'prompt' in r && r.source === 'built');
  const brief = r.prompt.match(/[A-Z]:\\[^ ]+\.md/)![0];
  assert.ok(fs.existsSync(brief) && path.dirname(brief) === path.join(s.dir, 'handoffs'), 'brief written under <dataDir>\\handoffs');
  assert.match(fs.readFileSync(brief, 'utf8'), /Build the demo widget/);
  assert.match(r.prompt, /Claude/);
  assert.match(r.prompt, /C:\\work\\demo/);
  assert.equal(s.engine.getState().transfers.length, 0, 'no transfer record');
  assert.equal(s.claude.received.length + s.codex.received.length, 0, 'no app opened');
  assert.equal(s.engine.getState().notices.length, 0, 'no notice');
  assert.equal(s.engine.getState().accounts.find((x) => x.id === A)!.tasks.find((x) => x.id === 'one')!.promptCopy, 'build');
});

test('cannot build: a conversation without a local transcript answers an error key (no notice); transferable false is "none"', async (t) => {
  const work = task('work', CX, { transferable: false, note: 'codex.work_open_only' });
  const s = setup({ codexAccounts: [account(CX, { tasks: [work] })] });
  t.after(() => s.engine.stop());
  await s.engine.start();
  assert.deepEqual(await s.engine.dispatch({ type: 'task.copy_prompt', taskId: 'work', accountId: CX }), { error: 'codex.work_open_only' });
  assert.equal(s.engine.getState().accounts.find((x) => x.id === CX)!.tasks[0].promptCopy, 'none');
  // a Claude conversation whose transcript is not found
  assert.deepEqual(await s.engine.dispatch({ type: 'task.copy_prompt', taskId: 'two', accountId: A }), { error: 'copy.no_transcript' });
  assert.deepEqual(await s.engine.dispatch({ type: 'task.copy_prompt', taskId: 'nope', accountId: A }), { error: 'copy.unknown_task' });
  assert.equal(s.engine.getState().notices.length, 0);
  assert.ok(!fs.existsSync(path.join(s.dir, 'handoffs')) || fs.readdirSync(path.join(s.dir, 'handoffs')).length === 0, 'no empty brief left behind');
});

// ---- more of the reminder, the send watch and the copy button ----------------------------------

test('a lone waiting Codex draft is reminded every 30 min for 3 hours, also across a restart', async (t) => {
  const s = setup();
  await s.engine.start();
  await move(s, 'one');
  await until(() => s.tr('one')?.state === 'awaiting_user');
  const id = s.tr('one')!.id;
  const handed = s.clock.now;
  const seen = new Set<number>();
  const note = () => { const n = s.engine.getState().notices.find((x) => x.id === `remind:${id}`); if (n) seen.add(n.at); };
  // the first 90 minutes in 5-minute steps
  for (let m = 5; m <= 90; m += 5) { s.clock.now = handed + m * MIN; await sleep(40); note(); }
  await s.engine.stop();
  // restart on the same data: the cadence goes on from the stored remindedAt
  const r = setup({ dir: s.dir, clock: s.clock });
  t.after(() => r.engine.stop());
  await r.engine.start();
  const note2 = () => { const n = r.engine.getState().notices.find((x) => x.id === `remind:${id}`); if (n) seen.add(n.at); };
  for (let m = 95; m <= 180; m += 5) { r.clock.now = handed + m * MIN; await sleep(40); note2(); }
  assert.equal(seen.size, 6, `reminders at 5, 35, 65, 95, 125, 155 min (got ${[...seen].map((x) => (x - handed) / MIN).join(', ')})`);
  assert.deepEqual([...seen].map((x) => (x - handed) / MIN), [5, 35, 65, 95, 125, 155]);
  assert.equal(DRAFT_REMIND_FIRST_MS, 5 * MIN);
  assert.equal(DRAFT_REMIND_EVERY_MS, 30 * MIN);
  assert.equal(r.engine.getState().notices.filter((x) => x.id.startsWith('remind:')).length, 1, 'one notice, replaced');
});

test('the rules never move a lifted stop (pure evaluate)', () => {
  const settings = { ...defaultSettings(), accounts: allTargets };
  settings.transfer.onLimit = 'auto';
  settings.transfer.order = [A, B];
  const lim = stopped('lim', A, T0 - MIN, T0 + 3 * H);
  const lifted = { ...lim, limit: { ...lim.limit!, supersededAt: T0 } };
  const accounts = (tk: typeof lim) => [{ ...account(A, { tasks: [tk] }), health: 'exhausted' as const }, account(B)];
  const memory = () => ({ handled: {}, raised: {} });
  let n = 0;
  const run = (tk: typeof lim) => evaluate({ now: T0, settings, accounts: accounts(tk), transfers: [], memory: memory(), newId: () => `tr${++n}` });
  assert.equal(run(lim).create.length, 1, 'control: the same stop, not lifted, is moved');
  const res = run(lifted);
  assert.equal(res.create.length, 0);
  assert.deepEqual(res.handledKeys, [], 'not handled either');
  assert.ok(!res.raise.some((x) => x.id.startsWith('notarget:')));
});

const watchRec = (id: string, state: string, o: object = {}) => ({
  info: { id, taskId: id, fromAccountId: A, toAccountId: CX, method: 'codex_brief', state, trigger: 'manual', startsAt: null, updatedAt: T0 - MIN, detail: 'transfer.draft_skipped' },
  createdAt: T0 - 10 * MIN, limitAt: null, taskTitle: id, briefPath: `C:\\x\\20261207-135000-${id}.md`, draftTarget: true, handedAt: T0 - 10 * MIN, sentWatchUntil: T0 + H, ...o,
});

test('the send watch settles only a CANCELLED record of a Codex app DRAFT', async (t) => {
  const s = setup({ state: { version: 1, memory: { handled: {}, raised: {} }, notices: [], transfers: [
    watchRec('wcan', 'cancelled'),
    watchRec('wfail', 'failed'),
    watchRec('wnodraft', 'cancelled', { draftTarget: undefined }),
  ] } });
  t.after(() => s.engine.stop());
  for (const id of ['wcan', 'wfail', 'wnodraft']) s.codex.sent.add(`20261207-135000-${id}.md`);
  await s.engine.start();
  await until(() => s.tr('wcan')?.state === 'done');
  await passes();
  assert.equal(s.tr('wfail')?.state, 'failed', 'a failed record is not a skipped draft');
  assert.equal(s.tr('wnodraft')?.state, 'cancelled', 'not a draft in the app: not watched');
  assert.ok(!s.codex.asked.includes('20261207-135000-wnodraft.md') && !s.codex.asked.includes('20261207-135000-wfail.md'), 'not even asked about');
});

test('the copied prompt of a limit-stopped conversation starts with the continue prompt and names the folder', async (t) => {
  const s = setup({
    claudeAccounts: [account(A, { tasks: [stopped('lim', A, T0 - MIN, T0 + 3 * H)] }), account(B)],
    settings: { transfer: { onLimit: 'off', continuePrompt: 'CONTINUE-FROM-HERE', order: [A, B] } },
  });
  t.after(() => s.engine.stop());
  const transcript = path.join(s.dir, 'lim.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', timestamp: '2026-12-07T13:00:00Z', message: { content: 'Build it' } })}\n`);
  s.claude.transcripts.set('lim', transcript);
  await s.engine.start();
  const r = await s.engine.dispatch({ type: 'task.copy_prompt', taskId: 'lim', accountId: A });
  assert.ok(r && 'prompt' in r);
  assert.ok(r.prompt.startsWith('CONTINUE-FROM-HERE'), r.prompt.slice(0, 40));
  assert.ok(!r.prompt.includes('חכה להוראות') && !r.prompt.includes('wait for instructions'));
  assert.match(r.prompt, /C:\\work\\demo/);
});

test('a copy that fails inside the engine answers an error key and raises NO notice', async (t) => {
  const s = setup({ prepare: (dir) => fs.writeFileSync(path.join(dir, 'handoffs'), 'a file where the folder should be') });
  t.after(() => s.engine.stop());
  const transcript = path.join(s.dir, 'one.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', timestamp: '2026-12-07T13:00:00Z', message: { content: 'Build it' } })}\n`);
  s.claude.transcripts.set('one', transcript);
  await s.engine.start();
  assert.deepEqual(await s.engine.dispatch({ type: 'task.copy_prompt', taskId: 'one', accountId: A }), { error: 'copy.failed' });
  assert.equal(s.engine.getState().notices.length, 0);
});

test('the on-demand brief is reused while the transcript is unchanged, written again when it changed', async (t) => {
  const s = setup();
  t.after(() => s.engine.stop());
  const transcript = path.join(s.dir, 'one.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', timestamp: '2026-12-07T13:00:00Z', message: { content: 'Build it' } })}\n`);
  s.claude.transcripts.set('one', transcript);
  await s.engine.start();
  const brief = async () => { const r = await s.engine.dispatch({ type: 'task.copy_prompt', taskId: 'one', accountId: A }); return (r as { prompt: string }).prompt.match(/[A-Z]:\\[^ ]+\.md/)![0]; };
  const a = await brief();
  assert.match(path.basename(a), /^copy-\d{8}-\d{6}-one\.md$/);
  s.clock.now += 5_000;
  assert.equal(await brief(), a, 'unchanged: the same file');
  assert.equal(fs.readdirSync(path.join(s.dir, 'handoffs')).length, 1);
  fs.appendFileSync(transcript, `${JSON.stringify({ type: 'user', timestamp: '2026-12-07T13:05:00Z', message: { content: 'And more' } })}\n`);
  const later = Date.now() / 1000 + 2;
  fs.utimesSync(transcript, later, later);
  const b = await brief();
  assert.notEqual(b, a, 'changed: a new brief');
  assert.match(fs.readFileSync(b, 'utf8'), /And more/);
});

test('one rule for "the latest stored prompt": newest creation, ties by id', () => {
  const xs = [{ c: 5, id: 'b' }, { c: 9, id: 'a' }, { c: 9, id: 'c' }, { c: 1, id: 'z' }];
  assert.equal(latestByCreation(xs, (x) => x.c, (x) => x.id)?.id, 'c');
  assert.equal(latestByCreation([], (x: { c: number }) => x.c, () => ''), undefined);
});
