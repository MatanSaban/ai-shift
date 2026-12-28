// The credit: the last line of the settings, and all of it is one link. The page sends no address: it asks main for
// the place 'credit' (src/main/places.ts), and the browser of the user opens it. The logo is a file of the app.
import logo from '../../../assets/red-ghost-logo.png';
import { CREDIT } from '../../shared/brand.ts';
import { bridge } from '../bridge.ts';
import { useApp } from '../ctx.ts';
import { IconHeart } from './icons.tsx';

export function Credit() {
  const { t } = useApp();
  // the logo stands where the sentence has the name
  const [before, after] = t('credit.line').split('{by}').map((s) => s.trim());
  return (
    <div class="credit">
      <button type="button" role="link" class="credit__link" data-act="open-credit" aria-label={t('credit.line', { by: CREDIT.name })} onClick={() => void bridge.open('credit')}>
        <span>{before}</span>
        <img class="credit__logo" src={logo} alt="" draggable={false} />
        <span>{after}</span>
        <IconHeart size={13} />
      </button>
    </div>
  );
}
