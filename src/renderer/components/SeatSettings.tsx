// The settings of one Claude account are not the main ones any more (contract: AccountState.seatSettings): nothing is
// put back without the user, who chooses which ones count there. As a card, and in the panel of the account.
import type { JSX } from 'preact';
import type { AccountState } from '../../shared/contract.ts';
import { useApp } from '../ctx.ts';
import type { Notice } from '../toastList.ts';
import { Msg } from './Msg.tsx';
import { Button } from './primitives.tsx';
import './moveSafety.css';

export const asksAboutSettings = (n: Notice): boolean => n.id.startsWith('seat-settings:');
/** settings.json also says when old conversations are deleted (seatSettings.ts in the engine: `keepPeriod`). */
const saysPeriod = (files: string): boolean => files.includes('settings.json');

/** The two answers. Neither is the suggested one: only the user knows which file was meant. */
function Choice({ accountId, onDone }: { accountId: string; onDone?(): void }) {
  const { t, dispatch } = useApp();
  const button = (use: 'main' | 'own') => (
    <Button
      size="sm"
      variant="secondary"
      data-act={`settings-${use}`}
      onClick={(ev) => {
        onDone?.();
        dispatch({ type: 'seat.settings', accountId, use }, ev);
      }}
    >
      {t(`seat.settings.${use}`)}
    </Button>
  );
  return <>{button('main')}{button('own')}</>;
}

export function SettingsCard({ notice: n, head, onHide, onDismiss }: { notice: Notice; head: JSX.Element; onHide(key: string): void; onDismiss(ev?: Event): void }) {
  const { t } = useApp();
  return (
    <div class="toast toast--error" role="alert" data-solid data-act="settings-card">
      <div class="toast__body">
        {head}
        <p class="toast__text">
          <Msg text={n.text} params={n.params} />
        </p>
        <p class="toast__sub">{t('seat.settings.hint')}</p>
        {saysPeriod(String(n.params?.files)) ? <p class="toast__sub">{t('seat.settings.keep')}</p> : null}
        <div class="toast__actions toast__actions--row">
          <Choice accountId={String(n.params?.accountId ?? '')} onDone={() => onHide(n.id)} />
          <Button size="sm" variant="ghost" onClick={onDismiss}>
            {t('notice.dismiss')}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** In the panel of the account: the question as long as it is open, then the way back. */
export function SeatSettings({ account }: { account: AccountState }) {
  const { t, dispatch } = useApp();
  const s = account.seatSettings;
  if (!s || s.state === 'missing') return null; // missing: the panel says so in its notes
  const files = s.files.join(', ');
  return (
    <div class="note ownset" data-act="seat-settings">
      <p>
        {s.state === 'own' ? t('seat.settings.own_now', { files }) : <Msg text={`notice.seat_settings_${s.state}`} params={{ accountId: account.id, files }} />}
      </p>
      {s.state === 'own' ? null : <p class="note__line">{t('seat.settings.hint')}</p>}
      {saysPeriod(files) ? <p class="note__line">{t('seat.settings.keep')}</p> : null}
      <div class="ownset__actions">
        {s.state === 'own' ? (
          <Button size="sm" variant="secondary" data-act="settings-back" onClick={(ev) => dispatch({ type: 'seat.settings', accountId: account.id, use: 'main' }, ev)}>
            {t('seat.settings.back')}
          </Button>
        ) : (
          <Choice accountId={account.id} />
        )}
      </div>
    </div>
  );
}
