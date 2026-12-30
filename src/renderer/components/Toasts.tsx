import { useState } from 'preact/hooks';
import type { AppState, TransferInfo } from '../../shared/contract.ts';
import { isPending, pendingTransfer, type Notice, type Toast } from '../toastList.ts';
import { useApp } from '../ctx.ts';
import { accountBlocked, accountLabel, agoText, earliestReset, findTask, firstTarget, noticeSource, providerOf, resetText, secondsLeft, targetName, taskIn } from '../format.ts';
import { maybeKey, type T } from '../i18n.ts';
import { IconCopy } from './icons.tsx';
import { Bdi, Button, Check, Rich } from './primitives.tsx';
import { Msg } from './Msg.tsx';
import { allowMoves } from './AccountBits.tsx';
import { NotStarted, OriginalNote } from './AutoContinue.tsx';
import { FolderGone, folderGone } from './FolderGone.tsx';
import { askedCompany, ConsentCard, MoveWhat } from './MoveConsent.tsx';
import { asksAboutSettings, SettingsCard } from './SeatSettings.tsx';
import { UpdateCard } from './Update.tsx';

export { deriveToasts, STICKY, isPending, pendingTransfer, updateToast, type Toast } from '../toastList.ts';

function Ring({ left, total }: { left: number; total: number }) {
  const r = 13;
  const c = 2 * Math.PI * r;
  const frac = total > 0 ? Math.max(0, Math.min(1, left / total)) : 0;
  return (
    <span class="ring" aria-hidden="true">
      <svg width="32" height="32" viewBox="0 0 32 32">
        <circle cx="16" cy="16" r={r} class="ring__track" />
        <circle cx="16" cy="16" r={r} class="ring__fill" style={{ strokeDasharray: c, strokeDashoffset: c * (1 - frac) }} transform="rotate(-90 16 16)" />
      </svg>
      <span class="ring__n num">{left}</span>
    </span>
  );
}

function Head({ tone, label, at }: { tone: string; label: string; at: number | null }) {
  const { t, now } = useApp();
  return (
    <div class="toast__head">
      <span class={`dot dot--${tone}`} aria-hidden="true" />
      <span class={`toast__kind toast__kind--${tone}`}>{label}</span>
      {at !== null ? <span class="toast__time">{agoText(t, at, now)}</span> : null}
    </div>
  );
}

function limitBody(t: T, state: AppState, notice: Notice, now: number) {
  const src = noticeSource(notice);
  const task = findTask(state, notice.taskId, src);
  const p = notice.params ?? {};
  const taskTitle = typeof p.task === 'string' && p.task ? p.task : task?.title ?? null;
  if (!taskTitle) return { title: null, sub: null, target: null as string | null, allow: null as string | null, pending: null as TransferInfo | null, from: null as string | null, nameOf: (id: string) => accountLabel(state, id) };
  const account = task ? accountLabel(state, task.accountId) : typeof p.account === 'string' ? p.account : '';
  const title = <Rich text={(x) => t('notice.limit_task', x)} params={{ task: taskTitle, account }} />;
  const byId = typeof p.transferId === 'string' ? state.transfers.find((x) => x.id === p.transferId && isPending(x)) ?? null : null;
  const pending = byId ?? pendingTransfer(state, notice.taskId, src);
  const noTarget = notice.text === 'notice.limit_no_target';
  const target = noTarget ? null : pending ? pending.toAccountId : task ? (firstTarget(state, task)?.id ?? null) : null;
  const reset = typeof p.reset === 'number' ? p.reset : task ? earliestReset(state, task.accountId) : null;
  // the account the move starts from (the copy this notice is about)
  const from = task?.accountId ?? src;
  const nameOf = (id: string): string => {
    const acc = state.accounts.find((a) => a.id === id);
    return acc ? targetName(state, acc, from ? providerOf(state, from) : null) : accountLabel(state, id);
  };
  // the user chose to be told only, or there is no other account; or the account it could go to is not allowed yet
  const tell = notice.text === 'notice.limit_tell';
  const allow = notice.text === 'notice.limit_not_allowed' && typeof p.toId === 'string' ? p.toId : null;
  const sub = allow ? (
    <Rich text={(x) => t('notice.limit_allow', x)} params={{ to: nameOf(allow) }} />
  ) : tell ? (
    t('notice.limit_wait', { reset: resetText(t, reset, now) })
  ) : target ? (
    <Rich text={(x) => t('notice.limit_target', x)} params={{ to: nameOf(target) }} />
  ) : (
    t('notice.limit_no_target', { reset: resetText(t, reset, now) })
  );
  return { title, sub, target: tell || allow ? null : target, allow, pending, from, nameOf };
}

/**
 * Two or more desktop hand-overs to one account that wait for the user, as ONE card. Those that the
 * automatic continue can start (`canStart`) are marked by default, and "Continue marked" starts them one after
 * the other (tasks.continue); "Close" dismisses each awaiting notice, which settles those hand-overs.
 */
function AwaitingGroupCard({ toast, onHide }: { toast: Extract<Toast, { kind: 'awaiting_group' }>; onHide(key: string): void }) {
  const { t, state, dispatch, copy } = useApp();
  const [off, setOff] = useState<string[]>([]);
  const [copied, setCopied] = useState(false);
  const target = state.accounts.find((a) => a.id === toast.to) ?? null;
  const supported = toast.transfers.some((tr) => tr.canStart);
  // a target at its usage limit cannot continue anything now
  const blocked = !!target && accountBlocked(target, state.now);
  const rows = toast.transfers.map((tr) => {
    const task = taskIn(state, tr.toAccountId, tr.taskId) ?? findTask(state, tr.taskId, tr.fromAccountId);
    const notice = toast.notices.find((n) => n.params?.transferId === tr.id);
    const title = task?.title ?? (typeof notice?.params?.task === 'string' ? notice.params.task : tr.taskId.slice(0, 8));
    return { tr, title, on: !!tr.canStart && !off.includes(tr.taskId) };
  });
  const marked = rows.filter((r) => r.on).map((r) => r.tr.taskId);
  const prompt = toast.transfers.find((x) => x.prompt)?.prompt || state.settings.transfer.continuePrompt;
  const to = accountLabel(state, toast.to);
  return (
    <div class="toast toast--group" role="alert" data-solid data-act="awaiting-group">
      <div class="toast__body">
        <Head tone="transfer" label={t('awaiting.group_label')} at={Math.max(...toast.transfers.map((x) => x.updatedAt))} />
        <p class="toast__text">
          <Rich text={(p) => t('awaiting.group_title', p)} params={{ n: toast.transfers.length, to }} />
        </p>
        <ul class="glist">
          {rows.map((r) => (
            <li class={`glist__row${supported && !r.tr.canStart ? ' is-off' : ''}`} key={r.tr.id}>
              {supported ? (
                <Check
                  checked={r.on}
                  disabled={!r.tr.canStart}
                  label={t('mark.task')}
                  act="group-mark"
                  onChange={(next) => setOff((o) => (next ? o.filter((x) => x !== r.tr.taskId) : [...o, r.tr.taskId]))}
                />
              ) : null}
              <span class="ac-listed">
                <Bdi class="glist__title">{r.title}</Bdi>
                {r.tr.notStarted ? <span class="glist__state" data-act="not-started">{t(`continue.why.${r.tr.notStarted}`)}</span> : null}
                <FolderGone tr={r.tr} line="glist__state" />
              </span>
            </li>
          ))}
        </ul>
        {supported ? <p class={`toast__sub${blocked ? ' is-warn' : ''}`}>{t(blocked ? 'continue.account_blocked' : 'continue.mark_hint')}</p> : null}
        {/* at least one of them is retried while the user is away */}
        {toast.transfers.some((x) => x.retry) ? <p class="toast__sub toast__sub--retry" data-act="retry-note">{t('continue.retry')}</p> : null}
        <div class="toast__actions toast__actions--row">
          {supported ? (
            <Button
              variant="primary"
              data-act="group-continue"
              disabled={marked.length === 0 || blocked}
              onClick={() => {
                onHide(toast.key);
                dispatch({ type: 'tasks.continue', accountId: toast.to, taskIds: marked });
              }}
            >
              {t('awaiting.continue_marked')}
            </Button>
          ) : null}
          <Button
            variant={supported ? 'secondary' : 'primary'}
            icon={<IconCopy />}
            data-act="group-copy"
            onClick={async () => {
              // a refused copy (main rejects) does not say "Copied"
              try { await copy(prompt); } catch { return; }
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            }}
          >
            {copied ? t('notice.copied') : t('awaiting.copy')}
          </Button>
          <Button
            variant="ghost"
            data-act="group-close"
            onClick={(ev) => {
              onHide(toast.key);
              // dismissing each awaiting notice settles its hand-over
              for (const tr of toast.transfers) {
                const n = toast.notices.find((x) => x.params?.transferId === tr.id);
                dispatch({ type: 'notice.dismiss', id: n?.id ?? `awaiting:${tr.id}` }, ev);
              }
            }}
          >
            {t('awaiting.close')}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function ToastCard({ toast, onHide }: { toast: Toast; onHide(key: string): void }) {
  const { t, state, now, dispatch, copy } = useApp();
  const [copied, setCopied] = useState(false);

  if (toast.kind === 'countdown') {
    const tr = toast.transfer;
    const task = findTask(state, tr.taskId, tr.fromAccountId);
    const left = secondsLeft(tr.startsAt, now);
    const total = state.settings.transfer.countdownSec;
    const target = state.accounts.find((a) => a.id === tr.toAccountId);
    // no clock runs while the conversation finishes its work
    const waits = tr.detail === 'transfer.codex_queued' || tr.detail === 'transfer.task_finishing' ? tr.detail : null;
    return (
      <div class="toast toast--countdown" role="alert" data-solid>
        {waits ? null : <Ring left={left} total={total} />}
        <div class="toast__body">
          <Head tone="transfer" label={t('notice.transfer_countdown')} at={null} />
          <p class="toast__text">
            <Rich text={(p) => t('notice.countdown_body', p)} params={{ task: task?.title ?? tr.taskId, to: target ? targetName(state, target, providerOf(state, tr.fromAccountId)) : accountLabel(state, tr.toAccountId) }} />
          </p>
          <p class="toast__sub">
            {waits ? t(waits) : <Rich text={(p) => t('notice.countdown_in', p)} params={{ n: left }} />}
          </p>
        </div>
        <div class="toast__actions">
          <Button variant="secondary" onClick={(ev) => dispatch({ type: 'transfer.cancel', transferId: tr.id }, ev)}>
            {t('notice.cancel')}
          </Button>
        </div>
      </div>
    );
  }

  if (toast.kind === 'awaiting_group') return <AwaitingGroupCard toast={toast} onHide={onHide} />;
  if (toast.kind === 'update') return <UpdateCard update={toast.update} head={<Head tone="info" label={t('notice.kind.info')} at={null} />} />;

  if (toast.kind === 'awaiting') {
    const tr = toast.transfer;
    const task = findTask(state, tr.taskId, tr.fromAccountId);
    const prompt = tr.prompt || state.settings.transfer.continuePrompt;
    const target = state.accounts.find((a) => a.id === tr.toAccountId);
    const canContinue = !!tr.canStart && !!target && !accountBlocked(target, state.now);
    // a prefilled draft in the target app (one per target; the next one waits for it)
    const draft = tr.draft ?? null;
    const copyButton = (variant: 'primary' | 'secondary') => (
      <Button
        variant={variant}
        icon={<IconCopy />}
        onClick={async () => {
          try { await copy(prompt); } catch { return; } // refused = no "Copied"
          setCopied(true);
          setTimeout(() => setCopied(false), 1600);
        }}
      >
        {copied ? t('notice.copied') : t('notice.copy_prompt')}
      </Button>
    );
    return (
      <div class="toast toast--awaiting" role="alert" data-solid>
        <div class="toast__body">
          <Head tone="transfer" label={t('notice.transfer_awaiting')} at={tr.updatedAt} />
          <p class="toast__text">
            <Rich text={(p) => t('notice.awaiting_title', p)} params={{ task: task?.title ?? (typeof toast.notice?.params?.task === 'string' ? toast.notice.params.task : tr.taskId), to: accountLabel(state, tr.toAccountId) }} />
          </p>
          {/* a folder that is gone is what the app asks for first */}
          <FolderGone tr={tr} line="toast__sub is-warn" />
          <p class="toast__sub">{folderGone(tr) ? t('transfer.folder_gone_then') : maybeKey(t, tr.detail) || t('transfer.awaiting_takeover')}</p>
          {draft?.auto ? <p class="toast__sub" data-act="draft-auto">{t('draft.auto')}</p> : null}
          {draft && draft.behind > 0 ? <p class="toast__sub" data-act="draft-behind">{draft.behind === 1 ? t('draft.behind_one') : t('draft.behind_many', { n: draft.behind })}</p> : null}
          {draft && toast.reminder ? <p class="toast__sub is-warn" data-act="draft-reminder">{t('draft.reminder')}</p> : null}
          <NotStarted tr={tr} line="toast__sub" again="toast__sub toast__sub--retry" />
          <OriginalNote task={taskIn(state, tr.fromAccountId, tr.taskId)} line="toast__sub" />
          {draft ? (
            // bound to the transfer, so they work also when its notice is gone
            <div class="toast__actions toast__actions--row">
              <Button
                variant="primary"
                data-act="draft-sent"
                onClick={(ev) => {
                  onHide(toast.key);
                  dispatch({ type: 'transfer.sent', transferId: tr.id }, ev);
                }}
              >
                {t('handoff.draft_sent')}
              </Button>
              {copyButton('secondary')}
              <Button
                variant="quiet"
                data-act="draft-skip"
                onClick={(ev) => {
                  onHide(toast.key);
                  dispatch({ type: 'transfer.skip', transferId: tr.id }, ev);
                }}
              >
                {t('draft.skip')}
              </Button>
            </div>
          ) : (
          <div class="toast__actions toast__actions--row">
            {/* the automatic continue can start it by a click; then that is the primary action */}
            {canContinue ? (
              <Button
                variant="primary"
                data-act="awaiting-continue"
                onClick={() => {
                  onHide(toast.key);
                  dispatch({ type: 'tasks.continue', accountId: tr.toAccountId, taskIds: [tr.taskId] });
                }}
              >
                {t('awaiting.continue')}
              </Button>
            ) : null}
            {copyButton(canContinue ? 'secondary' : 'primary')}
            <Button
              variant="ghost"
              onClick={(ev) => {
                onHide(toast.key);
                // the awaiting id settles the hand-over even when its notice was evicted
                dispatch({ type: 'notice.dismiss', id: toast.notice?.id ?? `awaiting:${tr.id}` }, ev);
              }}
            >
              {t('notice.dismiss')}
            </Button>
          </div>
          )}
        </div>
      </div>
    );
  }

  const n = toast.notice;
  const dismiss = (ev?: Event) => {
    onHide(n.id);
    dispatch({ type: 'notice.dismiss', id: n.id }, ev);
  };

  if (askedCompany(n)) return <ConsentCard notice={n} head={<Head tone="transfer" label={t('notice.kind.transfer')} at={n.at} />} onHide={onHide} />;
  if (asksAboutSettings(n)) return <SettingsCard notice={n} head={<Head tone="warn" label={t('seat.settings.title')} at={n.at} />} onHide={onHide} onDismiss={dismiss} />;

  if (toast.kind === 'limit') {
    const { title, sub, target, allow, pending, from, nameOf } = limitBody(t, state, n, now);
    const to = target ?? allow;
    return (
      <div class="toast toast--limit" role="alert" data-solid>
        <div class="toast__body">
          <Head tone="warn" label={t('notice.kind.limit')} at={n.at} />
          <p class="toast__text">{title ?? <Msg text={n.text} params={n.params} />}</p>
          {sub ? <p class="toast__sub">{sub}</p> : null}
          {to && from ? <MoveWhat from={from} to={state.accounts.filter((a) => a.id === to)} /> : null}
          <div class="toast__actions toast__actions--row">
            {target && n.taskId ? (
              <Button
                variant="primary"
                onClick={(ev) => {
                  onHide(n.id);
                  // ask mode: confirm the parked transfer (the engine retires its notice); otherwise a manual move
                  if (pending) dispatch({ type: 'transfer.confirm', transferId: pending.id }, ev);
                  else {
                    dispatch({ type: 'transfer.request', taskId: n.taskId!, toAccountId: target, ...(from ? { fromAccountId: from } : {}) }, ev);
                    dispatch({ type: 'notice.dismiss', id: n.id }, ev);
                  }
                }}
              >
                <Rich text={(p) => t('notice.move_to', p)} params={{ to: nameOf(target) }} />
              </Button>
            ) : null}
            {/* the engine then goes on with this stop: it asks, or counts down */}
            {allow ? (
              <Button variant="primary" data-act="limit-allow" onClick={(ev) => {
                onHide(n.id);
                allowMoves({ state, dispatch }, allow, true, ev);
              }}>
                <Rich text={(p) => t('target.allow', p)} params={{ to: nameOf(allow) }} />
              </Button>
            ) : null}
            {/* dismissing an ask notice cancels its pending transfer in the engine */}
            <Button variant="ghost" onClick={dismiss}>
              {t('notice.dismiss')}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const tone = toast.kind === 'threshold' ? 'warn' : toast.kind === 'error' ? 'warn' : toast.kind === 'transfer' ? 'transfer' : 'info';
  return (
    <div class={`toast toast--${toast.kind}`} role={toast.kind === 'error' ? 'alert' : 'status'} data-solid>
      <div class="toast__body">
        <Head tone={tone} label={t(`notice.kind.${toast.kind}`)} at={n.at} />
        <p class="toast__text">
          <Msg text={n.text} params={n.params} />
        </p>
      </div>
      <div class="toast__actions">
        {n.text === 'engine.failed' ? (
          <Button variant="secondary" size="sm" onClick={() => dispatch({ type: 'refresh' })}>
            {t('notice.retry')}
          </Button>
        ) : (
          <Button variant="ghost" size="sm" onClick={dismiss}>
            {t('notice.dismiss')}
          </Button>
        )}
      </div>
    </div>
  );
}
