// The stored summaries of moved conversations: how long they stay, and deleting all of them now (briefs.delete).
import { useApp } from '../ctx.ts';
import { AskButton } from './primitives.tsx';

export function StoredBriefs() {
  const { t, dispatch } = useApp();
  return (
    <div class="group" data-act="briefs">
      <h3 class="eyebrow">{t('briefs.title')}</h3>
      <p class="hint">{t('briefs.hint')}</p>
      <AskButton
        act="briefs-delete"
        variant="secondary"
        label={t('briefs.delete')}
        question={t('briefs.sure')}
        yes={t('briefs.sure.yes')}
        no={t('briefs.sure.no')}
        onYes={() => dispatch({ type: 'briefs.delete' })}
      />
    </div>
  );
}
