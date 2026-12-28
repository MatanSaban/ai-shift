// The ONE place where the main process meets the engine.
//
// - SHIFT_MOCK=<scenario>  -> dev builds only: the mock engine (no real source is touched); the bar
//                             shows a "demo mode" tag.
// - otherwise              -> the real engine, bundled from src/engine/index.ts to engine/index.mjs
//                             by scripts/build-main.mjs: createEngine({ dataDir, env, log, launcher }).
// - real engine fails to load or start -> an EMPTY state (no accounts, never mock numbers) with one
//   error notice `engine.failed`; its Retry button dispatches `refresh`, which tries again.
//
// The host hands out one stable Engine (a switch), so the window and IPC never re-subscribe.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ActionReply, AppState, Engine, Launcher, Settings, UiAction } from '../shared/contract.ts';
import { DEV } from '../shared/build.ts';
import { defaultSettings } from '../engine/settings.ts';
import type { OpenSigned } from '../engine/trust.ts';
import { createMockEngine } from '../mock/mockEngine.ts';
import { isScenario, type ScenarioName } from '../mock/scenarios.ts';
import type { Log } from './log.ts';

/** The mock engine; null in the release build. The only use of the imports (see src/shared/build.ts). */
const mockTools = typeof __SHIFT_DEV__ === 'undefined' || __SHIFT_DEV__ ? { createMockEngine, isScenario } : null;

export interface HostedEngine {
  engine: Engine;
  mock: ScenarioName | null;
}

export interface EngineHostOptions {
  dataDir: string;
  env: Record<string, string | undefined>;
  log: Log;
  engineLog: Log;
  launcher: Launcher;
  /** Directory that holds the bundled engine (<build output>/engine). */
  engineDir: string;
  /** the user's presence (powerMonitor), for retrying an automatic continue only while the user is away */
  presence?: () => { idleSec: number; locked: boolean; fullscreen?: boolean } | null;
  /** reads the publisher of a program file (signature.ts) */
  openSigned?: OpenSigned;
  /** the display language of Windows (displayLanguage.ts), until the settings hold one */
  language?: Settings['language'];
}

interface EngineModule {
  createEngine(opts: { dataDir: string; env: Record<string, string | undefined>; log: Log; launcher: Launcher; presence?: () => { idleSec: number; locked: boolean; fullscreen?: boolean } | null; openSigned?: OpenSigned; language?: Settings['language'] }): Engine;
}

export const ENGINE_FAILED_NOTICE = 'local-engine-failed';

/** Empty state shown while the real engine is not running. The log has the reason. */
export function failedState(now: number, language?: Settings['language']): AppState {
  return {
    now,
    accounts: [],
    transfers: [],
    activity: [],
    settings: defaultSettings(language),
    notices: [{ id: ENGINE_FAILED_NOTICE, kind: 'error', text: 'engine.failed', taskId: null, at: now }],
  };
}

/** One Engine whose target can be swapped (failed placeholder -> real engine after a retry). */
class EngineSwitch implements Engine {
  private target: Engine;
  private off: () => void = () => undefined;
  private listeners = new Set<(s: AppState) => void>();
  onRetry: (() => Promise<void>) | null = null;

  constructor(initial: Engine) {
    this.target = initial;
    this.attach();
  }

  private attach(): void {
    this.off = this.target.subscribe((s) => {
      for (const l of this.listeners) l(s);
    });
  }

  swap(next: Engine): void {
    this.off();
    this.target = next;
    this.attach();
    const s = next.getState();
    for (const l of this.listeners) l(s);
  }

  start(): Promise<void> {
    return this.target.start();
  }
  stop(atOnce?: boolean): Promise<void> {
    return this.target.stop(atOnce);
  }
  getState(): AppState {
    return this.target.getState();
  }
  subscribe(listener: (state: AppState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  async dispatch(action: UiAction): Promise<ActionReply | void> {
    if (this.onRetry && action.type === 'refresh') return this.onRetry();
    if (this.onRetry && action.type === 'notice.dismiss' && action.id === ENGINE_FAILED_NOTICE) return;
    return this.target.dispatch(action);
  }
}

/** A static engine over a fixed state (the failed placeholder). */
function staticEngine(state: AppState): Engine {
  let s = state;
  const ls = new Set<(x: AppState) => void>();
  return {
    async start() {},
    async stop() {},
    getState: () => s,
    subscribe(l) {
      ls.add(l);
      return () => ls.delete(l);
    },
    async dispatch(a) {
      if (a.type === 'settings.patch') return; // nothing to persist without the engine
      void a;
      for (const l of ls) l(s);
    },
  };
}

export async function hostEngine(o: EngineHostOptions): Promise<HostedEngine> {
  const want = DEV ? o.env.SHIFT_MOCK?.trim() : undefined;
  if (DEV && mockTools && want) {
    const scenario: ScenarioName = mockTools.isScenario(want) ? want : 'normal';
    o.log('info', 'engine: mock', { scenario });
    const engine = mockTools.createMockEngine(scenario);
    await engine.start();
    return { engine, mock: scenario };
  }

  const load = async (): Promise<Engine> => {
    const file = join(o.engineDir, 'index.mjs');
    if (!existsSync(file)) throw new Error(`engine bundle missing: ${file}`);
    const mod = (await import(pathToFileURL(file).href)) as Partial<EngineModule>;
    if (typeof mod.createEngine !== 'function') throw new Error('createEngine not exported');
    const engine = mod.createEngine({ dataDir: o.dataDir, env: o.env, log: o.engineLog, launcher: o.launcher, presence: o.presence, openSigned: o.openSigned, language: o.language });
    await engine.start();
    return engine;
  };

  const sw = new EngineSwitch(staticEngine(failedState(Date.now(), o.language)));
  const tryStart = async (): Promise<boolean> => {
    try {
      const engine = await load();
      sw.onRetry = null;
      sw.swap(engine);
      o.log('info', 'engine: real engine started');
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      o.log('error', 'engine: real engine failed to load or start', { error: e instanceof Error ? e.stack : msg });
      sw.onRetry = async () => {
        o.log('info', 'engine: retry requested');
        await tryStart();
      };
      sw.swap(staticEngine(failedState(Date.now(), o.language)));
      return false;
    }
  };
  await tryStart();
  return { engine: sw, mock: null };
}
