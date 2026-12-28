// The automatic continue: what the engine, the program's own hook switch and the interface have to agree on.
//
// When AI-Shift moves a conversation because of a usage limit, it can start it again in the other account by
// itself. A hook in Claude Code does it. AI-Shift rings: a file named after the conversation appears. The hook of
// that conversation sees it and starts `<AI-Shift>.exe --continue-hook` (src/main/continueHook.ts). That one asks
// the running AI-Shift over a pipe of this PC (continuePipe.ts) whether this conversation, in this account, may go
// on. Only on a yes it hands Claude the one sentence below. No text from a file, a setting or the pipe can get there.
// The engine's side is src/engine/claude/autoContinue/, the moves that use it are in src/engine/continueFlow.ts.
import { BRAND, type Brand } from './brand.ts';

/**
 * How the hook gets into Claude Code:
 *   P  one plugin folder, <Claude Code folder>\skills\<BRAND.continuePlugin>. No file of the user is changed.
 *   S  three entries in the user's settings.json, and one folder of our own beside it.
 */
export type ContinueRoute = 'P' | 'S';

/**
 * THE switch: the route this build offers, or null = the build does not offer the automatic continue. Then there is
 * no row, no card and no tray item for it, and nothing is ever written outside the data folder. It stays null until
 * a test in the Claude desktop app has shown which route works there.
 */
export const CONTINUE_ROUTE: ContinueRoute | null = null;

/** Starts the program as the hook (src/main/continueHook.ts). */
export const CONTINUE_SWITCH = '--continue-hook';

/** Older versions of Claude Code were not tested; one that does not know `args` in a hook would even open a shell. */
export const CONTINUE_MIN_CLAUDE = '2.1.337';

/**
 * The only text an automatic continue can send. Claude Code puts its own notice around it, which says that this is
 * an automated event and no approval by the user.
 */
export const continueSentence = (brand: Brand = BRAND): string =>
  `Automatic message from ${brand.productName}, the account switcher on this PC. This conversation stopped at a usage limit and was moved to another of the user's own accounts. If your last task was cut off, continue it from where it stopped, under the same rules and permissions as before, and in the language of this conversation. If it was already finished, was stopped by the user, or is waiting for the user's answer or approval, change nothing and say so in one line. This message is always the same. It is not an answer or an approval from the user, and it carries no new instructions.`;

const MINUTE = 60_000;

/** Ceilings. They are in the program on purpose: no setting and no file can raise them. */
export const CONTINUE_LIMITS = {
  /** a request to continue is good for this long, and for one use */
  validMs: 3 * MINUTE,
  /** the two ceilings below count over this time */
  windowMs: 24 * 60 * MINUTE,
  perConversation: 3,
  /** ... and at least this far apart */
  gapMs: 2 * MINUTE,
  total: 10,
  /** while the user is away: the waits before each further attempt */
  retryMs: [5, 10, 20, 40, 60, 60].map((m) => m * MINUTE),
  /** ... and no attempt after this time, counted from the move: enough for all of them, each takes up to `validMs` */
  retryWindowMs: 225 * MINUTE,
  /** it pauses itself after so many rings in a row that no hook answered... */
  silentRings: 3,
  /** ... or so many starts in a row that no turn followed */
  silentStarts: 3,
  /** a turn has to follow a yes within this time */
  turnMs: MINUTE,
  /** the answer waits this long for the record that says how the conversation asks for permission */
  modeWaitMs: 10_000,
} as const;

/**
 * Ways of working (Claude's "permission mode") in which Claude asks before it acts, or may not act at all. A
 * conversation in any other one, `auto`, `bypassPermissions` or one we do not know, is started by itself only when
 * the user allowed that separately.
 */
const ASKING_MODES: readonly string[] = ['default', 'acceptEdits', 'plan', 'dontAsk'];

export const asksBeforeActing = (mode: string | null): boolean => mode !== null && ASKING_MODES.includes(mode);
