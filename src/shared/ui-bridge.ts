// The `window.shift` bridge between the renderer and the Electron main process
// (UI-only; the engine never imports this). Types only.
import type { ActionReply, AppState, UiAction } from './contract.ts';

export interface LayoutRequest {
  width: number;               // DIP, the exact visible size of the widget
  height: number;
  focusable: boolean;          // true only while a panel with inputs is open
  panelOpen: boolean;          // a panel is open: watch for click outside / Esc
  // the opaque parts ([data-solid]) in window-relative DIP. Main decides
  // click-through from these and the cursor; it is the only owner of that state.
  solids: SolidRect[];
}

export interface SolidRect { x: number; y: number; width: number; height: number }

export interface DisplayInfo { id: number; label: string; primary: boolean; width: number; height: number; scale: number }

export interface HostInfo {
  host: 'electron' | 'browser';
  mock: string | null;           // scenario name when the mock engine runs
  frozen: boolean;               // shots: no timers, no animation
  welcome: boolean;              // the first start on this PC: show the first-run card
}

/** What the About part and the credit can open. Main knows the paths and addresses; the page only names the place. */
export type Place = 'data' | 'licence' | 'homepage' | 'repository' | 'credit';

export type HostEvent =
  | { type: 'hover'; inside: boolean }      // pointer inside / outside the window bounds (main polls the cursor)
  | { type: 'outside-click' }               // mouse pressed outside the widget while a panel is open
  | { type: 'escape' }                      // Esc pressed while a panel is open
  | { type: 'command'; command: 'show' | 'settings' | 'activity' }
  | { type: 'hidden'; hidden: boolean };    // hidden for a fullscreen app

export interface ShiftBridge {
  getState(): Promise<AppState>;
  subscribe(cb: (state: AppState) => void): () => void;
  /** task.copy_prompt answers with the prompt (or an error key); other actions answer nothing */
  dispatch(action: UiAction): Promise<ActionReply | void>;
  info(): Promise<HostInfo>;
  displays(): Promise<DisplayInfo[]>;
  layout(req: LayoutRequest): Promise<void>;
  onHostEvent(cb: (e: HostEvent) => void): () => void;
  copyText(text: string): Promise<void>;
  open(what: Place): Promise<void>;
}
