// Add panel: provider choice, a name prefilled with a suggestion, what happens next (every sign-in, why it
// is asked and what is kept), Add / Cancel. Enter submits (form), Esc cancels (the app's Esc handler).
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ProviderId } from '../../shared/contract.ts';
import { useApp } from '../ctx.ts';
import { cannotAdd, suggestAccountName } from '../format.ts';
import { IconClose } from './icons.tsx';
import { NAME_MAX } from './AccountBits.tsx';
import { Button, IconButton, Segmented } from './primitives.tsx';

export function AddAccountPanel({ phase, onClose, onSubmit, busy, initialProvider = 'claude' }: { phase: string; onClose(): void; onSubmit(provider: ProviderId, label: string | null): void; busy: boolean; initialProvider?: ProviderId }) {
  const { t, state } = useApp();
  const [provider, setProvider] = useState<ProviderId>(initialProvider);
  const suggestion = suggestAccountName(state, provider);
  const [name, setName] = useState(suggestion);
  // the name follows the suggestion until the user types their own
  const typed = useRef(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!typed.current) setName(suggestAccountName(state, provider));
  }, [provider]);

  useEffect(() => {
    const el = input.current;
    el?.focus();
    el?.select();
  }, []);

  const lines = provider === 'claude' ? [t('add.claude.1'), t('add.claude.2'), t('add.claude.3')] : [t('add.codex.1'), t('add.codex.3'), t('add.codex.2')];
  const problem = cannotAdd(state, provider);

  return (
    <section class={`panel panel--add layer is-${phase}`} data-solid aria-label={t('add.title')}>
      <header class="panel__head">
        <div class="panel__title">
          <h2>{t('add.title')}</h2>
        </div>
        <div class="panel__tools">
          <IconButton label={t('panel.close')} onClick={onClose}>
            <IconClose />
          </IconButton>
        </div>
      </header>
      <form
        class="addform"
        onSubmit={(e) => {
          e.preventDefault();
          if (busy || problem) return;
          const v = name.trim().slice(0, NAME_MAX).trim();
          onSubmit(provider, v === '' ? null : v);
        }}
      >
        <div class="row">
          <span class="row__label">{t('add.provider')}</span>
          <span data-act="add-provider">
            <Segmented
              label={t('add.provider')}
              value={provider}
              options={[
                { value: 'claude', label: t('add.provider.claude') },
                { value: 'codex', label: t('add.provider.codex') },
              ]}
              onChange={(v) => setProvider(v)}
            />
          </span>
        </div>
        <div class="row">
          <label class="row__label" for="add-name">
            {t('add.name')}
            <span class="row__hint">{t('add.name.hint')}</span>
          </label>
          <input
            id="add-name"
            ref={input}
            class="input addform__name"
            data-act="add-name"
            value={name}
            maxLength={NAME_MAX}
            placeholder={suggestion}
            dir="auto"
            spellcheck={false}
            onInput={(e) => {
              typed.current = true;
              setName((e.currentTarget as HTMLInputElement).value);
            }}
          />
        </div>
        <div class="addform__next">
          <h3 class="eyebrow">{t('add.next')}</h3>
          <ol class="steps">
            {lines.map((line, i) => (
              <li class="steps__row" key={`${provider}-${i}`}>
                <span class="steps__mark" aria-hidden="true" />
                <span>{line}</span>
              </li>
            ))}
          </ol>
          {provider === 'claude' ? <p class="addform__why" data-act="add-why">{t('add.claude.same_window')}</p> : null}
          {problem ? (
            <p class="pending__problem" data-act="add-problem">
              <span class="dot dot--warn" aria-hidden="true" />
              <span>{t(problem)}</span>
            </p>
          ) : null}
        </div>
        <div class="addform__actions">
          <Button type="submit" variant="primary" data-act="add-submit" disabled={busy || problem !== null}>
            {t('add.submit')}
          </Button>
          <Button variant="quiet" data-act="add-cancel" onClick={onClose}>
            {t('add.cancel')}
          </Button>
        </div>
      </form>
    </section>
  );
}
