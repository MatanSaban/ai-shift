// What Claude's own files say about one conversation, read at the moment it is asked: does a copy of it work, how does
// it ask for permission in this account, did a turn follow? A conversation that was moved exists in several accounts:
// each has a record of its own, and all of them write to one transcript.
import { asksBeforeActing } from '../../../shared/autoContinue.ts';
import { workOf } from '../../work.ts';
import { detectStatus, type SessionInfo } from '../sessions.ts';
import { newestMessageAt } from '../transcript.ts';

/** One account's record of the conversation; `account` is the full id. */
export interface Copy {
  account: string;
  info: SessionInfo;
}

export interface ConversationFiles {
  /** the records of all accounts, read from the disk again */
  copies(session: string): Copy[];
  transcript(session: string): string | null;
  /** turns by the stamps in the records; a copy that a limit stopped does not count for `lastTurnAt` */
  turnActivity(session: string): { open: boolean; lastTurnAt: number | null };
  /** the same as the provider's (../transcript.ts), for this transcript */
  stillWriting(session: string, since: number | null): boolean;
}

/**
 * Does a copy work now, in any account (../../work.ts)? `rangAt` = when AI-Shift rang for it. What the list of tasks
 * says is not asked here: it shows a conversation as running for 90 seconds after any write, and the Claude app
 * writes into one when it opens it. So right after a move, when the hook asks or the user presses the button, that
 * would always be a yes. The signs behind it are asked: an open turn, a message, an agent.
 */
export function works(f: ConversationFiles, session: string, rangAt?: number): boolean {
  const stops = f.copies(session).flatMap((c) => detectStatus(c.info).limit?.at ?? []);
  return workOf(session, { stoppedAt: stops.length ? Math.max(...stops) : null, readers: [f], rangAt }) !== null;
}

/** Does it ask before it acts, in this account? null = the record does not say so (yet). */
export function asks(f: ConversationFiles, session: string, account: string): boolean | null {
  const modes = f.copies(session).filter((c) => c.account === account).map((c) => c.info.permissionMode);
  if (!modes.length || modes.includes(null)) return null;
  return modes.every(asksBeforeActing);
}

export function turnAfter(f: ConversationFiles, session: string, since: number): boolean {
  const file = f.transcript(session);
  if (file && (newestMessageAt(file) ?? 0) > since) return true;
  f.copies(session);
  const { open, lastTurnAt } = f.turnActivity(session);
  return open || (lastTurnAt !== null && lastTurnAt > since);
}
