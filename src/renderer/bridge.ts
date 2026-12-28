// Picks the host bridge: the Electron preload (`window.shift`) or, in a plain browser
// (dev builds only), an in-page mock engine selected with `?mock=<scenario>`.
import type { AppState } from '../shared/contract.ts';
import type { ShiftBridge, DisplayInfo, HostEvent, HostInfo, LayoutRequest } from '../shared/ui-bridge.ts';
import { DEV } from '../shared/build.ts';
import { createMockEngine } from '../mock/mockEngine.ts';
import { isScenario } from '../mock/scenarios.ts';

declare global {
  interface Window { shift?: ShiftBridge }
}

/** The page address options (`?view=...`): screenshots and browser work; always empty in the release build. */
export const params = new URLSearchParams(DEV ? location.search : '');

function browserBridge(): ShiftBridge {
  const name = params.get('mock');
  const scenario = isScenario(name) ? name : 'normal';
  const frozen = params.get('freeze') === '1';
  // `route=P` or `route=S`: as if this build offered the automatic continue
  const route = params.get('route');
  const engine = createMockEngine(scenario, { frozen, ...(route === 'P' || route === 'S' ? { continueRoute: route } : {}) });
  const lang = params.get('lang');
  if (lang === 'en' || lang === 'he') void engine.dispatch({ type: 'settings.patch', patch: { language: lang } });
  void engine.start();
  const hostListeners = new Set<(e: HostEvent) => void>();
  (window as unknown as { __shiftHost: (e: HostEvent) => void }).__shiftHost = (e) => {
    for (const l of hostListeners) l(e);
  };
  let lastLayout: LayoutRequest | null = null;
  return {
    async getState() {
      return engine.getState();
    },
    subscribe(cb: (s: AppState) => void) {
      return engine.subscribe(cb);
    },
    dispatch(action) {
      // eslint-disable-next-line no-console
      console.info('[ai-shift mock] dispatch', action);
      return engine.dispatch(action);
    },
    async info(): Promise<HostInfo> {
      // `welcome=1`: the first start, with its card open
      return { host: 'browser', mock: scenario, frozen, welcome: params.get('welcome') === '1' };
    },
    async displays(): Promise<DisplayInfo[]> {
      return [
        { id: 1, label: '2560x1440', primary: true, width: 2048, height: 1152, scale: 1.25 },
        { id: 2, label: '1920x1080', primary: false, width: 1920, height: 1080, scale: 1 },
        { id: 3, label: '1920x1080', primary: false, width: 1920, height: 1080, scale: 1 },
      ];
    },
    async layout(req) {
      lastLayout = req;
      (window as unknown as { __shiftLayout: LayoutRequest | null }).__shiftLayout = lastLayout;
    },
    onHostEvent(cb) {
      hostListeners.add(cb);
      return () => hostListeners.delete(cb);
    },
    async copyText(text) {
      // like main (COPY_MAX_CHARS): a text that long is refused, not silently dropped
      if (text.length >= 20_000) throw new Error('copy.too_long');
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        // a write the browser refused is reported like main's refusal (the row says "Not copied")
        throw new Error('copy.failed');
      }
    },
    async open(what) {
      console.info('[ai-shift mock] open', what);
    },
  };
}

function missingBridge(): never {
  throw new Error('AI-Shift: the preload bridge is missing');
}

export const bridge: ShiftBridge = window.shift ?? (DEV ? browserBridge() : missingBridge());
export const inElectron = !!window.shift;
