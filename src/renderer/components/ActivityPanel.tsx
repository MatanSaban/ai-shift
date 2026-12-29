import { useApp } from '../ctx.ts';
import { accountLabel, stampText } from '../format.ts';
import { FolderToChoose } from './FolderGone.tsx';
import { Msg } from './Msg.tsx';
import { IconClose } from './icons.tsx';
import { Bdi, IconButton, Num } from './primitives.tsx';

const KIND_TONE: Record<string, string> = {
  limit: 'warn',
  threshold: 'warn',
  error: 'warn',
  transfer: 'transfer',
  seat: 'info',
};

export function ActivityPanel({ phase, onClose }: { phase: string; onClose(): void }) {
  const { t, state, now } = useApp();
  return (
    <section class={`panel panel--activity layer is-${phase}`} data-solid aria-label={t('activity.title')}>
      <header class="panel__head">
        <div class="panel__title">
          <h2>{t('activity.title')}</h2>
        </div>
        <div class="panel__tools">
          <IconButton label={t('panel.close')} onClick={onClose}>
            <IconClose />
          </IconButton>
        </div>
      </header>
      {state.activity.length === 0 ? (
        <div class="empty empty--pad">{t('activity.empty')}</div>
      ) : (
        <ol class="log">
          {state.activity.map((e) => (
            <li class="log__row" key={e.id}>
              <Num class="log__time">{stampText(t, e.at, now)}</Num>
              <span class={`log__mark log__mark--${KIND_TONE[e.kind] ?? 'none'}`} aria-hidden="true" />
              <span class="log__text">
                {e.accountId ? (
                  <>
                    <Bdi class="log__acc">{accountLabel(state, e.accountId)}</Bdi>
                    <span class="sep">·</span>
                  </>
                ) : null}
                <Msg text={e.text} params={e.params} />
                {e.text === 'activity.transfer_folder_gone' && e.params?.folder ? <FolderToChoose folder={String(e.params.folder)} /> : null}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
