// The running AI-Shift's end of the pipe: takes one question of the hook, hands it to `answer`, sends back yes or no
// (src/shared/continuePipe.ts). Only programs of the same Windows user can ask. It listens only while the automatic
// continue is on.
import net from 'node:net';
import { isUuid, type ContinueAnswer, type ContinueQuestion } from '../../../shared/continuePipe.ts';

const QUESTION_CHARS = 1024;
const QUESTION_MS = 2000;
const PER_MINUTE = 20;
/** the name can be taken for a moment, by an AI-Shift that is just quitting */
const TRY_AGAIN_MS = [2000, 10_000];

export interface ContinuePipe {
  /** taken = another program has the name; then no hook gets an answer from here */
  state(): 'off' | 'listening' | 'taken';
  /** Does nothing while it listens already. true = it listens. */
  start(): Promise<boolean>;
  stop(): void;
}

function parse(line: string): ContinueQuestion | null {
  try {
    const q = JSON.parse(line) as Partial<ContinueQuestion> | null;
    if (q?.v !== 1 || !isUuid(q.session) || !isUuid(q.account) || (q.event !== 'SessionStart' && q.event !== 'FileChanged')) return null;
    return { v: 1, session: q.session.toLowerCase(), account: q.account.toLowerCase(), event: q.event };
  } catch {
    return null;
  }
}

export function createPipe(o: { name: string; answer: (q: ContinueQuestion) => Promise<boolean>; onChange: () => void; log: (level: 'info' | 'warn', msg: string, data?: unknown) => void }): ContinuePipe {
  let server: net.Server | null = null;
  let state: 'off' | 'listening' | 'taken' = 'off';
  let again: NodeJS.Timeout | null = null;
  let asked: number[] = [];

  const set = (s: typeof state): void => {
    if (s === state) return;
    state = s;
    o.onChange();
  };

  const tooMany = (): boolean => {
    const now = performance.now();
    asked = asked.filter((t) => now - t < 60_000);
    if (asked.length >= PER_MINUTE) return true;
    asked.push(now);
    return false;
  };

  function serve(s: net.Socket): void {
    let text = '';
    let done = false;
    const say = (wake: boolean): void => {
      if (!s.destroyed) s.end(`${JSON.stringify({ v: 1, wake } satisfies ContinueAnswer)}\n`);
    };
    const late = setTimeout(() => s.destroy(), QUESTION_MS);
    s.on('error', () => undefined);
    s.on('close', () => clearTimeout(late));
    s.setEncoding('utf8').on('data', (d: string) => {
      if (done) return;
      text += d;
      const end = text.indexOf('\n');
      if (end < 0 && text.length <= QUESTION_CHARS) return;
      done = true;
      clearTimeout(late);
      const q = end >= 0 && end <= QUESTION_CHARS ? parse(text.slice(0, end)) : null;
      if (!q || tooMany()) say(false);
      else void o.answer(q).then(say, () => say(false));
    });
  }

  function start(tries = TRY_AGAIN_MS): Promise<boolean> {
    if (again) clearTimeout(again);
    again = null;
    if (server) return Promise.resolve(state === 'listening');
    return new Promise((resolve) => {
      const s = net.createServer(serve);
      server = s;
      s.on('error', (e: NodeJS.ErrnoException) => {
        if (server !== s) return resolve(false);
        server = null;
        o.log('warn', 'automatic continue: the pipe could not be opened', { code: e.code });
        set('taken');
        if (tries.length) again = setTimeout(() => void start(tries.slice(1)), tries[0]).unref();
        resolve(false);
      });
      s.listen(o.name, () => {
        if (server !== s) return resolve(false);
        set('listening');
        resolve(true);
      });
      s.unref();
    });
  }

  return {
    state: () => state,
    start: () => start(),
    stop() {
      if (again) clearTimeout(again);
      again = null;
      server?.close();
      server = null;
      set('off');
    },
  };
}
