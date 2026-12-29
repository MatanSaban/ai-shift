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
  /** a search field is in use, so the window takes the keyboard for the open panel; false gives it back (components/SearchField.tsx) */
  typing(on: boolean): void;
  /** empties the search field that has text in it (null = there is none): what Escape does before anything else */
  clearSearch: { current: (() => void) | null };
}

export const AppCtx = createContext<Ctx | null>(null);

export function useApp(): Ctx {
  const c = useContext(AppCtx);
  if (!c) throw new Error('AppCtx missing');
  return c;
}
