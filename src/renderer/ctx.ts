import { createContext } from 'preact';
import { useContext } from 'preact/hooks';
import type { AppState, UiAction } from '../shared/contract.ts';
import type { HostInfo, UpdateState, UpdateVerb } from '../shared/ui-bridge.ts';
import type { Lang, T } from './i18n.ts';

export interface Ctx {
  state: AppState;
  t: T;
  lang: Lang;
  now: number;
  host: HostInfo;
  /** ev = the click that sent it (logged by main for the transfer-bound buttons); the origin comes from the region's provider */
  dispatch(action: UiAction, ev?: Event): void;
  copy(text: string): Promise<void>;
  /** the row's copy button: asks the engine for the prompt and copies it; resolves null or an error key */
  copyPrompt(taskId: string, accountId: string): Promise<string | null>;
  /** new versions of the app: how far it is, and the one word that a click says about it (components/Update.tsx) */
  update: UpdateState;
  tellUpdater(verb: UpdateVerb): void;
}

export const AppCtx = createContext<Ctx | null>(null);

export function useApp(): Ctx {
  const c = useContext(AppCtx);
  if (!c) throw new Error('AppCtx missing');
  return c;
}
