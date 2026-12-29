// The first-run card: what AI-Shift does, what it needs, where it sits, and what it does with the user's data.
// Shown once by itself (src/main/main.ts), and again from Settings, About.
import type { Key } from '../i18n.ts';
import { useApp } from '../ctx.ts';
import { Button } from './primitives.tsx';

const PARTS: { title: Key; lines: Key[] }[] = [
  { title: 'welcome.what', lines: ['welcome.what.1', 'welcome.what.2', 'welcome.what.3'] },
  { title: 'welcome.need', lines: ['welcome.need.1'] },
  { title: 'welcome.where', lines: ['welcome.where.1', 'welcome.where.2'] },
  { title: 'welcome.data', lines: ['data.read', 'data.local', 'data.vendors', 'welcome.updates', 'welcome.more'] },
];

export function WelcomePanel({ phase, onDone }: { phase: string; onDone(): void }) {
  const { t, update } = useApp();
  return (
    <section class={`panel panel--welcome layer is-${phase}`} data-solid data-act="welcome" aria-label={t('welcome.title')}>
      <header class="panel__head">
        <div class="panel__title">
          <h2>{t('welcome.title')}</h2>
        </div>
      </header>
      <div class="welcome">
        {PARTS.map((p) => (
          <div class="welcome__part">
            <h3 class="eyebrow">{t(p.title)}</h3>
            <ul class="steps">
              {p.lines.filter((k) => k !== 'welcome.updates' || update.supported).map((k) => (
                <li class="steps__row" key={k}>
                  <span class="steps__mark" aria-hidden="true" />
                  <span>{t(k)}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <footer class="welcome__foot">
        <Button variant="primary" data-act="welcome-ok" onClick={onDone}>
          {t('welcome.ok')}
        </Button>
      </footer>
    </section>
  );
}
