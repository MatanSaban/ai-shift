// The real engine with two fake providers, a clock of its own and nothing set that the test does not set (a fresh
// install has no settings.json): for the tests of what a move asks, what it waits for and what it stores.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { AccountState, HandoffRequest, HandoffResult, Provider, ProviderContext, ProviderId, UiAction } from '../../../src/shared/contract.ts';
import { createEngine } from '../../../src/engine/index.ts';
import { BRIEF_FOLDER } from '../../../src/engine/handoff/store.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { account, task, win } from './helpers.ts';
import { tempDir } from './tmp.ts';

export const T0 = Date.parse('2030-01-07T10:00:00Z');
export const MIN = 60_000;
export const HOUR = 3600_000;
export const DAY = 24 * HOUR;
/** Two Claude accounts, the Codex app and a Codex account that was added. */
export const A = 'claude:aaaa';
export const B = 'claude:bbbb';
export const CX = 'codex:main';
export const CX2 = 'codex:s2';

export const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
/** Several passes of the rules (the engine looks every 10 ms here). */
export const passes = (): Promise<void> => sleep(80);
export async function until(cond: () => boolean, what = 'condition', ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** Usage that blocks an account for three hours. */
export const blocked = (): AccountState['usage'] => ({
  windows: [win('five_hour', 100, { kind: 'session', windowMinutes: 300, exhausted: true, resetsAt: T0 + 3 * HOUR })], source: 'cli_usage', dataAt: T0, stale: false, note: null,
});

export interface Fake extends Provider {
  list: AccountState[];
  /** what arrived, and where */
  moved: Array<{ to: string; req: HandoffRequest }>;
  ctx: ProviderContext;
  transcripts: Map<string, string>;
  /** conversations with an open turn */
  open: Set<string>;
  /** conversation -> when something was last written into it */
  written: Map<string, number>;
  /** what `receiveHandoff` answers */
  answer: HandoffResult | null;
  /** runs while a transcript is read (a Codex conversation is converted first) */
  whileReading: (() => void | Promise<void>) | null;
  /** runs while the folder and the program are looked for, before anything is opened */
  whileOpening: (() => void | Promise<void>) | null;
  released: string[];
  chosen: Array<{ id: string; use: string }>;
  turnActivity(taskId: string): { open: boolean; lastTurnAt: number | null };
  stillWriting(taskId: string, since: number): boolean;
}

export function fake(id: ProviderId, list: AccountState[], now: () => number): Fake {
  const p: Fake = {
    id, list, moved: [], ctx: null as unknown as ProviderContext, transcripts: new Map(), open: new Set(), written: new Map(), answer: null, whileReading: null, whileOpening: null, released: [], chosen: [],
    async start() {}, async stop() {}, async refresh() {},
    accounts: () => p.list,
    transcriptPath: (taskId) => p.transcripts.get(taskId) ?? null,
    async receiveHandoff(to, req) {
      if (p.whileOpening) await p.whileOpening();
      if (req.stillOk?.() === false) return { state: 'failed', detail: null };
      p.moved.push({ to, req });
      if (p.answer) return p.answer;
      return id === 'codex' ? { state: 'awaiting_user', detail: 'handoff.codex_prefilled', prompt: `Read ${req.briefPath}` } : { state: 'awaiting_user', detail: 'transfer.awaiting_takeover' };
    },
    async connectSeat() {}, async openAccount() {}, async openTask() {},
    async addAccount() { return `${id}:added`; },
    async removeAccount() { throw new Error('account.not_removable'); },
    async chooseSettings(accountId, use) { p.chosen.push({ id: accountId, use }); },
    turnActivity: (taskId) => ({ open: p.open.has(taskId), lastTurnAt: null }),
    // (as in the real ones: 90 s without a new message, and it has ended)
    stillWriting: (taskId, since) => { const at = p.written.get(taskId) ?? 0; return at > since && now() - at <= 90_000; },
  };
  if (id === 'codex') {
    p.prepareTranscript = async (taskId) => {
      await p.whileReading?.();
      const file = p.transcripts.get(taskId);
      if (!file) throw new Error('codex.transcript_unavailable');
      fs.copyFileSync(file, `${file}.copy`);
      return `${file}.copy`;
    };
    (p as unknown as { releaseTranscript(f: string): void }).releaseTranscript = (f) => { p.released.push(f); fs.unlinkSync(f); };
  }
  return p;
}

export interface SetupOptions {
  /** what each account lists; default: A with an idle conversation "one", B, the Codex app */
  claude?: AccountState[];
  codex?: AccountState[];
  /** settings.json; none = a fresh install */
  settings?: { transfer?: object; accounts?: Record<string, object> };
  /** accounts that the user allowed moves to */
  targets?: string[];
  /** engine-state.json */
  state?: object;
  /** a data folder of an earlier `setup`: its files stay as they are */
  dir?: string;
  now?: number;
}

export function setup(t: TestContext, o: SetupOptions = {}) {
  const dir = o.dir ?? tempDir('shift-moves-');
  if (o.settings || o.targets) {
    const accounts: Record<string, object> = {};
    for (const id of o.targets ?? []) accounts[id] = { label: null, enabled: true, hidden: false, target: true };
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ ...o.settings, accounts: { ...accounts, ...o.settings?.accounts } }));
  }
  const stateFile = path.join(dir, 'engine-state.json');
  if (o.state) fs.writeFileSync(stateFile, JSON.stringify(o.state));
  const clock = { now: o.now ?? T0 };
  const claude = fake('claude', o.claude ?? [account(A, { tasks: [task('one', A)] }), account(B)], () => clock.now);
  const codex = fake('codex', o.codex ?? [account(CX)], () => clock.now);
  // a readable conversation behind every task
  for (const p of [claude, codex]) for (const a of p.list) for (const x of a.tasks) {
    const file = path.join(dir, `transcript-${p.id}-${x.id}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify({ type: 'user', timestamp: '2030-01-07T09:00:00Z', message: { role: 'user', content: 'Sort the garden photos by month' } })}\n`);
    p.transcripts.set(x.id, file);
  }
  const logs: Array<{ level: string; m: string; d: unknown }> = [];
  const launcher = createRecordingLauncher();
  const engine = createEngine({
    dataDir: dir, env: {}, now: () => clock.now, log: (level, m, d) => logs.push({ level, m, d }), launcher, tickMs: 10,
    providers: [claude, codex].map((p) => ({ id: p.id, create: (ctx) => { p.ctx = ctx; return p; } })),
  });
  t.after(() => engine.stop());
  const s = {
    dir, clock, claude, codex, logs, launcher, engine,
    state: () => engine.getState(),
    tr: (taskId = 'one') => engine.getState().transfers.find((x) => x.taskId === taskId),
    notices: (text?: string) => engine.getState().notices.filter((n) => !text || n.text === text),
    /** the error keys of actions that did not work */
    refused: () => engine.getState().notices.filter((n) => n.text === 'notice.action_failed').map((n) => n.params?.error),
    /** arrived anywhere */
    moved: () => claude.moved.length + codex.moved.length,
    briefs: () => (fs.existsSync(path.join(dir, BRIEF_FOLDER)) ? fs.readdirSync(path.join(dir, BRIEF_FOLDER)).sort() : []),
    /** a change that a provider reports */
    changed: () => claude.ctx.onChange(),
    task: (id: string, accountId = A) => {
      const x = [...claude.list, ...codex.list].find((a) => a.id === accountId)?.tasks.find((y) => y.id === id);
      assert.ok(x, `task ${id} of ${accountId}`);
      return x;
    },
    act: (a: UiAction) => engine.dispatch(a),
    move: (to: string, taskId = 'one', from = A) => { clock.now += 1; return engine.dispatch({ type: 'transfer.request', taskId, toAccountId: to, fromAccountId: from }); },
    patch: (transfer: object, accounts?: Record<string, object>) => engine.dispatch({ type: 'settings.patch', patch: { transfer, ...(accounts ? { accounts } : {}) } } as UiAction),
    stored: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { agreed?: Record<string, number>; transfers: Array<{ info: { id: string; state: string }; askCompany?: string }> },
  };
  return s;
}
export type Setup = ReturnType<typeof setup>;

/** A conversation that a limit stopped, as the providers list it. */
export function limited(id: string, accountId: string, at: number, o: Partial<AccountState['tasks'][number]> = {}): AccountState['tasks'][number] {
  return task(id, accountId, { status: 'limit_stopped', lastActivityAt: at, limit: { message: 'Limit reached', kind: 'session', at, resetsAt: T0 + 3 * HOUR }, ...o });
}
