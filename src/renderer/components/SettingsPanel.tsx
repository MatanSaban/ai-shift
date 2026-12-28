import { useEffect, useState } from 'preact/hooks';
import type { Settings } from '../../shared/contract.ts';
import type { DisplayInfo } from '../../shared/ui-bridge.ts';
import { bridge, params } from '../bridge.ts';
import { useApp } from '../ctx.ts';
import { accountConf, hasSecondAccount, limitChoicePatch, orderedAccounts } from '../format.ts';
import { DEFAULT_CONTINUE_PROMPTS } from '../../engine/settings.ts';
import { IconClose, IconDown, IconGrip, IconPlus, IconUp } from './icons.tsx';
import { allowMoves, NAME_MAX, RemoveAccount, saveAccountLabel } from './AccountBits.tsx';
import { AutoContinueRow } from './AutoContinue.tsx';
import { Credit } from './Credit.tsx';
import { StoredBriefs } from './StoredBriefs.tsx';
import { Bdi, Button, Disclosure, IconButton, NumberField, Segmented, Switch } from './primitives.tsx';
import { About } from './SettingsAbout.tsx';

type Transfer = Settings['transfer'];
type Display = Settings['display'];

const CLI_MODES: Transfer['cliPermissionMode'][] = ['default', 'inherit', 'acceptEdits', 'auto', 'plan'];

/**
 * What most people need is in front: language, start with Windows, what happens on a limit, the warning. The rest is
 * in the part "Advanced", then About, and the credit as the last line.
 */
export function SettingsPanel({ phase, onClose, onAdd, onWelcome }: { phase: string; onClose(): void; onAdd(): void; onWelcome(): void }) {
  const { t, state, dispatch } = useApp();
  const s = state.settings;
  const second = hasSecondAccount(state);
  // a pause (the bar, the tray) only tells too: the choice shows what happens now
  const choice = s.transfer.enabled ? s.transfer.onLimit : 'off';
  const patchTransfer = (p: Partial<Transfer>) => dispatch({ type: 'settings.patch', patch: { transfer: { ...s.transfer, ...p } } });

  return (
    <section class={`panel panel--settings layer is-${phase}`} data-solid aria-label={t('settings.title')}>
      <header class="panel__head">
        <div class="panel__title">
          <h2>{t('settings.title')}</h2>
        </div>
        <div class="panel__tools">
          <IconButton label={t('panel.close')} onClick={onClose}>
            <IconClose />
          </IconButton>
        </div>
      </header>
      <div class="settings">
        <div class="group">
          <div class="row">
            <span class="row__label">{t('settings.language')}</span>
            <Segmented
              label={t('settings.language')}
              value={s.language}
              options={[
                { value: 'he', label: t('settings.language.he') },
                { value: 'en', label: t('settings.language.en') },
              ]}
              onChange={(v) => dispatch({ type: 'settings.patch', patch: { language: v } })}
            />
          </div>
          <div class="row">
            <span class="row__label">{t('settings.start_with_windows')}</span>
            <Switch label={t('settings.start_with_windows')} checked={s.startWithWindows} onChange={(v) => dispatch({ type: 'settings.patch', patch: { startWithWindows: v } })} />
          </div>
          <div class="stack stack--limit" data-act="on-limit">
            <div class="limit__head">
              <span class="row__label">{t('settings.on_limit')}</span>
              <Segmented
                label={t('settings.on_limit')}
                value={choice}
                disabled={!second}
                options={[
                  { value: 'off', label: t('settings.on_limit.off') },
                  { value: 'ask', label: t('settings.on_limit.ask') },
                  { value: 'auto', label: t('settings.on_limit.auto') },
                ]}
                onChange={(v) => dispatch({ type: 'settings.patch', patch: limitChoicePatch(s, v) })}
              />
            </div>
            {second ? (
              <p class="hint" data-act="on-limit-hint">
                {t(`settings.on_limit.${choice}.hint`, { n: s.transfer.countdownSec })}
                {choice === 'off' ? null : ` ${t('settings.on_limit.targets')}`}
              </p>
            ) : (
              <div class="limit__one" data-act="one-account">
                <p class="hint">{t('settings.one_account')}</p>
                <Button size="sm" variant="secondary" icon={<IconPlus size={14} />} data-act="one-account-add" onClick={onAdd}>
                  {t('settings.accounts.add')}
                </Button>
              </div>
            )}
          </div>
          <div class="row">
            <span class="row__label">{t('settings.threshold')}</span>
            <span class="row__ctl">
              <NumberField label={t('settings.threshold')} value={s.transfer.thresholdPercent ?? 90} min={50} max={99} unit="%" disabled={s.transfer.thresholdPercent === null} onChange={(v) => patchTransfer({ thresholdPercent: v })} />
              <Switch label={t('settings.threshold')} checked={s.transfer.thresholdPercent !== null} onChange={(v) => patchTransfer({ thresholdPercent: v ? 90 : null })} />
            </span>
          </div>
        </div>

        <div class="group">
          <Disclosure label={t('settings.advanced')} hint={t('settings.advanced.hint')} act="advanced" initial={params.get('adv') === '1'}>
            <Advanced onAdd={onAdd} />
          </Disclosure>
        </div>

        <About onWelcome={onWelcome} />
        <Credit />
      </div>
    </section>
  );
}

/** Accounts, moves and display in detail. */
function Advanced({ onAdd }: { onAdd(): void }) {
  const ctx = useApp();
  const { t, state, dispatch } = ctx;
  const s = state.settings;
  const [displays, setDisplays] = useState<DisplayInfo[]>([]);
  const [drag, setDrag] = useState<string | null>(null);
  useEffect(() => void bridge.displays().then(setDisplays), []);

  const patchDisplay = (p: Partial<Display>) => dispatch({ type: 'settings.patch', patch: { display: { ...s.display, ...p } } });
  const patchTransfer = (p: Partial<Transfer>) => dispatch({ type: 'settings.patch', patch: { transfer: { ...s.transfer, ...p } } });
  const patchAccount = (id: string, p: Partial<Settings['accounts'][string]>) => {
    const cur = accountConf(s, id);
    dispatch({ type: 'settings.patch', patch: { accounts: { [id]: { ...cur, ...p } } } });
  };

  const accounts = orderedAccounts(state);
  const order = accounts.map((a) => a.id);
  const move = (id: string, to: number) => {
    const next = order.filter((x) => x !== id);
    next.splice(Math.max(0, Math.min(next.length, to)), 0, id);
    // keep ids from the stored order that are not present right now, at the end
    const rest = s.transfer.order.filter((x) => !next.includes(x));
    patchTransfer({ order: [...next, ...rest] });
  };

  const second = hasSecondAccount(state);
  // what was switched on with two accounts can be switched off with one
  const autoContinue = !!state.autoContinue && (second || state.autoContinue.on || state.autoContinue.left.length > 0);
  const defaultPrompt = DEFAULT_CONTINUE_PROMPTS[s.language];
  const monitorValue = s.display.monitor === 'primary' ? 'primary' : String(s.display.monitor);

  return (
    <div class="settings__cols">
      <div class="settings__col">
        <div class="group">
          <div class="group__head">
            <h3 class="eyebrow">{t('settings.accounts')}</h3>
            <Button size="sm" variant="quiet" icon={<IconPlus size={14} />} data-act="settings-add" onClick={onAdd}>
              {t('settings.accounts.add')}
            </Button>
          </div>
          {accounts.length > 1 ? <p class="hint">{t('settings.accounts.hint')}</p> : null}
          {accounts.length === 0 ? <div class="empty">{t('settings.accounts.none')}</div> : null}
          <ol class="accs">
            {accounts.map((a, i) => {
              const conf = accountConf(s, a.id);
              const hidden = conf.hidden;
              return (
                <li
                  key={a.id}
                  data-account={a.id}
                  class={`acc${drag === a.id ? ' is-drag' : ''}${conf.enabled ? '' : ' is-off'}${hidden ? ' is-hidden' : ''}`}
                  draggable={accounts.length > 1}
                  onDragStart={(e) => {
                    setDrag(a.id);
                    e.dataTransfer?.setData('text/plain', a.id);
                  }}
                  onDragEnd={() => setDrag(null)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    const id = e.dataTransfer?.getData('text/plain') || drag;
                    if (id && id !== a.id) move(id, i);
                    setDrag(null);
                  }}
                >
                  <div class="acc__main">
                    {accounts.length > 1 ? (
                      <>
                        <span class="acc__grip" title={t('settings.accounts.drag')}>
                          <IconGrip />
                        </span>
                        <span class="acc__rank num">{i + 1}</span>
                      </>
                    ) : null}
                    <input
                      class="input acc__label"
                      value={conf.label ?? ''}
                      placeholder={a.defaultLabel || a.label}
                      maxLength={NAME_MAX}
                      aria-label={`${t('settings.accounts.label')} ${a.defaultLabel || a.label}`}
                      dir="auto"
                      spellcheck={false}
                      onChange={(e) => saveAccountLabel(ctx, a, (e.currentTarget as HTMLInputElement).value)}
                    />
                    <span class="acc__provider">
                      {a.pending ? <span class="tag">{t('account.pending')}</span> : <Bdi>{a.plan ?? (a.provider === 'codex' ? 'Codex' : 'Claude')}</Bdi>}
                    </span>
                    {accounts.length > 1 ? (
                      <>
                        <IconButton label={t('settings.accounts.up')} class="ibtn--sm" disabled={i === 0} onClick={() => move(a.id, i - 1)}>
                          <IconUp />
                        </IconButton>
                        <IconButton label={t('settings.accounts.down')} class="ibtn--sm" disabled={i === accounts.length - 1} onClick={() => move(a.id, i + 1)}>
                          <IconDown />
                        </IconButton>
                      </>
                    ) : null}
                  </div>
                  <div class="acc__opts">
                    <span class="acc__opt">
                      <Switch label={t('settings.accounts.enabled')} checked={conf.enabled} onChange={(v) => patchAccount(a.id, { enabled: v })} />
                      <span class="acc__opt-label">{t('settings.accounts.enabled')}</span>
                    </span>
                    <span class="acc__opt" data-act="shown">
                      <Switch label={t('settings.accounts.shown')} checked={!hidden} onChange={(v) => patchAccount(a.id, { hidden: !v })} />
                      <span class="acc__opt-label">{t('settings.accounts.shown')}</span>
                    </span>
                    {second && !a.pending ? (
                      <span class="acc__opt" data-act="acc-target">
                        <Switch label={t('settings.accounts.target')} checked={conf.target} onChange={(v) => allowMoves(ctx, a.id, v)} />
                        <span class="acc__opt-label">{t('settings.accounts.target')}</span>
                      </span>
                    ) : null}
                    <span class="acc__remove">
                      <RemoveAccount account={a} />
                    </span>
                  </div>
                </li>
              );
            })}
          </ol>
        </div>

        <div class="group">
          <h3 class="eyebrow">{t('settings.display')}</h3>
          <div class="row">
            <label class="row__label" for="set-monitor">{t('settings.monitor')}</label>
            <span class="select">
              <select
                id="set-monitor"
                class="input"
                value={monitorValue}
                onChange={(e) => {
                  const v = (e.currentTarget as HTMLSelectElement).value;
                  patchDisplay({ monitor: v === 'primary' ? 'primary' : Number(v) });
                }}
              >
                <option value="primary">{t('settings.monitor.primary')}</option>
                {displays.map((d, i) => (
                  <option value={String(d.id)}>
                    {t('settings.monitor.n', { n: i + 1 })} · {d.label}
                    {d.primary ? ' *' : ''}
                  </option>
                ))}
              </select>
              <IconDown />
            </span>
          </div>
          <div class="row">
            <span class="row__label">{t('settings.hide_fullscreen')}</span>
            <Switch label={t('settings.hide_fullscreen')} checked={s.display.hideOnFullscreen} onChange={(v) => patchDisplay({ hideOnFullscreen: v })} />
          </div>
          <div class="row">
            <span class="row__label">{t('settings.reveal_delay')}</span>
            <NumberField label={t('settings.reveal_delay')} value={s.display.revealDelayMs} min={0} max={2000} step={10} unit={t('settings.ms')} onChange={(v) => patchDisplay({ revealDelayMs: v })} />
          </div>
          <div class="row">
            <span class="row__label">{t('settings.hide_delay')}</span>
            <NumberField label={t('settings.hide_delay')} value={s.display.hideDelayMs} min={100} max={10000} step={50} unit={t('settings.ms')} onChange={(v) => patchDisplay({ hideDelayMs: v })} />
          </div>
        </div>
      </div>
      <div class="settings__col">
        {/* with one account there is nothing to move to: the parts of a move would be dead controls */}
        {second || autoContinue ? (
        <div class="group">
          <h3 class="eyebrow">{t('settings.transfer')}</h3>
          {second ? (<>
          <div class="row">
            <span class="row__label">{t('settings.countdown')}</span>
            <NumberField label={t('settings.countdown')} value={s.transfer.countdownSec} min={5} max={120} unit={t('settings.sec')} onChange={(v) => patchTransfer({ countdownSec: v })} />
          </div>
          <div class="row">
            <span class="row__label">{t('settings.freshness')}</span>
            <NumberField label={t('settings.freshness')} value={s.transfer.freshnessMin} min={1} max={240} unit={t('settings.min')} onChange={(v) => patchTransfer({ freshnessMin: v })} />
          </div>
          <div class="row">
            <span class="row__label">{t('settings.claude_method')}</span>
            <Segmented
              label={t('settings.claude_method')}
              value={s.transfer.claudeMethod}
              options={[
                { value: 'claude_desktop', label: t('settings.claude_method.desktop') },
                { value: 'claude_cli', label: t('settings.claude_method.cli') },
              ]}
              onChange={(v) => patchTransfer({ claudeMethod: v })}
            />
          </div>
          <div class={`stack${s.transfer.claudeMethod === 'claude_cli' ? '' : ' is-dim'}`}>
            <span class="row__label">{t('settings.cli_mode')}</span>
            <div class="radios" role="radiogroup" aria-label={t('settings.cli_mode')}>
              {CLI_MODES.map((m) => (
                <button type="button" role="radio" aria-checked={s.transfer.cliPermissionMode === m} class={`radio${s.transfer.cliPermissionMode === m ? ' is-on' : ''}`} data-act="cli-mode" onClick={() => patchTransfer({ cliPermissionMode: m })}>
                  <span class="radio__box" aria-hidden="true" />
                  <span class="radio__name">{t(`settings.cli_mode.${m}`)}</span>
                  <span class="radio__hint">{t(`settings.cli_mode.${m}.hint`)}</span>
                </button>
              ))}
            </div>
          </div>
          <div class="stack">
            <div class="stack__head">
              <label class="row__label" for="set-prompt">
                {t('settings.continue_prompt')}
                <span class="row__hint">
                  {t('settings.continue_prompt.hint')}
                  {state.autoContinue ? ` ${t('settings.continue_prompt.hint.auto')}` : null}
                </span>
              </label>
              <Button size="sm" variant="quiet" disabled={s.transfer.continuePrompt === defaultPrompt} onClick={() => patchTransfer({ continuePrompt: defaultPrompt })}>
                {t('settings.reset_prompt')}
              </Button>
            </div>
            <textarea
              id="set-prompt"
              class="input textarea"
              rows={3}
              dir="auto"
              value={s.transfer.continuePrompt}
              onChange={(e) => patchTransfer({ continuePrompt: (e.currentTarget as HTMLTextAreaElement).value })}
            />
          </div>
          </>) : null}
          {autoContinue ? <AutoContinueRow /> : null}
        </div>
        ) : null}
        <StoredBriefs />
      </div>
    </div>
  );
}
