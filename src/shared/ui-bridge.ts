// The `window.shift` bridge between the renderer and the Electron main process
// (UI-only; the engine never imports this). Types, and the one value that both sides need (NO_UPDATES).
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
export type Place = 'data' | 'licence' | 'homepage' | 'repository' | 'credit' | 'instagram' | 'release';

/** All that the page can ask of the updater (src/main/update/updater.ts): one of these words, and nothing with it. */
export type UpdateVerb = 'get' | 'check' | 'install' | 'cancel' | 'later';

export type UpdatePhase = 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'waiting' | 'installing' | 'updated' | 'failed';

/** What went wrong. Texts: `update.failed.<this>`. */
export type UpdateFailure = 'network' | 'space' | 'damaged' | 'refused' | 'start' | 'installer';

export interface UpdateState {
  supported: boolean;            // false = this build never looks for a new version: no switch, no button, no card
  byHand: boolean;               // this installation cannot replace itself: the page offers the download page instead
  phase: UpdatePhase;
  card: boolean;                 // worth a card of its own, not only the line in About
  version: string | null;        // out of the signed manifest: the version on offer; `updated` = the one that runs now
  size: number | null;           // of its installer, in bytes
  percent: number;               // of the download
  waitingFor: 'move' | 'fullscreen' | null;
  failure: UpdateFailure | null;
  checkedAt: number | null;      // epoch ms of the last check that got a valid answer
  checkPause: boolean;           // the last click on "Check now" was a moment ago: another one does nothing yet
  installPause: boolean;         // the same for the click that installs
}

/** What a build without an updater says, and the page until it knows better. */
export const NO_UPDATES: UpdateState = { supported: false, byHand: false, phase: 'idle', card: false, version: null, size: null, percent: 0, waitingFor: null, failure: null, checkedAt: null, checkPause: false, installPause: false };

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
  update(verb: UpdateVerb): Promise<UpdateState>;
  onUpdate(cb: (state: UpdateState) => void): () => void;
}
