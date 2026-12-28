// Does a copy of a conversation work, in whatever account? One answer for everything that moves a conversation or
// starts one, because two copies at work would write into the same files. The moves ask with what the lists and the
// providers say (index.ts), the automatic continue with Claude's own files, read at that moment
// (claude/autoContinue/conversation.ts).

/** The limit message is written with the stop itself, and the stamps of one event in different files lie this close together. */
const SLACK_MS = 5000;

/** What a provider can tell about a conversation, over all its copies. */
export interface WorkReader {
  /** open = a copy has an open turn; lastTurnAt = the newest turn of a copy that no limit stopped */
  turnActivity?(taskId: string): { open: boolean; lastTurnAt: number | null };
  /** Was something written into it a moment ago, later than `since`? null = no limit stopped it. */
  stillWriting?(taskId: string, since: number | null): boolean;
}

export interface WorkQuestion {
  /** a list shows a copy as running */
  running?: boolean;
  /** when a limit stopped it, the newest of all copies; null = none did */
  stoppedAt: number | null;
  readers: Iterable<WorkReader>;
  /** when AI-Shift rang for it (the automatic continue): a turn after that was somebody else's */
  rangAt?: number;
  /** A reader that cannot tell does not keep the others from telling. Without this it throws. */
  failed?(e: unknown): void;
}

/** 'finishing' = a limit stopped it and it still writes: Claude may go on for a moment to reach a stopping point. */
export function workOf(taskId: string, q: WorkQuestion): 'running' | 'finishing' | null {
  if (q.running) return 'running';
  let writes = false;
  for (const r of q.readers) {
    try {
      const turns = r.turnActivity?.(taskId);
      if (turns?.open || (q.rangAt !== undefined && (turns?.lastTurnAt ?? 0) > q.rangAt + SLACK_MS)) return 'running';
      if (r.stillWriting?.(taskId, q.stoppedAt === null ? null : q.stoppedAt + SLACK_MS)) writes = true;
    } catch (e) {
      if (!q.failed) throw e;
      q.failed(e);
    }
  }
  if (!writes) return null;
  return q.stoppedAt === null ? 'running' : 'finishing';
}
