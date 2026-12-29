// New versions of the app: the lines in About, and the card. What happens is decided in src/main/update/updater.ts; here
// it gets its words and buttons. A click says one word (`UpdateVerb`) and nothing with it, and of a release only the
// version and the size are shown: they are signed, everything else on its page is for the browser.
import type { JSX } from 'preact';
import type { UpdateState } from '../../shared/ui-bridge.ts';
import { bridge } from '../bridge.ts';
import { useApp } from '../ctx.ts';
import { agoText } from '../format.ts';
import { updateRuns } from '../toastList.ts';
import { Button, Rich, Switch } from './primitives.tsx';

/** What the installer needs (ROOM in src/main/update/install.ts). */
const ROOM = '1.5 GB';

/** How far it is, in one sentence. Nothing after a check of an earlier day: About says when that was. */
function Sentence({ update: u }: { update: UpdateState }) {
  const { t } = useApp();
  switch (u.phase) {
    case 'checking': return <>{t('update.checking')}</>;
    case 'current': return <>{t('update.current')}</>;
    case 'available': return <>{t('update.available', { version: u.version ?? '' })}</>;
    case 'downloading': return <>{t('update.downloading', { percent: u.percent })}</>;
    case 'waiting': return <>{t(`update.waiting.${u.waitingFor ?? 'move'}`)}</>;
    case 'installing': return <>{t('update.installing')}</>;
    case 'updated': return <>{t('update.done', { version: u.version ?? '' })}</>;
    case 'failed': return <Rich text={(p) => t(`update.failed.${u.failure ?? 'network'}`, p)} params={{ size: ROOM }} />;
    default: return u.checkedAt === null ? <>{t('update.never')}</> : null;
  }
}

/** What to know before the click on "Update and restart"; or that this copy of the app has no such button. */
function Offer({ update: u }: { update: UpdateState }) {
  const { t } = useApp();
  if (u.byHand) return <>{t('update.by_hand')}</>;
  return <Rich text={(p) => t('update.available.hint', p)} params={{ size: `${Math.ceil((u.size ?? 0) / (1024 * 1024))} MB` }} />;
}

/** The buttons of a phase, on the card and in About alike. */
function Buttons({ update: u, size }: { update: UpdateState; size?: 'sm' }) {
  const { t, tellUpdater } = useApp();
  const page = () => void bridge.open('release');
  const notes = <Button size={size} data-act="update-notes" onClick={page}>{t('update.notes')}</Button>;
  switch (u.phase) {
    case 'available':
      if (u.byHand) return <Button size={size} variant="primary" data-act="update-page" onClick={page}>{t('update.page')}</Button>;
      return (
        <>
          <Button size={size} variant="primary" data-act="update-install" disabled={u.installPause} onClick={() => tellUpdater('install')}>{t('update.install')}</Button>
          {notes}
        </>
      );
    case 'downloading':
    case 'waiting':
      return <Button size={size} data-act="update-cancel" onClick={() => tellUpdater('cancel')}>{t('notice.cancel')}</Button>;
    case 'updated':
      return notes;
    case 'failed':
      // the offer is still there: the same version once more
      return u.version ? <Button size={size} variant="primary" data-act="update-retry" disabled={u.installPause} onClick={() => tellUpdater('install')}>{t('notice.retry')}</Button> : null;
    default:
      return null;
  }
}

/** In About, under the version. A build that never looks for new versions shows nothing of this. */
export function Updates() {
  const { t, now, state, dispatch, update: u, tellUpdater } = useApp();
  if (!u.supported) return null;
  return (
    <div class="updates" data-act="updates">
      <div class="row">
        <span class="row__label" data-act="update-state">
          <span><Sentence update={u} /></span>
          {u.checkedAt !== null ? <span class="row__hint">{t('update.checked', { when: agoText(t, u.checkedAt, now) })}</span> : null}
        </span>
        {updateRuns(u) ? null : <Button size="sm" data-act="update-check" disabled={u.phase === 'checking' || u.checkPause} onClick={() => tellUpdater('check')}>{t('update.check')}</Button>}
      </div>
      {u.phase === 'available' ? <p class="hint"><Offer update={u} /></p> : null}
      <div class="updates__actions"><Buttons update={u} size="sm" /></div>
      <div class="row">
        <span class="row__label">{t('update.auto')}</span>
        <Switch label={t('update.auto')} checked={state.settings.updates.check} onChange={(v) => dispatch({ type: 'settings.patch', patch: { updates: { check: v } } })} />
      </div>
      <p class="hint">{t('update.auto.hint')}</p>
    </div>
  );
}

/** When it comes up and when it goes is decided in main; "Not now" and "Dismiss" are words to the updater as well. */
export function UpdateCard({ update: u, head }: { update: UpdateState; head: JSX.Element }) {
  const { t, tellUpdater } = useApp();
  const failed = u.phase === 'failed';
  // Without a valid signature there is nothing to try again. And no way to the download page: whoever got into the
  // account on GitHub could bring up this very card, to make people install something by hand.
  const again = failed && !u.version && u.failure !== 'refused';
  return (
    <div class="toast toast--update" role={failed ? 'alert' : u.phase === 'downloading' ? undefined : 'status'} data-solid data-act="update-card">
      <div class="toast__body">
        {head}
        <p class="toast__text"><Sentence update={u} /></p>
        {u.phase === 'available' ? <p class="toast__sub"><Offer update={u} /></p> : null}
        {failed && u.failure !== 'installer' ? <p class="toast__sub">{t('update.failed.still')}</p> : null}
        {u.phase === 'installing' ? null : (
          <div class="toast__actions toast__actions--row">
            <Buttons update={u} />
            {again ? <Button variant="primary" data-act="update-retry" disabled={u.checkPause} onClick={() => tellUpdater('check')}>{t('notice.retry')}</Button> : null}
            {updateRuns(u) ? null : <Button variant="ghost" data-act="update-later" onClick={() => tellUpdater('later')}>{t(u.phase === 'available' ? 'update.later' : 'notice.dismiss')}</Button>}
          </div>
        )}
      </div>
    </div>
  );
}
