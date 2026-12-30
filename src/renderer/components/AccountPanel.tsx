import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { AccountState, TaskState, UsageWindow } from '../../shared/contract.ts';
import { useApp } from '../ctx.ts';
import { accountBlocked, canSignInAgain, hasSecondAccount, needsConnect, noSignIn, promptCopyOf, providerOf, targetName, textDir, toggleMarked, usageMode, waitingHere } from '../format.ts';
import { accountLabel, agoText, constrainedWindow, folderName, formatPercent, freshText, moveNeedsConfirm, moveTargets, openWhere, percentHealth, resetText, secondsLeft, untilText, windowLabel as windowName } from '../format.ts';
import { maybeKey, type Key } from '../i18n.ts';
import { searchWords, titleMatches, titleParts } from '../search.ts';
import { IconClose, IconCopy, IconMove, IconOpen, IconPlus, IconRefresh } from './icons.tsx';
import { AccountName, AllowMoves, allowMoves, RemoveAccount } from './AccountBits.tsx';
import { MoveWhat } from './MoveConsent.tsx';
import { SearchField } from './SearchField.tsx';
import { SeatSettings } from './SeatSettings.tsx';
import { NotStarted, OriginalNote, TryToContinue } from './AutoContinue.tsx';
import { FolderGone } from './FolderGone.tsx';
import { Bdi, Button, Check, Dot, IconButton, Meter, Num, Rich } from './primitives.tsx';

/** Details that are long explanations, shown in the notes list instead of the narrow detail column. */
const NOTE_KEY = /^(codex\.|surface\.(cli|desktop)_|usage\.needs_seat|seat\.wrong_account|provider\.failed)/;

function WindowRow({ w, stale }: { w: UsageWindow; stale: boolean }) {
  const { t, now } = useApp();
  const health = percentHealth(w.usedPercent, w.exhausted);
  return (
    <div class="win">
      <div class="win__head">
        <span class="win__label">
          <WindowName w={w} />
        </span>
        {w.usedPercent === null ? (
          <span class="win__pct win__pct--none">{t('usage.unknown')}</span>
        ) : (
          <Num class={`win__pct${health === 'warn' ? ' is-warn' : ''}`} w="3.4ch">{formatPercent(w.usedPercent)}</Num>
        )}
      </div>
      <Meter percent={w.usedPercent} health={health} stale={stale} size="md" />
      <div class={`win__reset${w.exhausted ? ' is-strong' : ''}`}>{resetText(t, w.resetsAt, now)}</div>
    </div>
  );
}

/** Window name; a model name goes into its own isolate. */
function WindowName({ w }: { w: UsageWindow }) {
  const { t } = useApp();
  if (w.model && (w.kind === 'weekly_model' || w.kind === 'weekly' || w.windowMinutes === 10080)) {
    return <Rich text={(p) => t('window.weekly_model', p)} params={{ model: w.model }} />;
  }
  if (w.model && w.kind === 'session' && w.windowMinutes && w.windowMinutes % 60 === 0) {
    return <Rich text={(p) => t('window.session_model', p)} params={{ h: w.windowMinutes / 60, model: w.model }} />;
  }
  return <>{windowName(t, w)}</>;
}

/**
 * A conversation that is still working (also its background agents) is not moved: this says why.
 * The check runs on the click with the live status, so a task that turns running while the menu is open
 * gets it too.
 */
function RunningWarning({ task, toId, onCancel }: { task: TaskState; toId: string; onCancel(): void }) {
  const { t, state } = useApp();
  const target = state.accounts.find((a) => a.id === toId);
  const to = target ? targetName(state, target, providerOf(state, task.accountId)) : accountLabel(state, toId);
  return (
    <div class="runwarn" role="alertdialog" aria-label={t('move.running.title')} data-act="running-warning" data-task={task.id}>
      <div class="runwarn__head">
        <span class="dot dot--warn" aria-hidden="true" />
        <span class="runwarn__title">{t('move.running.title')}</span>
        <span class="sep">·</span>
        <span class="runwarn__to">
          <Rich text={(p) => t('move.running.target', p)} params={{ to }} />
        </span>
      </div>
      <p class="runwarn__body">{t('move.running.body')}</p>
      <div class="runwarn__actions">
        <Button size="sm" variant="primary" data-act="running-cancel" onClick={onCancel}>
          {t('move.running.cancel')}
        </Button>
      </div>
    </div>
  );
}

/** Marking. `mark` is null in accounts where nothing waits that AI-Shift can start; `can` = this one does. */
type MarkProps = { can: boolean; on: boolean; set(on: boolean): void } | null;

/** Copies the conversation's hand-over prompt (also after it was moved); "Copied" for a moment. */
function CopyPrompt({ task }: { task: TaskState }) {
  const { t, copyPrompt } = useApp();
  const [shown, setShown] = useState<'idle' | 'busy' | 'copied' | 'failed'>('idle');
  const [error, setError] = useState<string | null>(null);
  const mode = promptCopyOf(task);
  const disabled = mode === 'none' || shown === 'busy';
  // a disabled button shows no tooltip of its own: the wrapper carries the reason
  const tip = mode === 'none' ? t('task.copy_unavailable') : shown === 'failed' && error ? `${t('task.copy_failed')}: ${maybeKey(t, error)}` : t('task.copy_prompt');
  return (
    <span class="task__copy" title={tip} data-act="task-copy-wrap">
      <Button
        size="sm"
        variant="quiet"
        class={shown === 'copied' ? 'is-copied' : shown === 'failed' ? 'is-failed' : ''}
        icon={<IconCopy />}
        data-act="task-copy"
        data-mode={mode}
        aria-label={tip}
        disabled={disabled}
        onClick={async () => {
          setShown('busy');
          const err = await copyPrompt(task.id, task.accountId);
          setError(err);
          setShown(err ? 'failed' : 'copied');
          setTimeout(() => setShown('idle'), err ? 2600 : 1600);
        }}
      >
        {shown === 'copied' ? t('notice.copied') : shown === 'failed' ? t('task.copy_failed') : null}
      </Button>
    </span>
  );
}

/** `words` = what a search looks for: its places in the title are marked. */
function TaskRow({ task, words, menuOpen, onMenu, mark, onAdd }: { task: TaskState; words: string[]; menuOpen: boolean; onMenu(open: boolean): void; mark: MarkProps; onAdd(): void }) {
  const ctx = useApp();
  const { t, now, state, dispatch } = ctx;
  const targets = moveTargets(state, task);
  // target picked for a task that is still running
  const [confirmTo, setConfirmTo] = useState<string | null>(null);
  const request = (toAccountId: string, ev?: Event) => {
    setConfirmTo(null);
    onMenu(false);
    // the account panel the click came from is the source (the same id can be under two accounts)
    dispatch({ type: 'transfer.request', taskId: task.id, toAccountId, fromAccountId: task.accountId }, ev);
  };
  const titleDir = textDir(task.title, state.settings.language === 'he' ? 'rtl' : 'ltr');
  const tr = task.transfer;
  const activeTr = tr && (tr.state === 'countdown' || tr.state === 'pending' || tr.state === 'running' || tr.state === 'awaiting_user');
  const canMove = task.transferable !== false && task.status !== 'moved' && !activeTr;
  return (
    <li class={`task task--${task.status}${menuOpen ? ' is-menu' : ''}`}>
      <div class="task__main">
        {mark ? <Check checked={mark.on} disabled={!mark.can} label={t('mark.task')} act="task-mark" onChange={mark.set} /> : null}
        <span class={`task__mark task__mark--${task.status}`} aria-hidden="true" />
        <div class="task__body">
          <div class="task__title" dir={titleDir} title={task.title}>
            <bdi dir={titleDir}>{titleParts(task.title, words).map((p) => (p.hit ? <mark>{p.text}</mark> : p.text))}</bdi>
          </div>
          <div class="task__meta">
            {task.status !== 'moved' || !tr ? (
              <>
                <span class={`task__status task__status--${task.status}`}>{t(`task.status.${task.status}`)}</span>
                <span class="sep">·</span>
              </>
            ) : null}
            <Bdi class="task__folder">{folderName(task.cwd)}</Bdi>
            <span class="sep">·</span>
            <span>{agoText(t, task.lastActivityAt, now)}</span>
          </div>
          {task.status === 'limit_stopped' && task.limit && !activeTr ? (
            // a fresh usage reading after the stop shows the limit lifted (e.g. the plan was renewed)
            task.limit.supersededAt !== undefined
              ? <div class="task__note" data-act="limit-lifted">{t('task.limit_lifted')}</div>
              : <div class="task__note">{t('task.limit_resets', { reset: resetText(t, task.limit.resetsAt, now) })}</div>
          ) : null}
          {task.note ? <div class="task__note">{maybeKey(t, task.note)}</div> : null}
          {tr ? <TransferLine task={task} /> : null}
          {task.status === 'moved' ? <div class="task__movednote">{t('task.moved_note')}</div> : null}
          {task.status === 'moved' ? <OriginalNote task={task} line="task__movednote" /> : null}
        </div>
        <div class="task__actions">
          <Button size="sm" variant={menuOpen ? 'secondary' : 'quiet'} icon={<IconMove dir />} data-act="task-move" disabled={!canMove} aria-expanded={menuOpen} onClick={() => {
            setConfirmTo(null);
            onMenu(!menuOpen);
          }} class={task.status === 'limit_stopped' && canMove ? 'is-attn' : ''}>
            {t('task.move')}
          </Button>
          <CopyPrompt task={task} />
          <IconButton label={t('task.open')} onClick={() => dispatch({ type: 'task.open', taskId: task.id, accountId: task.accountId })} class="ibtn--sm">
            <IconOpen />
          </IconButton>
        </div>
      </div>
      {menuOpen && confirmTo ? (
        <RunningWarning task={task} toId={confirmTo} onCancel={() => setConfirmTo(null)} />
      ) : menuOpen ? (
        <div class="movemenu" role="menu" aria-label={t('task.move_to')}>
          <span class="movemenu__label">{t('task.move_to')}</span>
          {targets.length === 0 ? <span class="movemenu__none">{t(hasSecondAccount(state) ? 'task.no_targets' : 'task.one_account')}</span> : null}
          {hasSecondAccount(state) ? null : (
            <Button size="sm" variant="secondary" icon={<IconPlus size={14} />} data-act="menu-add" onClick={onAdd}>
              {t('bar.add')}
            </Button>
          )}
          {targets.map(({ account, available, reason }) => {
            const w = constrainedWindow(account);
            const where = openWhere(account);
            const name = targetName(state, account, providerOf(state, task.accountId));
            // one click allows moves to the account, the next one moves
            const ask = reason === 'not_allowed';
            return (
              <button
                type="button"
                role="menuitem"
                class="movemenu__item"
                data-act={ask ? 'target-allow' : 'move-target'}
                disabled={!available && !ask}
                onClick={(ev) => {
                  if (ask) return allowMoves(ctx, account.id, true, ev);
                  // the live status decides: a running conversation is not moved
                  if (moveNeedsConfirm(task)) setConfirmTo(account.id);
                  else request(account.id, ev);
                }}
              >
                <span class="movemenu__row">
                  <Dot health={account.health} />
                  <Bdi class="movemenu__name">{name}</Bdi>
                  <span class="movemenu__info">
                    {reason === 'blocked' ? t('task.target_blocked') : reason === 'disabled' ? t('task.target_disabled') : reason === 'unavailable' ? t('task.target_unavailable') : ask ? t('task.target_not_allowed') : w ? <Num>{formatPercent(w.usedPercent)}</Num> : null}
                  </span>
                </span>
                {ask ? <span class="movemenu__where is-allow"><Rich text={(p) => t('target.allow', p)} params={{ to: name }} /></span> : where ? <span class="movemenu__where">{t(`move.opens.${where}`)}</span> : null}
              </button>
            );
          })}
          <MoveWhat from={task.accountId} to={targets.filter((x) => x.available || x.reason === 'not_allowed').map((x) => x.account)} />
          <TryToContinue task={task} onDone={() => onMenu(false)} />
        </div>
      ) : null}
    </li>
  );
}

/** Reasons that say more than "cancelled". */
const WHY_CANCELLED: Key[] = ['transfer.queue_stale', 'transfer.draft_skipped', 'transfer.draft_ended', 'transfer.limit_cleared'];

function TransferLine({ task }: { task: TaskState }) {
  const { t, now, state, dispatch } = useApp();
  const tr = task.transfer!;
  const to = accountLabel(state, tr.toAccountId);
  let text: string | JSX.Element;
  switch (tr.state) {
    case 'pending':
      text = t('transfer.state.pending');
      break;
    case 'countdown':
      if (tr.detail === 'transfer.codex_queued' || tr.detail === 'transfer.task_finishing') {
        text = t(tr.detail);
        break;
      }
      if (tr.startsAt === null) {
        text = t('transfer.state.pending');
        break;
      }
      text = <Rich text={(p) => t('transfer.state.countdown', p)} params={{ n: secondsLeft(tr.startsAt, now) }} />;
      break;
    case 'running':
      // an automatic continue waits for AI-Shift's hook
      text = tr.detail === 'transfer.auto_continue' ? <Rich text={(p) => t('transfer.auto_continue', p)} params={{ to }} /> : t('transfer.state.running');
      break;
    case 'awaiting_user':
      // a prefilled draft that waits for the user to send it
      text = tr.draft ? t('draft.waiting') : t('transfer.state.awaiting_user');
      break;
    case 'cancelled':
      text = t(WHY_CANCELLED.find((k) => k === tr.detail) ?? 'transfer.state.cancelled');
      break;
    case 'done':
      if (tr.detail === 'transfer.auto_continued') {
        text = t('transfer.auto_continued');
        break;
      }
      // a terminal hand-over is done once the window opened: say where, never "moving..."
      text = tr.detail === 'transfer.opened_terminal' ? <Rich text={(p) => t('transfer.state.opened_terminal', p)} params={{ to }} /> : <Rich text={(p) => t('transfer.state.done', p)} params={{ to }} />;
      break;
    default:
      text = t(`transfer.state.${tr.state}`);
  }
  const live = tr.state === 'countdown' || tr.state === 'pending' || tr.state === 'running' || tr.state === 'awaiting_user';
  // a waiting draft can be released from here too (also when its toast / notice is gone)
  const draft = tr.state === 'awaiting_user' && tr.draft ? tr.draft : null;
  return (
    <>
    <div class={`task__transfer task__transfer--${tr.state}`}>
      <span class={`dot ${live ? 'dot--transfer' : tr.state === 'failed' ? 'dot--warn' : 'dot--unknown'}`} aria-hidden="true" />
      <span>{text}</span>
      {tr.state !== 'done' ? (
        <>
          <span class="sep">·</span>
          <Bdi>{to}</Bdi>
        </>
      ) : null}
      {draft && draft.behind > 0 ? (
        <>
          <span class="sep">·</span>
          <span data-act="draft-behind">{t('draft.behind_short', { n: draft.behind })}</span>
        </>
      ) : null}
    </div>
    {draft ? (
      <div class="task__draft" data-act="draft-actions">
        <Button size="sm" variant="primary" data-act="draft-sent" onClick={(ev) => dispatch({ type: 'transfer.sent', transferId: tr.id }, ev)}>
          {t('handoff.draft_sent')}
        </Button>
        <Button size="sm" variant="quiet" data-act="draft-skip" onClick={(ev) => dispatch({ type: 'transfer.skip', transferId: tr.id }, ev)}>
          {t('draft.skip')}
        </Button>
      </div>
    ) : null}
    {/* a queued move has no toast of its own, so it is cancelled from here */}
    {tr.state === 'countdown' && tr.detail === 'transfer.codex_queued' ? (
      <div class="task__draft" data-act="queued-actions">
        <Button size="sm" variant="quiet" data-act="queued-cancel" onClick={(ev) => dispatch({ type: 'transfer.cancel', transferId: tr.id }, ev)}>
          {t('notice.cancel')}
        </Button>
      </div>
    ) : null}
    <NotStarted tr={tr} line="task__movednote" again="task__retry" />
    <FolderGone tr={tr} line="task__movednote" />
    </>
  );
}

/** Keys about a pending account that are problems, shown as their own warning line under the next step. */
const PENDING_PROBLEM = /^(account\.(duplicate|claude_app_missing|add_failed)|codex\.(not_installed|refused_.+)|surface\.desktop_.+)$/;

/** A pending account (added, nobody signed in yet): the next step in plain words, the main action, remove. */
function PendingBody({ account }: { account: AccountState }) {
  const { t, dispatch } = useApp();
  const codex = account.provider === 'codex';
  const fallback = codex ? 'account.pending_codex' : 'account.pending_claude';
  const keys = [account.seat.detail, account.usage.note].filter((x): x is string => !!x);
  const problem = keys.find((k) => PENDING_PROBLEM.test(k)) ?? account.seat.note ?? null;
  const stepKey = keys.find((k) => k === 'account.pending_claude' || k === 'account.pending_codex') ?? fallback;
  return (
    <div class="pending">
      <h3 class="eyebrow">{t('account.next_step')}</h3>
      <div class="pending__card">
        <p class="pending__step">{maybeKey(t, stepKey)}</p>
        {codex ? <p class="pending__line">{t('add.codex.2')}</p> : null}
        {codex ? <p class="pending__line">{t('seat.explain.2')}</p> : null}
        {problem ? (
          <p class="pending__problem" data-act="pending-problem">
            <span class="dot dot--warn" aria-hidden="true" />
            <span>{maybeKey(t, problem)}</span>
          </p>
        ) : null}
      </div>
      <div class="pending__actions">
        {codex ? (
          <Button variant="primary" data-act="connect" onClick={() => dispatch({ type: 'seat.connect', accountId: account.id })}>
            {t('usage.connect')}
          </Button>
        ) : (
          <Button variant="primary" icon={<IconOpen />} data-act="reopen" onClick={() => dispatch({ type: 'account.open', accountId: account.id })}>
            {t('account.reopen')}
          </Button>
        )}
        <span class="pending__remove">
          <RemoveAccount account={account} />
        </span>
      </div>
    </div>
  );
}

/**
 * The conversations of one account under their heading, with marking where something waits. `tasks` = the ones a search
 * leaves of them (else all), `words` = what it looks for; `children` stand between the heading and the list. `marks`
 * = the marked ones and their setter, where they outlive this list.
 */
export function TaskList({ account, tasks, words, title, children, onAdd, initialMenu, initialMark, marks }: { account: AccountState; tasks: TaskState[]; words: string[]; title: ComponentChildren; children?: ComponentChildren; onAdd(): void; initialMenu?: string | null; initialMark?: string | null; marks?: [string[], (ids: string[]) => void] }) {
  const { t, now, state, dispatch } = useApp();
  const [menu, setMenu] = useState<string | null>(initialMenu ?? null);
  // marked conversations, kept per panel (the panel is keyed by account: another account or a
  // closed panel starts empty); what no longer waits here drops out
  const waiting = waitingHere(state, account);
  const own = useState<string[]>(() => (initialMark ? waiting.slice(0, /^\d+$/.test(initialMark) ? Number(initialMark) : undefined) : []));
  const [marked, setMarked] = marks ?? own;
  const liveMarked = marked.filter((id) => waiting.includes(id));
  // a search leaves the marks as they are (the bar below counts them all); "mark all" is about what it shows
  const waitingShown = waiting.filter((id) => tasks.some((x) => x.id === id));
  const markWaiting = waitingShown.filter((id) => !liveMarked.includes(id));
  // a blocked account cannot continue anything now (marking stays)
  const blocked = accountBlocked(account, now);
  return (
    <>
      <h3 class="eyebrow eyebrow--tasks">
        {title} <Num class="eyebrow__count">{tasks.length}</Num>
        {markWaiting.length > 0 ? (
          <button type="button" class="linkbtn" data-act="mark-waiting" onClick={() => setMarked([...liveMarked, ...markWaiting])}>
            {t('mark.waiting')} <Num class="linkbtn__n">{waitingShown.length}</Num>
          </button>
        ) : null}
      </h3>
      {children}
      {account.tasks.length === 0 ? (
        <div class="empty">{t('panel.no_tasks')}</div>
      ) : tasks.length === 0 ? (
        <div class="empty" role="status" data-act="search-none">{t('search.none')}</div>
      ) : (
        <ul class="tasks">
          {tasks.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              words={words}
              menuOpen={menu === task.id}
              onAdd={onAdd}
              onMenu={(o) => setMenu(o ? task.id : null)}
              mark={waiting.length ? { can: waiting.includes(task.id), on: liveMarked.includes(task.id), set: (on) => setMarked(toggleMarked(liveMarked, task.id, on)) } : null}
            />
          ))}
        </ul>
      )}
      {liveMarked.length > 0 ? (
        <div class="markbar" role="region" aria-label={t('mark.count', { n: liveMarked.length })} data-act="markbar">
          <div class="markbar__text">
            <span class="markbar__count">
              <Rich text={(p) => t('mark.count', p)} params={{ n: liveMarked.length }} />
            </span>
            <span class={`markbar__hint${blocked ? ' is-warn' : ''}`}>{t(blocked ? 'continue.account_blocked' : 'continue.mark_hint')}</span>
          </div>
          <Button
            size="sm"
            variant="primary"
            data-act="continue-marked"
            disabled={blocked}
            onClick={() => {
              dispatch({ type: 'tasks.continue', accountId: account.id, taskIds: liveMarked });
              setMarked([]);
            }}
          >
            {t('mark.continue')}
          </Button>
          <Button size="sm" variant="ghost" data-act="clear-marked" onClick={() => setMarked([])}>
            {t('mark.clear')}
          </Button>
        </div>
      ) : null}
    </>
  );
}

export function AccountPanel({ account, phase, onClose, onAdd, initialMenu, onEditing, startEditing, initialMark, initialLeave }: { account: AccountState; phase: string; onClose(): void; onAdd(): void; initialMenu?: string | null; onEditing(on: boolean): void; startEditing?: boolean; initialMark?: string | null; initialLeave?: boolean }) {
  const { t, now, state, dispatch } = useApp();
  // a search in this account; without words every conversation is listed
  const [query, setQuery] = useState('');
  const words = searchWords(query);
  const u = account.usage;
  const label = accountLabel(state, account.id);
  const mode = usageMode(account);
  const pending = mode === 'pending';
  // "sign in again" was clicked while this plan was shown: the line about the browser stays until
  // the plan label changes, the seat is no longer connected, or the panel closes
  const again = canSignInAgain(account);
  const [againPlan, setAgainPlan] = useState<string | null>(null);
  const signingAgain = again && againPlan === (account.plan ?? '');
  // the line is the last thing in its column: scrolled to when the column is longer than the panel
  const againLine = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const col = signingAgain ? againLine.current?.closest('.panel__col') : null;
    if (col) col.scrollTop = col.scrollHeight;
  }, [signingAgain]);
  // provider state notes (codex.*, a program that is missing or was refused) from the seat and the surfaces, each once
  const notes = [...new Set([account.seat.detail, ...account.surfaces.map((x) => x.detail), account.seat.connected ? null : noSignIn(account)].filter((x): x is string => !!x && /^(codex\.|surface\.(cli|desktop)_|provider\.failed)/.test(x) || x === 'surface.no_cli'))];
  if (account.seat.note) notes.push(account.seat.note); // about the check of the sign-in, beside its last status
  return (
    <section class={`panel panel--account${pending ? ' panel--pending' : ''} layer is-${phase}`} data-solid aria-label={label} data-account={account.id}>
      <header class="panel__head">
        <div class="panel__title">
          <Dot health={pending ? 'unknown' : account.health} />
          <AccountName account={account} onEditing={onEditing} startEditing={startEditing} />
          {pending ? <span class="plan plan--pending">{t('account.pending')}</span> : null}
          {!pending && account.plan ? <span class="plan"><Bdi>{account.plan}</Bdi></span> : null}
          {account.health === 'exhausted' && account.blockedUntil ? (
            <span class="panel__blocked">
              <Rich text={(p) => t('panel.blocked_until', p)} params={{ time: untilText(t, account.blockedUntil, now) }} />
            </span>
          ) : null}
        </div>
        <div class="panel__tools">
          {pending ? null : (
            <Button size="sm" variant="secondary" icon={<IconOpen />} data-act="open-app" onClick={() => dispatch({ type: 'account.open', accountId: account.id })}>
              {t('panel.open_app')}
            </Button>
          )}
          <IconButton label={t('panel.refresh')} onClick={() => dispatch({ type: 'refresh', accountId: account.id })}>
            <IconRefresh />
          </IconButton>
          <IconButton label={t('panel.close')} onClick={onClose}>
            <IconClose />
          </IconButton>
        </div>
      </header>
      {pending ? <PendingBody account={account} /> : (
      <div class="panel__cols">
        <div class="panel__col panel__col--usage">
          <h3 class="eyebrow">{t('panel.usage')}</h3>
          <div class="wins">
            {u.windows.length === 0 && mode !== 'needs_seat' ? <div class="muted">{mode === 'loading' ? t('usage.loading') : t('usage.unavailable')}</div> : null}
            {u.windows.map((w) => (
              <WindowRow key={w.id} w={w} stale={u.stale} />
            ))}
          </div>
          {u.windows.length > 0 || u.dataAt !== null ? (
          <div class="source">
            <span>{t(`source.${u.source}`)}</span>
            <span class="sep">·</span>
            <span class={u.stale ? 'is-stale' : ''}>{freshText(t, u.dataAt, now)}</span>
          </div>
          ) : null}
          {mode === 'needs_seat' || needsConnect(account) ? (
            <div class="note note--seat">
              <div class="note__body">
                <span class="note__title">{account.seat.detail === 'seat.wrong_account' ? t('seat.wrong_account') : t('usage.needs_seat')}</span>
                {account.provider === 'claude' ? <span class="note__line">{t('seat.explain.live')}</span> : null}
                <span class="note__line">{account.provider === 'codex' ? t('seat.explain.codex') : t('seat.explain.claude')}</span>
                <span class="note__line">{t('seat.explain.2')}</span>
              </div>
              <Button size="sm" variant="primary" data-act="connect" onClick={() => dispatch({ type: 'seat.connect', accountId: account.id })}>
                {t('usage.connect')}
              </Button>
            </div>
          ) : u.note && u.note !== 'usage.loading' && u.note !== 'usage.needs_seat' && !notes.includes(u.note) ? (
            <div class="note">
              <span>{maybeKey(t, u.note)}</span>
            </div>
          ) : null}
          {notes.length > 0 ? (
            <ul class="notes">
              {notes.map((k) => (
                <li class="notes__row">
                  <span class="dot dot--warn" aria-hidden="true" />
                  <span>{maybeKey(t, k)}</span>
                </li>
              ))}
            </ul>
          ) : null}
          <SeatSettings account={account} />
          {hasSecondAccount(state) ? <AllowMoves account={account} /> : null}
          <h3 class="eyebrow">{t('panel.surfaces')}</h3>
          <ul class="surfaces">
            {account.surfaces.map((s) => (
              <li class="surface">
                <Dot health={s.ready ? 'ok' : 'unknown'} />
                <span class="surface__name">{t(`surface.${s.kind}`)}</span>
                <span class="surface__detail">
                  {s.detail && !NOTE_KEY.test(s.detail) ? <Bdi>{maybeKey(t, s.detail)}</Bdi> : s.ready ? t('surface.ready') : t('surface.not_ready')}
                </span>
              </li>
            ))}
            <li class="surface">
              <Dot health={account.seat.connected ? 'ok' : 'unknown'} />
              <span class="surface__name">{t('panel.seat')}</span>
              <span class="surface__detail">
                {account.seat.detail && !NOTE_KEY.test(account.seat.detail) ? <Bdi>{maybeKey(t, account.seat.detail)}</Bdi> : account.seat.connected ? t('panel.seat.connected') : t('panel.seat.missing')}
              </span>
            </li>
          </ul>
          {again || account.removable || account.disconnectable ? (
            <div class="leave">
              {again ? (
                <Button size="sm" variant="secondary" title={t('seat.again.tip')} data-act="connect-again" onClick={() => {
                  setAgainPlan(account.plan ?? '');
                  dispatch({ type: 'seat.connect', accountId: account.id });
                }}>
                  {t('seat.again')}
                </Button>
              ) : null}
              <RemoveAccount account={account} initial={initialLeave} />
            </div>
          ) : null}
          {signingAgain ? <p class="surfaces__line" role="status" ref={againLine} data-act="connect-again-note">{t('seat.explain.2')}</p> : null}
        </div>
        <div class="panel__col panel__col--tasks">
          <TaskList account={account} tasks={account.tasks.filter((x) => titleMatches(x.title, words))} words={words} title={t('panel.tasks')} onAdd={onAdd} initialMenu={initialMenu} initialMark={initialMark}>
            {account.tasks.length > 0 ? <SearchField value={query} onInput={setQuery} label={t('search.label.account')} /> : null}
          </TaskList>
        </div>
      </div>
      )}
    </section>
  );
}

