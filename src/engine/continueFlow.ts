// The moves and the automatic continue (src/shared/autoContinue.ts): how a move ends for which AI-Shift rang, when it
// tries again, and the button that lets several moved conversations go on.
//
// Such a move is `running` with `auto`. When a turn was seen, it is `done`. When the conversation was not started,
// the move waits for the user like any other one (`awaiting_user`), and `info.notStarted` says why. If that can change
// by itself, `retry` says when AI-Shift tries again. It does that only while the user is away, because a try changes
// which conversation the Claude app shows.
import { CONTINUE_LIMITS as LIMITS } from '../shared/autoContinue.ts';
import type { AppState, ContinueAction, ContinuePause, ContinueRefusal, HandoffResult, Settings } from '../shared/contract.ts';
import type { ContinueSide } from './claude/autoContinue/index.ts';
import type { WakeResult } from './claude/wake.ts';
import { canBeTarget, couldBeTarget, finishTransfer, isDraftRecord, wentOn, type TransferRecord } from './rules.ts';
import { accountEnabled } from './settings.ts';
import { errText } from './util.ts';

export interface FlowHost {
  now(): number;
  sleep(ms: number): Promise<void>;
  log(level: 'info' | 'warn', msg: string, data?: unknown): void;
  state(): AppState;
  settings(): Settings;
  transfers(): TransferRecord[];
  /** null = this build does not offer it, or there is no Claude provider */
  side(): ContinueSide | null;
  /** does a copy of the conversation work, in any account (work.ts)? */
  works(taskId: string): boolean;
  /** the newest turn of the conversation in any account */
  lastTurn(tr: TransferRecord): number | null;
  away(): boolean;
  /** a draft waits in this account for the user to send it, and a link would replace it */
  draftWaits(accountId: string): boolean;
  /** `activity.<key>`; without a move the line is about an account */
  activity(key: string, about: TransferRecord | string | null, params?: Record<string, string | number>): void;
  /** the toast `notice.<key>` */
  notice(id: string, key: string, tr: TransferRecord | null, params?: Record<string, string | number>): void;
  removeNotice(id: string): void;
  /** the move is done, the user or somebody else went on with the conversation */
  takenOver(tr: TransferRecord): void;
  /** store it and show it */
  changed(): void;
}

export interface ContinueFlow {
  /** The provider has the move: it rang, or it says why it did not. */
  handedOver(tr: TransferRecord, result: HandoffResult): void;
  /** With each pass of the rules. */
  pass(state: AppState): void;
  /** The button for the marked conversations. Throws the i18n key of what stands against it. */
  continueMarked(accountId: string, taskIds: string[]): void;
  /** Only the test channel offers it: starts any conversation of the account, without a move. Ends when that ends. */
  tryOut(accountId: string, taskId: string): Promise<void>;
}

/** What can be different a while later. Everything else waits for the user at once. */
const MAY_CHANGE: readonly ContinueRefusal[] = ['silent', 'no_turn', 'working', 'gap', 'lost'];

/** The app shows one conversation at a time: the next one waits this long for the one before to get its answer. */
const NEXT_MS = 20_000;

export function createContinueFlow(h: FlowHost): ContinueFlow {
  /** the move that is being started right now; one at a time, over all accounts */
  let starting: string | null = null;
  /** the marked ones that still have to be started */
  const line: string[] = [];
  let working = false;
  /** why each waiting try may not start: said once in the log, when it changes */
  const gates = new Map<string, string>();
  let pause: ContinuePause | null | undefined;

  const unattended = (job: Promise<void>): void => void job.catch((e: unknown) => h.log('warn', 'automatic continue: a start threw', errText(e)));
  const movedAt = (tr: TransferRecord): number => tr.handedAt ?? tr.createdAt;
  const id8 = (tr: TransferRecord): object => ({ transfer: tr.info.id, task: tr.info.taskId.slice(0, 8) });

  /** How the request of a move ended; null = not yet. */
  function ended(tr: TransferRecord): 'woke' | ContinueRefusal | null {
    if (starting === tr.info.id || line.includes(tr.info.id)) return null;
    const ring = h.side()?.ringOf(tr.info.toAccountId, tr.info.taskId);
    if (!ring) return 'lost';
    return ring.state === 'woke' ? 'woke' : ring.why;
  }

  function goesOn(tr: TransferRecord): void {
    delete tr.auto;
    delete tr.retry;
    delete tr.info.notStarted;
    finishTransfer(tr, 'done', 'transfer.auto_continued', h.now());
    h.removeNotice(`awaiting:${tr.info.id}`);
    h.activity('transfer_auto_continued', tr);
    h.notice(`auto:${tr.info.id}`, 'auto_continued', tr);
    h.changed();
  }

  function waits(tr: TransferRecord, why: ContinueRefusal): void {
    const t = h.now();
    const tries = tr.retry ? tr.retry.attempts + 1 : 0;
    const first = !tr.retry;
    if (tr.auto) {
      delete tr.auto;
      tr.info.state = 'awaiting_user';
      tr.info.detail = 'transfer.awaiting_takeover';
      tr.info.updatedAt = t;
      h.notice(`awaiting:${tr.info.id}`, 'transfer_awaiting', tr);
    }
    tr.info.notStarted = why;
    // every start is in the activity list, also one of a later try
    if (first || why === 'no_turn' || why === 'lost') h.activity('auto_continue_failed', tr, { detail: `continue.why.${why}` });
    const until = movedAt(tr) + LIMITS.retryWindowMs;
    const nextAt = t + (LIMITS.retryMs[tries] ?? Infinity);
    if (MAY_CHANGE.includes(why) && nextAt < until) tr.retry = { until, nextAt, attempts: tries, inFlight: null };
    else if (tr.retry) giveUp(tr, tries);
    h.log('info', 'automatic continue: the move waits for the user', { ...id8(tr), why, tries, nextAt: tr.retry?.nextAt ?? null });
    h.changed();
  }

  function giveUp(tr: TransferRecord, tries: number): void {
    delete tr.retry;
    if (tries) h.activity('auto_continue_gave_up', tr, { n: tries });
    h.log('info', 'automatic continue: no more tries', { ...id8(tr), tries });
    h.changed();
  }

  /** Why this one is not tried again now; null = it can be. */
  function gate(tr: TransferRecord, st: AppState): string | null {
    const s = h.settings();
    const view = h.side()?.view();
    if (!s.transfer.enabled) return 'moves are switched off';
    if (!view || view.paused || view.problem) return 'not now';
    const target = st.accounts.find((a) => a.id === tr.info.toAccountId);
    if (!target || !canBeTarget(s, target) || !accountEnabled(s, target.id)) return 'the account';
    if (target.health === 'exhausted' || (target.blockedUntil !== null && target.blockedUntil > h.now())) return 'the account is at a limit';
    if (h.draftWaits(target.id)) return 'a draft waits there';
    if (h.works(tr.info.taskId)) return 'a copy works';
    return h.away() ? null : 'the user is here';
  }

  async function start(tr: TransferRecord, stillOk: () => boolean): Promise<WakeResult> {
    starting = tr.info.id;
    h.log('info', 'automatic continue: starts it again', { ...id8(tr), n: (tr.retry?.attempts ?? -1) + 1 });
    try {
      return await h.side()!.startAgain(tr.info.toAccountId, tr.info.taskId, { stillOk, sleep: h.sleep });
    } catch (e) {
      h.log('warn', 'automatic continue: starting it threw', errText(e));
      return { result: 'no_app' };
    } finally {
      starting = null;
    }
  }

  /** `rang` is not an end: what comes of it is seen with the next passes. */
  function startEnded(tr: TransferRecord, r: WakeResult): void {
    if (r.result === 'refused') waits(tr, r.why);
    else if (r.result === 'no_app') waits(tr, 'silent');
  }

  /** The user closed the card during a try. When Claude already got it, that start still gets its line in the list. */
  function takeBack(tr: TransferRecord): void {
    const { toAccountId: account, taskId: task } = tr.info;
    const state = h.side()?.ringOf(account, task)?.state;
    if (state === 'started' || state === 'woke') h.activity('transfer_auto_continue', tr);
    h.side()?.drop(account, task);
  }

  async function tryAgain(tr: TransferRecord): Promise<void> {
    const wanted = (): boolean => tr.info.state === 'awaiting_user' && !!tr.retry;
    tr.retry!.inFlight = { startedAt: h.now() };
    h.changed();
    const r = await start(tr, () => wanted() && gate(tr, h.state()) === null);
    if (!wanted()) takeBack(tr);
    else if (r.result === 'aborted') tr.retry!.inFlight = null; // the user came back: that was no try
    else startEnded(tr, r);
    h.changed();
  }

  async function work(): Promise<void> {
    if (working) return;
    working = true;
    try {
      while (line.length) {
        const tr = h.transfers().find((x) => x.info.id === line[0]);
        const wanted = (): boolean => tr?.info.state === 'running' && tr.auto === true;
        while (starting) await h.sleep(500); // a try of the pass above comes to its end first
        const r = tr && wanted() ? await start(tr, wanted) : null;
        line.shift();
        if (!tr || !r) continue;
        startEnded(tr, r);
        for (let ms = 0; ms < NEXT_MS && line.length && h.side()?.ringOf(tr.info.toAccountId, tr.info.taskId)?.state === 'ringing'; ms += 500) await h.sleep(500);
      }
    } finally {
      working = false;
    }
  }

  /** The account whose conversations a click wants to start. */
  function claudeAccount(accountId: string): ContinueSide {
    const acc = h.state().accounts.find((a) => a.id === accountId);
    const side = h.side();
    if (!acc) throw new Error('continue.unknown_account');
    if (acc.provider !== 'claude' || !side) throw new Error('continue.not_supported');
    if (!side.on()) throw new Error('continue.off');
    // (the user's permission for moves does not matter here: the conversations stay in their own account)
    if (!couldBeTarget(h.settings(), acc) || acc.id.endsWith(':unavailable')) throw new Error('continue.account_unavailable');
    if (acc.health === 'exhausted' || (acc.blockedUntil !== null && acc.blockedUntil > h.now())) throw new Error('continue.account_blocked');
    if (h.draftWaits(acc.id)) throw new Error('continue.draft_waits');
    return side;
  }

  return {
    handedOver(tr, result) {
      if (result.state === 'running' && result.detail === 'transfer.auto_continue') tr.auto = true;
      else if (result.state === 'awaiting_user' && result.notStarted) waits(tr, result.notStarted);
    },

    pass(st) {
      const side = h.side();
      const now = side?.view().paused ?? null;
      if (pause !== undefined && now !== pause && (now === 'silent' || now === 'no_turn')) {
        h.activity('continue_paused', null, { detail: `continue.paused.${now}` });
        h.notice(`continue-paused:${h.now()}`, 'continue_paused', null, { detail: `continue.paused.${now}` });
      }
      pause = now;

      for (const tr of h.transfers()) {
        if (tr.info.state === 'running' ? tr.auto : tr.info.state === 'awaiting_user' && tr.retry?.inFlight) {
          const how = ended(tr);
          if (how === 'woke') goesOn(tr);
          else if (how) waits(tr, how);
          continue;
        }
        if (tr.info.state !== 'awaiting_user') {
          if (!tr.retry) continue;
          if (tr.retry.inFlight) takeBack(tr);
          delete tr.retry;
          h.changed();
          continue;
        }
        if (!tr.retry && !tr.info.notStarted) continue;
        if (wentOn(tr, h.lastTurn(tr))) {
          delete tr.retry;
          delete tr.info.notStarted;
          h.takenOver(tr);
        } else if (tr.retry && (!side?.on() || h.now() >= tr.retry.until)) {
          giveUp(tr, tr.retry.attempts);
        }
      }

      const due = h.transfers().filter((x) => x.retry && !x.retry.inFlight && h.now() >= x.retry.nextAt).sort((a, b) => a.retry!.nextAt - b.retry!.nextAt);
      for (const id of [...gates.keys()]) if (!due.some((x) => x.info.id === id)) gates.delete(id);
      let next: TransferRecord | null = null;
      for (const tr of due) {
        const why = gate(tr, st);
        if (gates.get(tr.info.id) !== String(why)) h.log('info', 'automatic continue: next try', { ...id8(tr), reason: why });
        gates.set(tr.info.id, String(why));
        if (why === null) next ??= tr;
      }
      if (next && !starting && !working && !h.transfers().some((x) => x.retry?.inFlight)) unattended(tryAgain(next));
    },

    continueMarked(accountId, taskIds) {
      const side = claudeAccount(accountId);
      const waiting = [...new Set(taskIds)].flatMap((id) => h.transfers().find((tr) => tr.info.taskId === id && tr.info.toAccountId === accountId && canBeStarted(tr, side)) ?? []);
      if (!waiting.length) throw new Error('continue.nothing');
      for (const tr of waiting) {
        delete tr.retry;
        delete tr.info.notStarted;
        tr.info.state = 'running';
        tr.info.detail = 'transfer.auto_continue';
        tr.info.updatedAt = h.now();
        tr.auto = true;
        h.removeNotice(`awaiting:${tr.info.id}`);
        line.push(tr.info.id);
      }
      h.activity('continue_marked', accountId, { n: waiting.length });
      h.changed();
      unattended(work());
    },

    async tryOut(accountId, taskId) {
      const side = claudeAccount(accountId);
      const r = await side.startAgain(accountId, taskId, { stillOk: () => true, sleep: h.sleep });
      if (r.result !== 'rang') throw new Error(`continue.why.${r.result === 'refused' ? r.why : 'silent'}`);
      for (let ring = side.ringOf(accountId, taskId); ring; ring = side.ringOf(accountId, taskId)) {
        if (ring.why) throw new Error(`continue.why.${ring.why}`);
        if (ring.state === 'woke') return h.activity('continue_tried', accountId);
        await h.sleep(1000);
      }
    },
  };
}

/**
 * Can a click start it? It waits for the user in the Claude app, after a limit, with the conversation itself (no
 * draft). One that works without asking is not offered as long as the option for those is off, and one whose folder is
 * gone cannot start before the user chooses a folder in the app.
 */
export const canBeStarted = (tr: TransferRecord, side: ContinueSide | null): boolean =>
  !!side?.on() && tr.info.state === 'awaiting_user' && tr.info.method === 'claude_desktop' && tr.limitAt !== null && !isDraftRecord(tr) && tr.info.detail !== 'transfer.folder_gone'
  && !tr.retry?.inFlight && (tr.info.notStarted !== 'mode' || side.view().allowBypass);

/** The card, the row and the tray. */
export async function continueAction(side: ContinueSide | null, a: ContinueAction): Promise<void> {
  if (!side) throw new Error('continue.not_supported');
  switch (a.type) {
    case 'continue.check': return side.check();
    case 'continue.enable': return side.enable();
    case 'continue.disable': return side.disable();
    case 'continue.repair': return side.repair();
    case 'continue.pause': return side.pause(a.paused);
    case 'continue.bypass': return side.allowBypass(a.allow);
  }
}
