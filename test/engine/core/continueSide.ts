// A Claude provider for the tests of the moves (src/engine/continueFlow.ts). Its automatic continue is a stand-in: the
// test says how each request ends. The steps of a later try are the real ones (claude/wake.ts), and the links that
// they open only go into a list.
import type { AccountState, ContinueRefusal, ContinueView, HandoffRequest, Provider, ProviderContext } from '../../../src/shared/contract.ts';
import type { ContinueSide, Ring } from '../../../src/engine/claude/autoContinue/index.ts';
import { AWAY_URL, ringAndOpen } from '../../../src/engine/claude/wake.ts';

export interface FakeSide extends ContinueSide {
  /** what `view` answers */
  shown: ContinueView;
  /** what stands against the next request */
  refuse: ContinueRefusal | null;
  /** false = no link can be opened */
  app: boolean;
  /** in the order in which it happened: `ring x`, `away`, `open x`, `drop x`, and the actions */
  events: string[];
  /** called at each wait between the steps */
  onSleep(): void;
  ring(accountId: string, taskId: string): ContinueRefusal | null;
  /** A hook asked, or did not: how the request of this conversation ended. started = it got its yes, and no turn yet. */
  ends(taskId: string, how: 'started' | 'woke' | ContinueRefusal): void;
}

export interface FakeClaude extends Provider {
  list: AccountState[];
  handoffs: Array<{ to: string; req: HandoffRequest }>;
  ctx: ProviderContext | null;
  /** null = a build that does not offer it */
  autoContinue: FakeSide | null;
  turns: { open: boolean; lastTurnAt: number | null };
  /** something was written into the conversations a moment ago */
  writes: boolean;
}

function fakeSide(): FakeSide {
  const rings = new Map<string, Ring>();
  const key = (account: string, task: string): string => `${account}|${task}`;
  const shown: ContinueView = { route: 'P', on: true, paused: null, problem: null, failed: null, place: 'D:\\Home\\demo', claudeVersion: null, today: 0, allowBypass: false, busy: false, left: [] };
  const act = (what: string, f = (): void => {}) => async () => {
    side.events.push(what);
    f();
  };
  const side: FakeSide = {
    shown,
    refuse: null,
    app: true,
    events: [],
    onSleep() {},
    ring(account, task) {
      if (side.refuse) return side.refuse;
      side.events.push(`ring ${task}`);
      rings.set(key(account, task), { account, state: 'ringing', why: null });
      return null;
    },
    ends(task, how) {
      for (const [k, r] of rings) if (k.endsWith(`|${task}`)) Object.assign(r, how === 'woke' || how === 'started' ? { state: how } : { state: 'over', why: how });
    },
    view: () => shown,
    on: () => shown.on,
    check: act('check'),
    enable: act('enable', () => { shown.on = true; }),
    disable: act('disable', () => { shown.on = false; }),
    repair: act('repair'),
    pause(paused) { shown.paused = paused ? 'user' : null; },
    allowBypass(allow) { shown.allowBypass = allow; },
    ringOf: (account, task) => rings.get(key(account, task)) ?? null,
    drop(account, task) {
      side.events.push(`drop ${task}`);
      rings.delete(key(account, task));
    },
    startAgain: (account, task, how) => ringAndOpen({
      stillOk: how.stillOk,
      async sleep(ms) {
        side.onSleep();
        await how.sleep(ms);
      },
      ring: () => side.ring(account, task),
      ringing: () => side.ringOf(account, task)?.state === 'ringing',
      drop: () => side.drop(account, task),
      async openLink(url) {
        side.events.push(url === AWAY_URL ? 'away' : url.replace('claude://resume?session=', 'open '));
        return side.app;
      },
      resumeUrl: `claude://resume?session=${task}`,
    }),
  };
  return side;
}

export function fakeClaude(list: AccountState[]): FakeClaude {
  const p: FakeClaude & { turnActivity(): FakeClaude['turns']; stillWriting(): boolean } = {
    id: 'claude', list, handoffs: [], ctx: null, autoContinue: fakeSide(), turns: { open: false, lastTurnAt: null }, writes: false,
    async start() {}, async stop() {},
    accounts: () => p.list,
    async refresh() {},
    transcriptPath: () => null,
    turnActivity: () => p.turns,
    stillWriting: () => p.writes,
    // as the real one: it rings first, and then says that the move goes on by itself or why it does not
    async receiveHandoff(to, req) {
      p.handoffs.push({ to, req });
      if (req.method === 'claude_cli') return { state: 'running', detail: null };
      const prompt = req.continuePrompt || null;
      const notStarted = req.wake && p.autoContinue ? p.autoContinue.ring(to, req.task.id) : undefined;
      if (notStarted === null) return { state: 'running', detail: 'transfer.auto_continue', prompt };
      return { state: 'awaiting_user', detail: 'transfer.awaiting_takeover', prompt, notStarted };
    },
    async connectSeat() {}, async openAccount() {}, async openTask() {},
    async addAccount() { throw new Error('account.add_failed'); },
    async removeAccount() { throw new Error('account.not_removable'); },
  };
  return p;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

export async function until(what: string, cond: () => unknown, ms = 15_000): Promise<void> {
  for (const end = Date.now() + ms; !cond(); await sleep(5)) if (Date.now() > end) throw new Error(`waited for: ${what}`);
}
