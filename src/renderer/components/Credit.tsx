// The credit: the last line of the settings, a sentence with two links in it. The page sends no address: it asks main
// for the place 'instagram' or 'credit' (src/main/places.ts), and the browser of the user opens it. The picture and the
// logo are files of the app.
import logo from '../../../assets/red-ghost-logo.png';
import picture from '../../../assets/matan-saban.jpg';
import { CREDIT } from '../../shared/brand.ts';
import { bridge } from '../bridge.ts';
import { useApp } from '../ctx.ts';
import { IconHeart } from './icons.tsx';

export function Credit() {
  const { t } = useApp();
  // the links stand where the sentence has the names
  const [before, and, after] = t('credit.line').split(/\{(?:person|by)\}/);
  return (
    <div class="credit">
      <span>{before.trim()}</span>
      <button type="button" role="link" class="credit__link" data-act="open-instagram" aria-label={t('credit.instagram')} onClick={() => void bridge.open('instagram')}>
        <img class="credit__picture" src={picture} alt="" draggable={false} />
        <span>{t('credit.person')}</span>
      </button>
      <span class="credit__part">
        {/* as the sentence has it: a space before the logo in English, none after the Hebrew prefix */}
        <span class="credit__and">{and.trimStart()}</span>
        <button type="button" role="link" class="credit__link" data-act="open-credit" aria-label={CREDIT.name} onClick={() => void bridge.open('credit')}>
          <img class="credit__logo" src={logo} alt="" draggable={false} />
        </button>
      </span>
      <span class="credit__part">
        <span>{after.trim()}</span>
        <IconHeart size={13} />
      </span>
    </div>
  );
}
