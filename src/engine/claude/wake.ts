// Starting a conversation that waits in the Claude app: AI-Shift rings for it (autoContinue/). One that is open and
// idle answers by itself. Any other one looks for its bell when the app opens it, so then the app is made to open it.
import type { ContinueRefusal } from '../../shared/contract.ts';

/** An open conversation has asked within about two seconds. */
export const LIVE_WAIT_MS = 5000;
/** Between the two links. */
export const AWAY_MS = 3000;

/**
 * Shows the page for a new conversation; it makes none and sends nothing. The app does nothing with the link to a
 * conversation it already shows, so it has to show something else first. That is how the installed app behaves, and
 * it can change with any version.
 */
export const AWAY_URL = 'claude://code/new';

export interface WakeSteps {
  /** Says why not, when it is not possible. */
  ring(): ContinueRefusal | null;
  /** The request is out, and no hook has its answer yet. */
  ringing(): boolean;
  /** Takes the request back. */
  drop(): void;
  /** false = there is no app that could open it. */
  openLink(url: string): Promise<boolean>;
  resumeUrl: string;
  /** Asked before each step: is it still wanted? */
  stillOk(): boolean;
  sleep(ms: number): Promise<void>;
}

/** rang = the request is out, and autoContinue/ says how it ends; aborted = `stillOk` said no; no_app = a link could not be opened. */
export type WakeResult = { result: 'rang' | 'aborted' | 'no_app' } | { result: 'refused'; why: ContinueRefusal };

export async function ringAndOpen(s: WakeSteps): Promise<WakeResult> {
  if (!s.stillOk()) return { result: 'aborted' };
  const why = s.ring();
  if (why) return { result: 'refused', why };
  for (let ms = 0; ms < LIVE_WAIT_MS && s.ringing(); ms += 250) await s.sleep(250);
  for (const [url, wait] of [[AWAY_URL, AWAY_MS], [s.resumeUrl, 0]] as const) {
    if (!s.ringing()) return { result: 'rang' };
    if (!s.stillOk()) {
      s.drop();
      return { result: 'aborted' };
    }
    if (!await s.openLink(url).catch(() => false)) {
      s.drop();
      return { result: 'no_app' };
    }
    if (wait) await s.sleep(wait);
  }
  return { result: 'rang' };
}
