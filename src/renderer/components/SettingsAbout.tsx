// The About part of Settings: version, licence, whose tool this is, and what is read, kept and handed over.
import type { Place } from '../../shared/ui-bridge.ts';
import { BRAND, VERSION } from '../../shared/brand.ts';
import { bridge, params } from '../bridge.ts';
import { useApp } from '../ctx.ts';
import type { Key } from '../i18n.ts';
import { Bdi, Button, Disclosure } from './primitives.tsx';
import { Updates } from './Update.tsx';

const DATA: Key[] = ['data.read', 'data.local', 'data.vendors', 'data.updates', 'data.kept', 'data.how_long', 'data.move', 'data.delete'];

export function About({ onWelcome }: { onWelcome(): void }) {
  const { t, update } = useApp();
  const open = (what: Place) => void bridge.open(what);
  return (
    <div class="group about" data-act="about">
      <h3 class="eyebrow">{t('about.title')}</h3>
      <p class="about__line">
        <Bdi class="about__name">{t('app.name')}</Bdi>
        <span class="sep">·</span>
        <span>{t('about.version', { version: VERSION })}</span>
        <span class="sep">·</span>
        <span>{t('about.licence')}</span>
      </p>
      <Updates />
      <p class="about__text">{t('about.independent')}</p>
      <p class="about__text">{t('about.limits')}</p>
      <Disclosure label={t('about.data')} act="about-data" initial={params.get('data') === '1'}>
        <ul class="steps">
          {DATA.filter((k) => k !== 'data.updates' || update.supported).map((k) => (
            <li class="steps__row" key={k}>
              <span class="steps__mark" aria-hidden="true" />
              <span>{t(k)}</span>
            </li>
          ))}
        </ul>
      </Disclosure>
      {BRAND.repositoryUrl ? <p class="about__text" data-act="about-source">{t('about.repository.hint')}</p> : null}
      <div class="about__actions">
        <Button size="sm" data-act="open-data" onClick={() => open('data')}>{t('about.folder')}</Button>
        <Button size="sm" data-act="open-licence" onClick={() => open('licence')}>{t('about.licence.open')}</Button>
        <Button size="sm" data-act="show-welcome" onClick={onWelcome}>{t('about.welcome')}</Button>
        {/* only when the identity module has the address (src/shared/brand.ts) */}
        {BRAND.homepageUrl ? <Button size="sm" data-act="open-homepage" onClick={() => open('homepage')}>{t('about.homepage')}</Button> : null}
        {BRAND.repositoryUrl ? <Button size="sm" data-act="open-repository" onClick={() => open('repository')}>{t('about.repository')}</Button> : null}
      </div>
    </div>
  );
}
