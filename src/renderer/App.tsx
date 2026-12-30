import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { AppState, ProviderId, UiAction, UiOrigin } from '../shared/contract.ts';
import type { HostEvent, HostInfo, LayoutRequest, UpdateState } from '../shared/ui-bridge.ts';
import { solidRects } from './solids.ts';
import { bridge, params } from './bridge.ts';
import { AppCtx, type Ctx } from './ctx.ts';
import { makeT } from './i18n.ts';
import { orderedAccounts, toastsMaxHeight } from './format.ts';
import { Bar, Peek, type PanelKind } from './components/Bar.tsx';
import { AccountPanel } from './components/AccountPanel.tsx';
import { ActivityPanel } from './components/ActivityPanel.tsx';
import { SearchPanel } from './components/SearchPanel.tsx';
import { SettingsPanel } from './components/SettingsPanel.tsx';
import { AddAccountPanel } from './components/AddAccountPanel.tsx';
import { WelcomePanel } from './components/WelcomePanel.tsx';
import { deriveToasts, ToastCard, updateToast, type Toast } from './components/Toasts.tsx';
import { isSticky } from './toastList.ts';
import { withUi } from './uiMeta.ts';

type Phase = 'pre' | 'in' | 'out';

const EXIT_MS = 180;
const QUIET_AFTER_MS = 8000;
const SHOW_GRACE_MS = 4000;

/**
 * Mount / unmount with an enter and exit phase. Before entering, `beforeEnter`
 * grows the window to the new size, so the slide-in is never clipped; after the
 * exit animation the layer unmounts and the window shrinks (ResizeObserver).
 */
function usePresence(open: boolean, beforeEnter: () => Promise<void>, frozen: boolean): { mounted: boolean; phase: Phase } {
  const [mounted, setMounted] = useState(open);
  const [phase, setPhase] = useState<Phase>(open ? 'in' : 'out');
  useEffect(() => {
    let cancelled = false;
    if (open) {
      setMounted(true);
      if (frozen) {
        setPhase('in');
        return;
      }
      setPhase((p) => (p === 'in' ? 'in' : 'pre'));
      requestAnimationFrame(() => {
        void beforeEnter().then(() => {
          if (!cancelled) requestAnimationFrame(() => !cancelled && setPhase('in'));
        });
      });
      return () => {
        cancelled = true;
      };
    }
    setPhase('out');
    const id = setTimeout(() => !cancelled && setMounted(false), frozen ? 0 : EXIT_MS);
    return () => {
      cancelled = true;
      clearTimeout(id);
    };
  }, [open]);
  return { mounted, phase };
}

type ForcedView = 'peek' | 'bar' | 'account' | 'search' | 'activity' | 'settings' | 'add' | 'welcome' | null;

function forcedView(): ForcedView {
  const v = params.get('view');
  return v === 'peek' || v === 'bar' || v === 'account' || v === 'search' || v === 'activity' || v === 'settings' || v === 'add' || v === 'welcome' ? v : null;
}

/**
 * The work area height of the display the widget is on (DIP). In Electron `screen` is the
 * window's display; `?workh=<n>` overrides it for shots.
 */
function workAreaHeight(): number {
  const forced = Number(params.get('workh'));
  if (Number.isFinite(forced) && forced > 0) return forced;
  return window.screen?.availHeight || 1032;
}

/** How long the Add panel waits for the new account to show up in the state before it gives up. */
const ADD_WAIT_MS = 6000;

export function App({ initial, initialUpdate, host }: { initial: AppState; initialUpdate: UpdateState; host: HostInfo }) {
  const [state, setState] = useState<AppState>(initial);
  const [update, setUpdate] = useState<UpdateState>(initialUpdate);
  const forced = useMemo(forcedView, []);
  const frozen = host.frozen;
  const lang = state.settings.language;
  const t = useMemo(() => makeT(lang, true), [lang]);

  useEffect(() => bridge.subscribe(setState), []);
  useEffect(() => bridge.onUpdate(setUpdate), []);

  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'he' ? 'rtl' : 'ltr';
  }, [lang]);

  // ---- UI state ---------------------------------------------------------
  const initialPanel = (): PanelKind | null => {
    if (forced === 'welcome' || (forced === null && host.welcome)) return { kind: 'welcome' };
    if (forced === 'search') return { kind: 'search' };
    if (forced === 'activity') return { kind: 'activity' };
    if (forced === 'settings') return { kind: 'settings' };
    if (forced === 'add') return { kind: 'add' };
    if (forced === 'account') {
      const id = params.get('account') ?? orderedAccounts(initial)[0]?.id;
      return id ? { kind: 'account', id } : null;
    }
    return null;
  };
  // the first start: its card stays until it is answered, a click somewhere else does not take it away unread
  const unread = useRef(forced === null && host.welcome);
  const [revealed, setRevealed] = useState((forced !== null && forced !== 'peek') || unread.current);
  const [panel, setPanel] = useState<PanelKind | null>(initialPanel);
  const [inside, setInside] = useState(false);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [quiet, setQuiet] = useState<Set<string>>(() => new Set());
  // the account name is being edited in the panel header (the window must take the keyboard)
  const [editing, setEditing] = useState(false);
  // the panel whose search field is in use (the same); another panel starts without the keyboard, the search itself with it
  const [typingIn, setTypingIn] = useState<PanelKind | null>(panel?.kind === 'search' ? panel : null);
  const clearSearch = useRef<(() => void) | null>(null);
  // the last press began in the search field or on the pencil of the name
  const pressedIn = useRef(false);
  // account.add sent, waiting for the new account to appear
  const [addBusy, setAddBusy] = useState(false);
  const pendingAdd = useRef<{ provider: ProviderId; known: Set<string>; notices: Set<string> } | null>(null);
  const [graceUntil, setGraceUntil] = useState(0);
  const seen = useRef<Set<string> | null>(null);

  const allToasts = useMemo(() => [...deriveToasts(state, hidden), ...updateToast(update)], [state, hidden, update]);
  const showToastsParam = params.get('toasts');
  const toasts: Toast[] = useMemo(() => {
    if (showToastsParam === '0') return [];
    return allToasts.filter((x) => !quiet.has(x.key));
  }, [allToasts, quiet, showToastsParam]);

  // New toasts reveal the bar by themselves; quiet kinds fold away after a while.
  useEffect(() => {
    if (forced) return;
    const keys = new Set(allToasts.map((x) => x.key));
    if (seen.current === null) {
      seen.current = keys;
      if (allToasts.length > 0) setRevealed(true);
      for (const x of allToasts) if (!isSticky(x)) scheduleQuiet(x.key);
      return;
    }
    let fresh = false;
    for (const x of allToasts) {
      if (!seen.current.has(x.key)) {
        fresh = true;
        if (!isSticky(x)) scheduleQuiet(x.key);
      }
    }
    seen.current = keys;
    if (fresh) setRevealed(true);
  }, [allToasts]);

  const insideRef = useRef(false);
  insideRef.current = inside;
  const scheduleQuiet = (key: string) => {
    if (frozen) return;
    const tryQuiet = () => {
      if (insideRef.current) setTimeout(tryQuiet, 1500);
      else setQuiet((q) => new Set(q).add(key));
    };
    setTimeout(tryQuiet, QUIET_AFTER_MS);
  };

  // Hover: reveal after revealDelayMs inside, hide after hideDelayMs outside.
  const canHide = panel === null && toasts.length === 0;
  useEffect(() => {
    if (forced || frozen) return;
    const d = state.settings.display;
    if (inside && !revealed) {
      const id = setTimeout(() => setRevealed(true), d.revealDelayMs);
      return () => clearTimeout(id);
    }
    if (!inside && revealed && canHide) {
      const wait = Math.max(d.hideDelayMs, graceUntil - Date.now());
      const id = setTimeout(() => setRevealed(false), wait);
      return () => clearTimeout(id);
    }
    return undefined;
  }, [inside, revealed, canHide, graceUntil, state.settings.display.revealDelayMs, state.settings.display.hideDelayMs]);

  const closePanel = useCallback(() => {
    unread.current = false;
    setPanel(null);
  }, []);
  const closeFromOutside = useCallback(() => setPanel((p) => (p?.kind === 'welcome' && unread.current ? p : null)), []);
  // Escape empties a search field with text in it, and closes the panel only when there is none
  const onEscape = useCallback(() => (clearSearch.current ? clearSearch.current() : closeFromOutside()), []);
  const openPanel = useCallback((p: PanelKind | null) => {
    unread.current = false;
    setPanel(p);
    setTypingIn(p?.kind === 'search' ? p : null);
    if (p) setRevealed(true);
  }, []);

  // Host events (Electron main) and the browser equivalents.
  useEffect(() => {
    const off = bridge.onHostEvent((e: HostEvent) => {
      switch (e.type) {
        case 'hover':
          setInside(e.inside);
          break;
        case 'outside-click':
          closeFromOutside();
          break;
        case 'escape':
          onEscape();
          break;
        case 'command':
          setGraceUntil(Date.now() + SHOW_GRACE_MS);
          setRevealed(true);
          if (e.command === 'settings') setPanel({ kind: 'settings' });
          if (e.command === 'activity') setPanel({ kind: 'activity' });
          break;
        case 'hidden':
          break;
      }
    });
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !ev.repeat) onEscape(); // held down it is one Escape
    };
    // A press outside the opaque parts (transparent gaps, or anywhere else in a browser) closes the panel.
    const onDown = (ev: MouseEvent) => {
      if (!(ev.target as HTMLElement | null)?.closest?.('[data-solid]')) closeFromOutside();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      off();
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, []);

  // ---- window layout ------------------------------------------------------
  const sheetRef = useRef<HTMLDivElement>(null);
  const last = useRef<string>('');
  const flags = useRef({ focusable: false, panelOpen: false });
  // Focusable only while something with inputs is open: Settings, the Add panel, the name editor, a search field in use.
  flags.current = { focusable: panel?.kind === 'settings' || (panel?.kind === 'add' && !addBusy) || (panel?.kind === 'account' && editing) || (panel !== null && panel === typingIn), panelOpen: panel !== null };

  const syncLayout = useCallback(async () => {
    const el = sheetRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    let width = Math.ceil(r.width);
    if (width % 2) width += 1; // even widths keep a centred window from shifting by half a pixel
    const req: LayoutRequest = { width, height: Math.ceil(r.height), ...flags.current, solids: solidRects(el) };
    const key = JSON.stringify(req);
    if (key === last.current) return;
    last.current = key;
    await bridge.layout(req);
  }, []);

  useEffect(() => {
    const el = sheetRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => void syncLayout());
    ro.observe(el);
    // The opaque rectangles also move without a size change: at the end of a reveal / panel
    // animation, and when a toast or chip shifts. Re-sync then, plus a cheap safety tick
    // (the request is only sent when something changed).
    const after = () => void syncLayout();
    el.addEventListener('transitionend', after);
    el.addEventListener('animationend', after);
    const tick = setInterval(after, 250);
    void syncLayout();
    return () => {
      ro.disconnect();
      el.removeEventListener('transitionend', after);
      el.removeEventListener('animationend', after);
      clearInterval(tick);
    };
  }, []);
  // After every render: a layer that starts closing (`is-out`) stops counting as solid at once.
  // The request is only sent when size, flags or rectangles changed.
  useEffect(() => void syncLayout());

  // ---- accounts coming and going ------------------------------------------
  const submitAdd = useCallback(async (provider: ProviderId, label: string | null) => {
    pendingAdd.current = { provider, known: new Set(state.accounts.map((a) => a.id)), notices: new Set(state.notices.map((n) => n.id)) };
    setAddBusy(true);
    // Give the keyboard back BEFORE the sign-in window opens, so its focus does not read as a click outside.
    flags.current = { ...flags.current, focusable: false };
    await syncLayout();
    await bridge.dispatch({ type: 'account.add', provider, label });
    setTimeout(() => {
      if (!pendingAdd.current) return;
      pendingAdd.current = null;
      setAddBusy(false);
      setPanel((p) => (p?.kind === 'add' ? null : p));
    }, ADD_WAIT_MS);
  }, [state.accounts, state.notices]);

  useEffect(() => {
    const p = pendingAdd.current;
    if (p) {
      const fresh = state.accounts.find((a) => !p.known.has(a.id) && a.provider === p.provider) ?? state.accounts.find((a) => !p.known.has(a.id));
      // a failure arrives as a notice (account.add_failed, account.claude_app_missing, ...): the toast explains it
      const failed = state.notices.some((n) => !p.notices.has(n.id) && n.text.startsWith('account.'));
      if (fresh || failed) {
        pendingAdd.current = null;
        setAddBusy(false);
        setPanel((cur) => (cur?.kind === 'add' ? (fresh ? { kind: 'account', id: fresh.id } : null) : cur));
      }
    }
    // the open account panel follows its account: a placeholder replaced by the real account, or gone
    if (panel?.kind === 'account' && !state.accounts.some((a) => a.id === panel.id)) {
      const next = state.accounts.find((a) => a.replaces === panel.id);
      setPanel(next ? { kind: 'account', id: next.id } : null);
    }
  }, [state.accounts, state.notices]);


  // ---- presence -----------------------------------------------------------
  const barOpen = revealed;
  const peekP = usePresence(!barOpen, syncLayout, frozen);
  const barP = usePresence(barOpen, syncLayout, frozen);
  const toastsP = usePresence(barOpen && toasts.length > 0 && (forced === null || forced === 'bar' || showToastsParam === '1'), syncLayout, frozen);
  const panelP = usePresence(barOpen && panel !== null, syncLayout, frozen);

  // Keep the last panel content while it animates out.
  const lastPanel = useRef<PanelKind | null>(panel);
  if (panel) lastPanel.current = panel;
  const shownPanel = panel ?? lastPanel.current;
  const panelAccount = shownPanel?.kind === 'account' ? state.accounts.find((a) => a.id === shownPanel.id) ?? state.accounts.find((a) => a.replaces === shownPanel.id) ?? null : null;

  const lastToasts = useRef<Toast[]>(toasts);
  if (toasts.length) lastToasts.current = toasts;
  const shownToasts = toasts.length ? toasts : lastToasts.current;

  const ctx: Ctx = {
    state,
    t,
    lang,
    now: state.now,
    host,
    dispatch: (a: UiAction, ev?: Event) => void bridge.dispatch(withUi(a, 'bar', ev)),
    copy: (text: string) => bridge.copyText(text),
    // the engine answers the prompt (stored, or a brief built on demand); the copy itself takes the
    // same path as the card's copy button (main's shift:copy, navigator.clipboard in the browser)
    copyPrompt: async (taskId: string, accountId: string) => {
      const r = await bridge.dispatch(withUi({ type: 'task.copy_prompt', taskId, accountId }, 'panel'));
      if (!r || !('prompt' in r)) return r && 'error' in r ? r.error : 'copy.failed';
      // main refuses (rejects) a text it does not copy: the row says so instead of "Copied"
      try { await bridge.copyText(r.prompt); } catch (err) { return /copy\.[a-z_]+/.exec(String(err))?.[0] ?? 'copy.failed'; }
      return null;
    },
    update,
    // what comes of it arrives through onUpdate, like everything else about it
    tellUpdater: (verb) => void bridge.update(verb),
    // a field that goes gives back only what its own panel has: the next panel may have the keyboard already
    typing: (on) => setTypingIn((cur) => (on ? panel : cur === panel ? null : cur)),
    clearSearch,
  };
  // each region names itself as the origin of its actions (main logs it)
  const ctxFor = (origin: UiOrigin): Ctx => ({ ...ctx, dispatch: (a: UiAction, ev?: Event) => void bridge.dispatch(withUi(a, origin, ev)) });
  const panelOrigin: UiOrigin = shownPanel?.kind === 'account' || shownPanel?.kind === 'search' ? 'panel' : shownPanel?.kind === 'settings' ? 'settings' : shownPanel?.kind === 'activity' ? 'activity' : 'add';

  const hide = (key: string) => setHidden((h) => new Set(h).add(key));

  const toastStack = (
    // never taller than the display's work area (minus the bar and an open panel); scrolls inside
    <AppCtx.Provider value={ctxFor('toast')}>
      <div class={`toasts layer is-${toastsP.phase}`} data-clip data-act="toasts" style={{ maxHeight: `${toastsMaxHeight(workAreaHeight(), panelP.mounted)}px` }}>
        {shownToasts.map((x) => (
          <ToastCard key={x.key} toast={x} onHide={hide} />
        ))}
      </div>
    </AppCtx.Provider>
  );

  return (
    <AppCtx.Provider value={ctx}>
      <div class={`stage${frozen ? ' is-frozen' : ''}`}>
        <div
          class="sheet"
          ref={sheetRef}
          onMouseEnter={() => setInside(true)}
          onMouseLeave={() => setInside(false)}
          // A click beside the search field gives the keyboard back to the window the user was in, as leaving the name
          // editor does: an app that the click opens then does not close the panel. Not a "click" of the keyboard
          // (detail 0): it goes on from there. The bar opens panels, the pencil the name editor: they decide themselves.
          // A selection that is dragged out of the field ends as a click beside it: there it counts where it began.
          onMouseDown={(e) => {
            pressedIn.current = (e.target as Element).closest('.search, .name-edit') !== null;
          }}
          onClick={(e) => {
            if (e.detail > 0 && !pressedIn.current && !(e.target as Element).closest('.search, .name-edit, .bar')) setTypingIn(null);
          }}
        >
          <div class="sheet__top">
            {peekP.mounted ? <Peek phase={peekP.phase} /> : null}
            {barP.mounted ? <Bar phase={barP.phase} panel={panel} onPanel={openPanel} /> : null}
          </div>
          <AppCtx.Provider value={ctxFor(panelOrigin)}>
          {panelP.mounted && shownPanel ? (
            shownPanel.kind === 'account' && panelAccount ? (
              <AccountPanel
                key={panelAccount.id}
                account={panelAccount}
                phase={panelP.phase}
                onClose={closePanel}
                onAdd={() => openPanel({ kind: 'add' })}
                initialLeave={params.get('leave') === '1'}
                onEditing={(on) => {
                  setEditing(on);
                  if (on) setTypingIn(null);
                }}
                startEditing={params.get('edit') === '1'}
                initialMenu={params.get('menu') === 'first' ? panelAccount.tasks.find((x) => x.status === 'limit_stopped')?.id ?? panelAccount.tasks[0]?.id : params.get('menu')}
                initialMark={params.get('mark')}
              />
            ) : shownPanel.kind === 'search' ? (
              <SearchPanel phase={panelP.phase} onClose={closePanel} onAdd={() => openPanel({ kind: 'add' })} />
            ) : shownPanel.kind === 'activity' ? (
              <ActivityPanel phase={panelP.phase} onClose={closePanel} />
            ) : shownPanel.kind === 'settings' ? (
              <SettingsPanel phase={panelP.phase} onClose={closePanel} onAdd={() => openPanel({ kind: 'add' })} onWelcome={() => openPanel({ kind: 'welcome' })} />
            ) : shownPanel.kind === 'welcome' ? (
              <WelcomePanel phase={panelP.phase} onDone={closePanel} />
            ) : shownPanel.kind === 'add' ? (
              <AddAccountPanel phase={panelP.phase} onClose={closePanel} onSubmit={(p, l) => void submitAdd(p, l)} busy={addBusy} initialProvider={params.get('provider') === 'codex' ? 'codex' : 'claude'} />
            ) : null
          ) : null}
          </AppCtx.Provider>
          {/* the toasts come AFTER the panel slot, so with a panel open they sit below it and a toast that
              appears, grows or goes never moves the panel; without a panel they sit right under the bar. They have
              one place in the tree, so opening or closing a panel never remounts the stack (a card's "Copied" or
              countdown state, hidden cards stay as they are) */}
          {toastsP.mounted ? toastStack : null}
        </div>
      </div>
    </AppCtx.Provider>
  );
}
