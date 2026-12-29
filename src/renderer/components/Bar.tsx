import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'preact/hooks';
import type { AccountState } from '../../shared/contract.ts';
import type { HostInfo } from '../../shared/ui-bridge.ts';
import { params } from '../bridge.ts';
import { DEV } from '../../shared/build.ts';
import { useApp } from '../ctx.ts';
import { accountLabel, agoText, BAR_EDGE, barFit, chipReset, constrainedWindow, draftWaitingIn, emptyBar, formatPercent, freshText, movesByItself, needsConnect, peekWidth, percentHealth, taskCountText, usageMode, visibleAccounts, type BarFit } from '../format.ts';
import { IconActivity, IconPlus, IconSearch, IconSettings } from './icons.tsx';
import { Bdi, Dot, IconButton, Meter, Num } from './primitives.tsx';

export type PanelKind = { kind: 'account'; id: string } | { kind: 'search' } | { kind: 'activity' } | { kind: 'settings' } | { kind: 'add' } | { kind: 'welcome' };

/**
 * Width of the work area of the monitor the widget is on (DIP). Electron: the
 * renderer's own screen (`screen.availWidth` = the work area of the display the
 * window is on). Browser: `?work=<n>` for screenshots, else 2048 DIP (a 2560 px
 * monitor at 125 %).
 */
export function workAreaWidth(host: HostInfo): number {
  const p = Number(params.get('work'));
  if (Number.isFinite(p) && p > 0) return p;
  if (host.host === 'electron' && window.screen.availWidth > 0) return window.screen.availWidth;
  return 2048;
}

export function Peek({ phase }: { phase: string }) {
  const { state, t } = useApp();
  const accounts = visibleAccounts(state);
  return (
    <div class={`peek layer is-${phase}`} data-solid style={{ width: `${peekWidth(accounts.length)}px` }}>
      {accounts.length === 0 ? <span class="peek__meter"><Meter percent={0} health="unknown" size="xs" /></span> : null}
      {accounts.map((a) => {
        const w = constrainedWindow(a);
        const mode = usageMode(a);
        return (
          <span class={`peek__meter${mode === 'pending' ? ' is-pending' : ''}`} key={a.id}>
            {mode === 'normal' ? <Meter percent={w?.usedPercent ?? null} health={a.health} stale={a.usage.stale} size="xs" /> : <Meter percent={null} health="unknown" size="xs" />}
            {/* a draft waits in this account's app (its card may have folded away) */}
            {draftWaitingIn(state, a.id) ? <span class="peek__draft" data-act="draft-marker" title={t('draft.marker')} /> : null}
          </span>
        );
      })}
    </div>
  );
}

function Chip({ acc, selected, onClick, compact, measure }: { acc: AccountState; selected: boolean; onClick(): void; compact: boolean; measure?: boolean }) {
  const { t, state, now, dispatch } = useApp();
  const w = constrainedWindow(acc);
  const mode = usageMode(acc);
  const exhausted = acc.health === 'exhausted';
  const health = exhausted ? 'exhausted' : acc.health === 'unknown' ? 'unknown' : percentHealth(w?.usedPercent ?? null, w?.exhausted);
  const reset = chipReset(t, exhausted ? (acc.blockedUntil ?? w?.resetsAt ?? null) : (w?.resetsAt ?? null), now);
  const label = accountLabel(state, acc.id);
  const tasks = acc.provider === 'claude' ? acc.tasks.length : 0;
  // app-history numbers always show their age; other sources only when stale
  const fromApp = mode === 'normal' && acc.usage.source === 'desktop_history';
  const staleAge = fromApp ? t('usage.from_app_tag', { ago: agoText(t, acc.usage.dataAt, now) }) : mode === 'normal' && acc.usage.stale ? agoText(t, acc.usage.dataAt, now) : '';
  const connect = needsConnect(acc);
  const cls = `chip${compact ? ' chip--compact' : ''}${selected ? ' is-selected' : ''}${exhausted ? ' is-exhausted' : ''}${mode === 'pending' ? ' is-pending' : ''}`;
  const act = (a: string) => (measure ? undefined : a);
  const pct = w && w.usedPercent !== null ? <Num class="chip__pct" w="3.1ch">{formatPercent(w.usedPercent)}</Num> : null;
  // a draft waits in this account's app for the user to send it
  const draftMark = draftWaitingIn(state, acc.id) ? <span class="chip__draft" data-act={act('draft-marker')} title={t('draft.marker')} aria-label={t('draft.marker')} /> : null;

  if (compact) {
    return (
      <div class={cls}>
        <button type="button" class="chip__hit" data-act={act('chip')} data-account={measure ? undefined : acc.id} onClick={onClick} aria-expanded={selected} aria-label={label} title={label} tabIndex={measure ? -1 : undefined} />
        <span class="chip__row">
          <Dot health={mode === 'normal' ? acc.health : 'unknown'} />
          <Bdi class="chip__label">{label}</Bdi>
          {draftMark}
        </span>
        <span class="chip__row chip__row--usage">
          {mode === 'normal' ? (
            <>
              <Meter percent={w?.usedPercent ?? null} health={health} stale={acc.usage.stale} size="sm" />
              {pct ?? <span class="chip__pct chip__pct--none">{t('usage.unknown')}</span>}
            </>
          ) : (
            <>
              <Meter percent={null} health="unknown" size="sm" />
              <span class="chip__pct chip__pct--none">{mode === 'pending' ? t('account.pending_short') : mode === 'loading' ? t('usage.loading_short') : t('usage.unknown')}</span>
            </>
          )}
        </span>
      </div>
    );
  }

  return (
    <div class={cls}>
      <button type="button" class="chip__hit" data-act={act('chip')} data-account={measure ? undefined : acc.id} onClick={onClick} aria-expanded={selected} aria-label={label} title={label} tabIndex={measure ? -1 : undefined} />
      <span class="chip__row">
        <Dot health={mode === 'normal' ? acc.health : 'unknown'} />
        <Bdi class="chip__label">{label}</Bdi>
        {draftMark}
        {staleAge ? (
          <span class="tag" title={`${t('bar.stale')} · ${freshText(t, acc.usage.dataAt, now)}`}>
            {staleAge}
          </span>
        ) : null}
        <span class="chip__tasks">{tasks > 0 ? taskCountText(t, tasks) : ''}</span>
      </span>
      <span class="chip__row chip__row--usage">
        {mode === 'normal' ? (
          <>
            <Meter percent={w?.usedPercent ?? null} health={health} stale={acc.usage.stale} size="sm" />
            {pct ?? <span class="chip__pct chip__pct--none">{t('usage.unknown')}</span>}
            {reset ? <span class={`chip__reset${exhausted ? ' is-strong' : ''}`}>{reset}</span> : null}
            {connect && !reset ? (
              <button type="button" class="chip__act" data-act={act('connect')} tabIndex={measure ? -1 : undefined} onClick={() => dispatch({ type: 'seat.connect', accountId: acc.id })}>
                {t('usage.connect')}
              </button>
            ) : null}
          </>
        ) : (
          <>
            <Meter percent={null} health="unknown" size="sm" />
            <span class="chip__pct chip__pct--none">{mode === 'pending' ? t('account.pending') : mode === 'loading' ? t('usage.loading_short') : t('usage.unknown')}</span>
            {mode === 'needs_seat' ? (
              <button type="button" class="chip__act" data-act={act('connect')} tabIndex={measure ? -1 : undefined} onClick={() => dispatch({ type: 'seat.connect', accountId: acc.id })}>
                {t('usage.connect')}
              </button>
            ) : null}
          </>
        )}
      </span>
    </div>
  );
}

export function Bar({ phase, panel, onPanel }: { phase: string; panel: PanelKind | null; onPanel(p: PanelKind | null): void }) {
  const { t, state, dispatch, host, lang } = useApp();
  const accounts = visibleAccounts(state);
  const auto = state.settings.transfer.enabled;
  const empty = accounts.length === 0 ? emptyBar(state) : null;
  const toggle = (p: PanelKind) => {
    const same = panel && panel.kind === p.kind && (p.kind !== 'account' || (panel.kind === 'account' && panel.id === p.id));
    onPanel(same ? null : p);
  };

  // ---- fit: full chips, compact chips, or compact chips in a sideways scrolling row ----
  const barRef = useRef<HTMLDivElement>(null);
  const chipsRef = useRef<HTMLDivElement>(null);
  const fullRef = useRef<HTMLDivElement>(null);
  const compactRef = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<BarFit>('full');
  const [room, setRoom] = useState(0);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const work = workAreaWidth(host);

  // the display (or its work area) can change under the window
  useEffect(() => {
    const scr = window.screen as Screen & { addEventListener?: (k: string, f: () => void) => void; removeEventListener?: (k: string, f: () => void) => void };
    const on = () => rerender(0);
    scr.addEventListener?.('change', on);
    window.addEventListener('resize', on);
    return () => {
      scr.removeEventListener?.('change', on);
      window.removeEventListener('resize', on);
    };
  }, []);

  // Measured before paint on every render: two hidden rows hold the same chips full and compact.
  useLayoutEffect(() => {
    const bar = barRef.current;
    const chips = chipsRef.current;
    const full = fullRef.current;
    const compact = compactRef.current;
    if (!bar || !chips || !full || !compact || accounts.length === 0) {
      if (fit !== 'full') setFit('full');
      return;
    }
    // everything in the bar except the chip row: controls, separator, "+", padding, gaps
    const rest = bar.getBoundingClientRect().width - chips.getBoundingClientRect().width;
    const next = barFit(work, Math.ceil(rest + full.getBoundingClientRect().width), Math.ceil(rest + compact.getBoundingClientRect().width));
    if (next !== fit) setFit(next);
    const r = Math.floor(work - 2 * BAR_EDGE - rest);
    if (Math.abs(r - room) >= 1) setRoom(r);
  });

  const compact = fit !== 'full';
  const onWheel = (e: WheelEvent) => {
    // a plain mouse wheel scrolls the chip row sideways
    const el = chipsRef.current;
    if (fit !== 'scroll' || !el || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    el.scrollBy({ left: lang === 'he' ? -e.deltaY : e.deltaY });
    e.preventDefault();
  };
  const selectedId = panel?.kind === 'account' ? panel.id : null;

  return (
    <div class={`bar layer is-${phase} bar--${fit}`} data-solid ref={barRef} data-fit={fit}>
      <div class={`bar__chips${fit === 'scroll' ? ' is-scroll' : ''}`} ref={chipsRef} style={fit === 'scroll' && room > 0 ? { maxWidth: `${room}px` } : undefined} onWheel={onWheel}>
        {empty ? (
          <div class="bar__empty" data-act="empty">
            <span class="bar__empty-title">{t(empty.title)}</span>
            <span class="bar__empty-body">{t(empty.body)}</span>
          </div>
        ) : (
          accounts.map((a) => <Chip key={a.id} acc={a} compact={compact} selected={selectedId === a.id} onClick={() => toggle({ kind: 'account', id: a.id })} />)
        )}
      </div>
      <IconButton label={t('bar.add')} class="bar__add" data-act="add-account" active={panel?.kind === 'add'} onClick={() => toggle({ kind: 'add' })}>
        <IconPlus />
      </IconButton>
      <span class="bar__sep" aria-hidden="true" />
      <div class="bar__controls">
        {DEV && host.mock && host.host === 'electron' ? <span class="tag tag--info">{t('bar.engine_mock')}</span> : null}
        {/* a pause means something only to a user who chose moves without a question */}
        {movesByItself(state) ? <button
          type="button"
          class={`auto${auto ? ' is-on' : ''}`}
          data-act="auto"
          aria-pressed={auto}
          title={auto ? t('bar.auto.title.on') : t('bar.auto.title.off')}
          onClick={() => dispatch({ type: 'settings.patch', patch: { transfer: { ...state.settings.transfer, enabled: !auto } } })}
        >
          <span class="auto__box" aria-hidden="true">
            <span class="auto__knob" />
          </span>
          <span class="auto__label">{auto ? t('bar.auto.on') : t('bar.auto.off')}</span>
        </button> : null}
        <IconButton label={t('bar.search')} data-act="search" active={panel?.kind === 'search'} onClick={() => toggle({ kind: 'search' })}>
          <IconSearch />
        </IconButton>
        <IconButton label={t('bar.activity')} data-act="activity" active={panel?.kind === 'activity'} onClick={() => toggle({ kind: 'activity' })}>
          <IconActivity />
        </IconButton>
        <IconButton label={t('bar.settings')} data-act="settings" active={panel?.kind === 'settings'} onClick={() => toggle({ kind: 'settings' })}>
          <IconSettings />
        </IconButton>
      </div>
      {accounts.length > 0 ? (
        <div class="bar__measure" aria-hidden="true" {...{ inert: true }}>
          <div class="bar__measure-row" ref={fullRef}>
            {accounts.map((a) => <Chip key={a.id} acc={a} compact={false} selected={false} measure onClick={() => undefined} />)}
          </div>
          <div class="bar__measure-row" ref={compactRef}>
            {accounts.map((a) => <Chip key={a.id} acc={a} compact selected={false} measure onClick={() => undefined} />)}
          </div>
        </div>
      ) : null}
    </div>
  );
}
