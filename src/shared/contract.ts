export type ProviderId = 'claude' | 'codex';
export type Health = 'ok' | 'warn' | 'exhausted' | 'unknown';
export type WindowKind = 'session' | 'weekly' | 'weekly_model' | 'other';

export interface UsageWindow {
  id: string;                    // stable per account, e.g. 'seven_day', 'five_hour', 'seven_day_fable', 'codex:10080'
  kind: WindowKind;
  model: string | null;          // for weekly_model
  windowMinutes: number | null;
  usedPercent: number | null;    // 0..100
  resetsAt: number | null;       // epoch ms
  exhausted: boolean;
}

export type UsageSource = 'cli_usage' | 'desktop_history' | 'limit_event' | 'app_server' | 'rollout' | 'none';

export interface UsageSnapshot {
  windows: UsageWindow[];
  source: UsageSource;
  dataAt: number | null;         // epoch ms the numbers describe
  stale: boolean;
  note: string | null;           // i18n key, e.g. 'usage.needs_seat', 'usage.last_known'
}

export type SurfaceKind = 'claude_desktop' | 'claude_cli' | 'codex_app' | 'codex_cli';
export interface Surface { kind: SurfaceKind; ready: boolean; detail: string | null; }

export type TaskStatus = 'running' | 'idle' | 'limit_stopped' | 'moved';
export type TransferMethod = 'claude_desktop' | 'claude_cli' | 'codex_brief';
// 'pending' = ask mode: waiting for transfer.confirm (dismissing its notice cancels it). 'countdown' = automatic move after startsAt.
export type TransferState = 'countdown' | 'running' | 'awaiting_user' | 'done' | 'failed' | 'cancelled' | 'pending';

export interface TransferInfo {
  id: string;
  taskId: string;
  fromAccountId: string;
  toAccountId: string;
  method: TransferMethod;
  state: TransferState;
  trigger: 'limit' | 'threshold' | 'manual';
  startsAt: number | null;       // end of the cancel countdown
  updatedAt: number;
  detail: string | null;         // i18n key (always a key, never ready-made text)
  prompt?: string | null;        // text the user may need to paste / send (the "copy prompt" button); set for awaiting_user
  originFolder?: string | null;  // with detail 'transfer.folder_gone': the project folder to choose in the Claude app; null = unknown, or gone too
  retry?: { until: number; nextAt: number; attempts: number } | null; // AI-Shift retries the automatic continue while the user is away (until = end of the window, nextAt = next attempt)
  // set on an awaiting_user hand-over that is a prefilled draft in the target app (one per target at a time):
  // behind = transfers queued behind it for the same target; auto = AI-Shift notices the send by itself (Codex app drafts)
  draft?: { behind: number; auto: boolean } | null;
  notStarted?: ContinueRefusal | null; // why the automatic continue did not start it (state awaiting_user)
  canStart?: boolean; // tasks.continue can start it: it waits here after a limit, and the automatic continue is switched on
}

export interface TaskState {
  /** false when only metadata is available, so transferring would lose the conversation. */
  transferable?: boolean;
  note?: string | null;
  id: string;                    // claude: cliSessionId
  accountId: string;
  title: string;
  cwd: string | null;
  model: string | null;
  permissionMode: string | null;
  lastActivityAt: number;
  status: TaskStatus;
  // limit.kind: 'session' | 'weekly' | 'model:<name>' (per-model, e.g. 'model:Fable 5') | 'spend' | 'other'
  // supersededAt = dataAt of a fresh /usage reading, taken after the stop, that shows this limit lifted
  // (e.g. the plan was renewed): the stop no longer blocks the account and no automatic move starts for it
  limit: { message: string; kind: string | null; at: number; resetsAt: number | null; supersededAt?: number } | null;
  transfer: TransferInfo | null;
  // filled by the engine: what the row's copy button copies. 'stored' = the prompt of the latest transfer
  // of this conversation; 'build' = a brief is written on demand; 'none' = nothing can be built (no local transcript)
  promptCopy?: 'stored' | 'build' | 'none';
}

export interface AccountState {
  id: string;                    // 'claude:<account8>' | 'codex:<account8>'
  provider: ProviderId;
  label: string;
  defaultLabel: string;           // automatic name. `label` = the user's name for it (settings.accounts[id].label) when set, else defaultLabel. Providers return both with the same value; the engine applies the override.
  origin: 'detected' | 'added';   // added = created in AI-Shift with account.add
  pending: boolean;               // added, but nobody is signed in / it is not detected yet: no usage, no tasks, never a transfer target
  removable: boolean;             // account.remove is allowed (only records AI-Shift owns: pending Claude profiles, added Codex seats)
  replaces?: string;              // a pending placeholder id that became this account; the engine moves that id's settings entry and its place in transfer.order to this id (idempotent, the field may stay set)
  receiveMethod: TransferMethod | null;   // the method a move to this account would use right now (readyMethod with the current settings); null = cannot receive
  plan: string | null;
  health: Health;
  blockedUntil: number | null;   // epoch ms while exhausted
  usage: UsageSnapshot;
  surfaces: Surface[];
  seat: { connected: boolean; detail: string | null; note?: string }; // note: an i18n key about the check of the sign-in, shown beside the account; it does not change the status
  // the user's settings.json and CLAUDE.md in the folder of this account's own sign-in (Claude); absent = they are there.
  // missing = they could not be put there: nothing is started on it. changed = a session of this account changed them there:
  // they stay as they are until the user chooses (seat.settings). behind = changed, and the user's own changed since:
  // until the choice no conversation is moved there in a terminal (nor while changed took one of the user's rules away, or
  // the line in CLAUDE.md that imports the user's own). own = the user chose that this account keeps its own
  seatSettings?: { state: 'missing' | 'changed' | 'behind' | 'own'; files: string[] };
  tasks: TaskState[];
  disconnectable?: boolean;       // account.disconnect is allowed: the app holds a sign-in of this account that can be deleted (the account itself stays)
}

export interface Settings {
  version: 1;
  language: 'he' | 'en';
  startWithWindows: boolean;                // default false; the installed app keeps the login item in step with it (src/main/loginItem.ts)
  updates: { check: boolean };              // default true: look for a new version once a day (src/main/update/updater.ts); off = no request unless the user clicks "Check now"
  display: { monitor: 'primary' | number; hideOnFullscreen: boolean; revealDelayMs: number; hideDelayMs: number };
  accounts: Record<string, { label: string | null; enabled: boolean; hidden: boolean; target?: boolean }>;
  // hidden (default false): not shown in peek / bar / move menu, never a source or a target of the rules; still present in AppState.accounts so Settings can list it
  // target (default false): the user allowed moves to this account; without it nothing is moved there, by the rules or by hand
  transfer: {
    enabled: boolean;                       // master switch for automatic moves
    onLimit: 'auto' | 'ask' | 'off';
    thresholdPercent: number | null;        // null = off; crossing it raises an 'ask' notice, never an automatic move
    countdownSec: number;                   // cancel window before an automatic move
    freshnessMin: number;                   // only limit stops newer than this are moved automatically
    order: string[];                        // account ids, most preferred first
    claudeMethod: 'claude_desktop' | 'claude_cli';
    cliPermissionMode: 'default' | 'inherit' | 'acceptEdits' | 'auto' | 'plan'; // --permission-mode of a Claude session that a move starts in a terminal; 'default' asks before it acts and is what AI-Shift starts with, 'inherit' = no flag: Claude Code decides, and it may work without asking
    continuePrompt: string;
  };
}

// text is an i18n key; its values are in params
export interface ActivityEntry { id: string; at: number; kind: string; accountId: string | null; taskId: string | null; text: string; params?: Record<string, string | number>; }

export interface AppState {
  now: number;
  accounts: AccountState[];
  transfers: TransferInfo[];     // active + recent
  activity: ActivityEntry[];     // newest first, capped
  settings: Settings;
  // notice text is always an i18n key; its values (account label, percent, reset epoch ms, task title, ...) are in params
  notices: { id: string; kind: 'limit' | 'threshold' | 'transfer' | 'error' | 'info'; text: string; taskId: string | null; at: number; params?: Record<string, string | number> }[];
  autoContinue?: ContinueView;   // absent in a build that does not offer it (src/shared/autoContinue.ts)
  // what was found on this PC, for the empty states of the bar; absent = not known
  found?: Record<ProviderId, ProgramFound>;
}

/** looking = the first search still runs; refused = found, but not the vendor's own signed program; unreadable = found, but its file cannot be checked right now (tried again soon); no_code = the Claude app is there, its Code tab was never used */
export type ProgramFound = 'looking' | 'missing' | 'refused' | 'unreadable' | 'no_code' | 'ok';

export type UiAction =
  | { type: 'refresh'; accountId?: string }
  | { type: 'settings.patch'; patch: Partial<Settings> | Record<string, unknown> }
  | { type: 'transfer.request'; taskId: string; toAccountId: string; method?: TransferMethod; fromAccountId?: string } // fromAccountId = the account the task is moved from
  | { type: 'transfer.cancel'; transferId: string }
  | { type: 'transfer.confirm'; transferId: string; consent?: ProviderId } // consent: the question before the first move to this company was answered with yes
  | { type: 'transfer.sent'; transferId: string }   // the user sent the waiting draft: done, the next queued draft to that target may go
  | { type: 'transfer.skip'; transferId: string }   // the user does not want the waiting draft: cancelled (no success), the queue goes on
  | { type: 'briefs.delete' }                       // every stored brief goes, also that of a move that still waits for the user
  | { type: 'seat.settings'; accountId: string; use: 'main' | 'own' } // the answer to AccountState.seatSettings: take the user's own files there again, or leave the changed ones
  | { type: 'seat.connect'; accountId: string }
  | { type: 'account.open'; accountId: string }
  | { type: 'task.open'; taskId: string; accountId?: string } // accountId = the account whose copy to open
  | { type: 'notice.dismiss'; id: string }
  | { type: 'account.add'; provider: ProviderId; label: string | null }
  | { type: 'account.remove'; accountId: string }
  | { type: 'tasks.continue'; accountId: string; taskIds: string[] } // the marked conversations, which AI-Shift moved to this account after a limit, go on there (the automatic continue, by a click)
  | ContinueAction
  | { type: 'continue.test'; accountId: string; taskId: string } // only in the test channel: rings for any conversation of this account
  | { type: 'task.copy_prompt'; taskId: string; accountId: string } // the hand-over prompt of this conversation (stored, else built on demand); the reply carries it, the renderer copies it
  | { type: 'account.disconnect'; accountId: string }; // delete the app's own sign-in of an account that stays in the list

/**
 * Which part of the UI sent an action, and how the click arrived (for the log line `ui action` in
 * the main process; never prompt text or labels). Sent by the renderer as `ui` next to the action fields;
 * main validates it, logs it and strips it before the engine sees the action.
 */
export type UiOrigin = 'toast' | 'panel' | 'bar' | 'settings' | 'activity' | 'add' | 'tray';
export interface UiClick { trusted: boolean; detail: number; pointer: string; x: number; y: number }
export interface UiMeta { origin: UiOrigin; click?: UiClick }

/** What an action answers (only task.copy_prompt answers today). */
export type ActionReply = { prompt: string; source: 'stored' | 'built' } | { error: string };

export interface Engine {
  start(): Promise<void>;
  stop(atOnce?: boolean): Promise<void>; // see Provider.stop
  getState(): AppState;
  subscribe(listener: (state: AppState) => void): () => void;
  /** task.copy_prompt answers; every other action resolves without a value */
  dispatch(action: UiAction): Promise<ActionReply | void>;
}

// What a provider hands to the engine.
export interface ProviderContext {
  dataDir: string;
  env: Record<string, string | undefined>;
  now(): number;
  log(level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: unknown): void;
  launcher: Launcher;
  // may this file be started as the vendor's program? (src/engine/trust.ts); missing = only the installed packages count
  trust?(file: string, vendor: ProviderId): Promise<boolean>;
  onChange(): void;              // provider tells the engine its snapshot changed
  // provider reports later progress of a hand-off it accepted (e.g. the CLI process exited)
  onHandoffUpdate?(transferId: string, state: 'running' | 'awaiting_user' | 'done' | 'failed', detail: string | null): void;
  language?(): Settings['language']; // the chosen language, for window titles and texts a person reads (missing = English)
}

export interface HandoffRequest {
  transferId: string;
  task: TaskState;
  transcriptPath: string | null;
  briefPath: string | null;      // markdown brief written by the engine for cross-tool moves
  continuePrompt: string;
  method: TransferMethod;
  permissionMode: Settings['transfer']['cliPermissionMode'];
  // the automatic continue shall start it: the provider rings for it before it opens the link, if nothing speaks against it
  wake?: boolean;
  language?: Settings['language']; // the language of the texts the provider writes around the prompt
  // asked after every wait, also by the launcher right before the start: is the move still wanted, and does no copy of
  // the conversation work? false = open nothing (what is answered then does not count, the engine decides anew)
  stillOk?(): boolean;
}
export interface HandoffResult { state: 'running' | 'awaiting_user' | 'failed'; detail: string | null; prompt?: string | null; notStarted?: ContinueRefusal; originFolder?: string | null; } // prompt: always filled for awaiting_user; notStarted: a `wake` that was refused; originFolder: see TransferInfo

export interface Provider {
  id: ProviderId;
  start(): Promise<void>;
  stop(atOnce?: boolean): Promise<void>;                   // a check that runs on a seat gets a moment to end by itself (QUIT_GRACE_MS); atOnce = none (--remove-data)
  accounts(): AccountState[];                              // tasks carry transfer: null, the engine fills it
  refresh(accountId?: string): Promise<void>;
  transcriptPath(taskId: string): string | null;
  /** Optional conversion of a provider's transcript into the brief reader's JSONL format. */
  prepareTranscript?(taskId: string): Promise<string | null>;
  receiveHandoff(toAccountId: string, req: HandoffRequest): Promise<HandoffResult>;
  connectSeat(accountId: string): Promise<void>;
  openAccount(accountId: string): Promise<void>;
  openTask(taskId: string): Promise<void>;
  addAccount(): Promise<string>;                    // creates the record and starts the official sign-in step through the Launcher; returns the new account id, which accounts() lists at once with pending: true
  removeAccount(accountId: string): Promise<void>;  // rejects for an account that is not removable
  /** Deletes the app's own sign-in of an account that stays listed; answers the folder of conversations it kept, or null. */
  disconnectAccount?(accountId: string): Promise<string | null>;
  found?(): ProgramFound;                           // what the first search on this PC found
  /** the user's answer about `AccountState.seatSettings`: the main settings count for this account again, or its own */
  chooseSettings?(accountId: string, use: 'main' | 'own'): Promise<void>;
}

// The only way anything outside AI-Shift gets started.
export interface LaunchSpec {
  kind: 'terminal' | 'detached' | 'child';   // terminal = visible Windows Terminal window
  file: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;   // when given: the child's COMPLETE environment (the launcher never merges its own)
  title?: string;
}
export interface LaunchHandle { pid: number | null; onExit(cb: (code: number | null) => void): void; kill(): void; write?(data: string): void; onStdout?(cb: (chunk: string) => void): void; }
export interface Launcher {
  /**
   * `stillOk` is asked last, after the check of the program (src/engine/trust.ts). When it says no, nothing starts,
   * and this rejects.
   */
  launch(spec: LaunchSpec, stillOk?: () => boolean): Promise<LaunchHandle>;
  openExternal(url: string): Promise<void>;
  /**
   * Is a terminal window still open that was started on this seat folder, also by an earlier run of the app?
   * `exceptPid` = a window that does not count. (src/main/terminals.ts)
   */
  terminalOpenOn?(configDir: string, exceptPid?: number | null): boolean;
}

// ---- the automatic continue (src/shared/autoContinue.ts) ------------------------------------------

/** Paused by the user, or by itself: no hook answered several times, or no turn followed several starts. */
export type ContinuePause = 'user' | 'silent' | 'no_turn';

/** Why it does not work now, or was not switched on. Texts: `continue.problem.<this>`. */
export type ContinueProblem =
  | 'not_installed'        // this is not the installed AI-Shift: a development build, or a copy somewhere else
  | 'no_folder'            // no Claude Code folder
  | 'no_version'           // the version of Claude Code in the Claude app could not be found
  | 'too_old'
  | 'policy'               // an organisation's policy keeps such hooks from running
  | 'hooks_off'            // the user switched all hooks off in the Claude settings
  | 'disabled_in_claude'   // ... or only our plugin
  | 'foreign'              // something else has the name of our folder
  | 'unreadable'           // the settings file is one that AI-Shift does not touch
  | 'repair'               // our part in the Claude Code folder was changed
  | 'taken'                // another program has the name of the pipe
  | 'write'                // the folder could not be written
  | 'self_test';           // the hooks were installed and did not do what they should, so they went again

/** Why one conversation was not started by itself. Texts: `continue.why.<this>`. */
export type ContinueRefusal =
  | 'off' | 'paused' | 'problem' | 'too_old'
  | 'mode'                 // it works without asking (or that is not known), and the user did not allow that
  | 'working'              // a copy of it works, or somebody went on with it by hand
  | 'gap' | 'conversation_ceiling' | 'total_ceiling'
  | 'silent'               // no hook asked
  | 'no_turn'              // it was started, and no turn followed
  | 'lost';                // AI-Shift was restarted in between

/** What the interface shows of it. */
export interface ContinueView {
  route: 'P' | 'S';
  on: boolean;
  paused: ContinuePause | null;
  problem: ContinueProblem | null;
  /** the last "switch on" or "repair" did not work */
  failed: ContinueProblem | null;
  /** the folder (route P) or the settings file (route S) that is changed in Claude Code */
  place: string;
  /** Claude Code in the Claude app, when it is too old */
  claudeVersion: string | null;
  /** starts in the last 24 hours */
  today: number;
  /** also conversations that work without asking */
  allowBypass: boolean;
  /** it is being switched on, off or repaired */
  busy: boolean;
  /** paths in Claude Code that could not be taken away */
  left: string[];
}

export type ContinueAction =
  | { type: 'continue.check' }                    // look again (the settings panel opens)
  | { type: 'continue.enable' }                   // the button of the consent card, and nothing else
  | { type: 'continue.disable' }
  | { type: 'continue.repair' }
  | { type: 'continue.pause'; paused: boolean }
  | { type: 'continue.bypass'; allow: boolean };
