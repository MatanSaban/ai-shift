// What the interface shows of the automatic continue (src/shared/autoContinue.ts): its row and its card in the
// settings, why a moved conversation was not started by itself, and the note about the original conversation.
// A build that does not offer it sends no `state.autoContinue`: then there is no row and no card.
import './autoContinue.css';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { CONTINUE_LIMITS, CONTINUE_MIN_CLAUDE, continueSentence } from '../../shared/autoContinue.ts';
import { CHANNEL } from '../../shared/brand.ts';
import type { ContinueProblem, ContinueView, TaskState, TransferInfo } from '../../shared/contract.ts';
import { params } from '../bridge.ts';
import { useApp } from '../ctx.ts';
import { accountLabel, untilText } from '../format.ts';
import { Button, Check, Rich, Switch } from './primitives.tsx';

/** AI-Shift can put these right itself. For the others something has to change outside it first. */
const REPAIRABLE: readonly ContinueProblem[] = ['repair', 'taken'];

/** The row in the settings. */
export function AutoContinueRow() {
  const { state } = useApp();
  return state.autoContinue ? <Offered view={state.autoContinue} /> : null;
}

function Offered({ view }: { view: ContinueView }) {
  const { t, dispatch } = useApp();
  const [asking, setAsking] = useState(params.get('card') === '1');
  /** switched on since the panel opened: conversations that are open in the Claude app do not know it yet */
  const [fresh, setFresh] = useState(false);
  useEffect(() => dispatch({ type: 'continue.check' }), []);

  const problem = (p: ContinueProblem): string => t(`continue.problem.${p}`, { min: CONTINUE_MIN_CLAUDE, found: view.claudeVersion ?? '' });
  const trouble = view.failed ? t(view.on ? 'continue.failed.repair' : 'continue.failed', { detail: problem(view.failed) }) : view.problem ? problem(view.problem) : null;
  return (
    <>
      <div class="row row--top" data-act="auto-continue">
        <span class="row__label">
          {t('continue.title')}
          {view.busy ? <span class="row__hint" role="status">{t('continue.busy')}</span>
            : trouble ? <span class="row__hint is-warn" data-act="continue-problem">{trouble}</span>
            : view.on ? <span class="row__hint">{t('continue.today', { n: view.today, max: CONTINUE_LIMITS.total })}</span>
            : <span class="row__hint">{t('continue.about')}</span>}
          {view.on && view.paused ? <span class="row__hint is-warn" data-act="continue-paused">{t(`continue.paused.${view.paused}`)}</span> : null}
          {view.on && fresh ? <span class="row__hint">{t('continue.restart')}</span> : null}
        </span>
        <Switch
          label={t('continue.title')}
          checked={view.on}
          disabled={view.busy || (!view.on && view.problem !== null)}
          onChange={(on) => (on ? setAsking(true) : dispatch({ type: 'continue.disable' }))}
        />
      </div>
      {view.left.length ? (
        <div class="ac-more" data-act="continue-left">
          <p class="row__hint is-warn">{t('continue.left')}</p>
          {view.left.map((file) => <Path key={file}>{file}</Path>)}
        </div>
      ) : null}
      {asking && !view.on && !view.busy && !view.problem ? (
        <Card
          view={view}
          onYes={() => {
            setAsking(false);
            setFresh(true);
            dispatch({ type: 'continue.enable' });
          }}
          onNo={() => setAsking(false)}
        />
      ) : null}
      {view.on && !view.busy ? (
        <div class="ac-more">
          <div class="ac-actions">
            {view.problem ? (
              <Button size="sm" variant="primary" data-act="continue-fix" onClick={() => dispatch({ type: REPAIRABLE.includes(view.problem!) ? 'continue.repair' : 'continue.check' })}>
                {t(REPAIRABLE.includes(view.problem) ? 'continue.repair' : 'continue.again')}
              </Button>
            ) : null}
            <Button size="sm" variant="secondary" data-act="continue-pause" onClick={() => dispatch({ type: 'continue.pause', paused: !view.paused })}>
              {t(view.paused ? 'continue.resume' : 'continue.pause')}
            </Button>
          </div>
          <div class="ac-option">
            <Check checked={view.allowBypass} label={t('continue.bypass')} act="continue-bypass" onChange={(allow) => dispatch({ type: 'continue.bypass', allow })} />
            <span class="row__label">
              {t('continue.bypass')}
              <span class={`row__hint${view.allowBypass ? ' is-warn' : ''}`}>{t('continue.bypass.warn')}</span>
            </span>
          </div>
        </div>
      ) : null}
    </>
  );
}

const Path = ({ children }: { children: string }) => <bdi class="ac-path" dir="ltr">{children}</bdi>;

/** What the user agrees to. Nothing is written into Claude Code before the button of this card. */
function Card({ view, onYes, onNo }: { view: ContinueView; onYes(): void; onNo(): void }) {
  const { t } = useApp();
  const card = useRef<HTMLElement>(null);
  // it opens at the end of a long list: its first line comes to the top (only the list scrolls, never the page)
  useEffect(() => {
    const list = card.current?.closest('.settings');
    if (list) list.scrollTop += card.current!.getBoundingClientRect().top - list.getBoundingClientRect().top - 8;
  }, []);
  const part = (head: 'adds' | 'told' | 'away' | 'limits' | 'twice' | 'stop', body: ComponentChildren) => (
    <div class="ac-card__part">
      <h4 class="ac-card__head">{t(`continue.card.${head}`)}</h4>
      {body}
    </div>
  );
  return (
    <section class="ac-card" ref={card} aria-label={t('continue.card.title')} data-act="continue-card">
      <h3 class="ac-card__title">{t('continue.card.title')}</h3>
      <p>{t('continue.card.what')}</p>
      {part('adds', <><p>{t(`continue.card.adds.${view.route}`)}</p><Path>{view.place}</Path></>)}
      {part('told', <><p>{t('continue.card.told.text')}</p><blockquote class="ac-card__told" dir="ltr" lang="en">{continueSentence()}</blockquote></>)}
      {part('away', <p>{t('continue.card.away.text')}</p>)}
      {part('limits', <p><Rich text={(p) => t('continue.card.limits.text', p)} params={{ each: CONTINUE_LIMITS.perConversation, all: CONTINUE_LIMITS.total }} /></p>)}
      {part('twice', <p>{t('continue.card.twice.text')}</p>)}
      {part('stop', <p>{t('continue.card.stop.text')}</p>)}
      <div class="ac-actions">
        <Button variant="primary" data-act="continue-yes" onClick={onYes}>{t('continue.card.yes')}</Button>
        <Button variant="ghost" data-act="continue-no" onClick={onNo}>{t('continue.card.no')}</Button>
      </div>
    </section>
  );
}

/** A moved conversation that waits for the user: why it was not started by itself, and whether AI-Shift tries again. */
export function NotStarted({ tr, line, again }: { tr: TransferInfo; line: string; again: string }) {
  const { t } = useApp();
  if (tr.state !== 'awaiting_user' || !tr.notStarted) return null;
  return (
    <>
      <p class={line} data-act="not-started">{t(`continue.why.${tr.notStarted}`)}</p>
      {tr.retry ? <p class={again} data-act="retry-note">{t('continue.retry')}</p> : null}
    </>
  );
}

/**
 * The original of a conversation that was moved because of a limit. The Claude app can start it again by itself when
 * that limit resets, beside the moved one. AI-Shift cannot see whether that is ticked, so it says when it would be.
 */
export function OriginalNote({ task, line }: { task: TaskState | null; line: string }) {
  const { t, state, now } = useApp();
  const resetsAt = task?.limit?.resetsAt ?? null;
  if (!task || resetsAt === null || resetsAt <= now || state.accounts.find((a) => a.id === task.accountId)?.provider !== 'claude') return null;
  return (
    <p class={line} data-act="original-note">
      <Rich text={(p) => t('continue.original', p)} params={{ account: accountLabel(state, task.accountId), time: untilText(t, resetsAt, now) }} />
    </p>
  );
}

/** In the test channel any conversation can be tried, without a move: the last line of its move menu. */
export function TryToContinue({ task, onDone }: { task: TaskState; onDone(): void }) {
  const { t, state, dispatch } = useApp();
  if (CHANNEL !== 'test' || !state.autoContinue?.on || state.accounts.find((a) => a.id === task.accountId)?.provider !== 'claude') return null;
  return (
    <button
      type="button"
      role="menuitem"
      class="movemenu__item"
      data-act="continue-try"
      onClick={() => {
        onDone();
        dispatch({ type: 'continue.test', accountId: task.accountId, taskId: task.id });
      }}
    >
      {t('continue.try')}
    </button>
  );
}
