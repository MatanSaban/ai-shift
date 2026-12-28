// `<AI-Shift>.exe --continue-hook`: the program as a hook of Claude Code (src/shared/autoContinue.ts). It asks the
// running AI-Shift whether this conversation may go on, prints the one fixed sentence on a yes, and ends: exit 2 wakes
// the conversation, exit 0 does nothing. There is no third way out, because Claude Code would show an error.
//
// main.ts imports this file first, so that all of it happens before anything else of AI-Shift runs: no window, no
// tray, no data folder, no single-instance lock. Two rules, both learned from a version that broke them:
//   - Everything here is synchronous. Whatever waits lets Electron start up behind it.
//   - One decision, one exit. Once Electron is up, `process.exit()` no longer stops the code after it.
import { openSync, readFileSync, readSync, writeSync } from 'node:fs';
import { continueSentence, CONTINUE_SWITCH } from '../shared/autoContinue.ts';
import { continuePipe, isUuid, type ContinueQuestion } from '../shared/continuePipe.ts';

const pause = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** null = nobody there: AI-Shift does not run, or the automatic continue is off. */
function openPipe(name: string): number | null {
  for (let i = 0; i < 10; i++) {
    try {
      return openSync(name, 'r+');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EBUSY') return null;
      pause(100); // it is just talking to the hook of another conversation
    }
  }
  return null;
}

function mayGoOn(): boolean {
  const input = JSON.parse(readFileSync(0, 'utf8')) as { session_id?: unknown; hook_event_name?: unknown };
  const session = input.session_id;
  const account = process.env.CLAUDE_CODE_ACCOUNT_UUID;
  const event = input.hook_event_name;
  if (!isUuid(session) || session !== process.env.CLAUDE_CODE_SESSION_ID || !isUuid(account)) return false;
  if (event !== 'SessionStart' && event !== 'FileChanged') return false;
  const pipe = openPipe(continuePipe()); // not closed: the program ends in a moment, and an error there must not turn a yes into a no
  if (pipe === null) return false;
  writeSync(pipe, `${JSON.stringify({ v: 1, session, account, event } satisfies ContinueQuestion)}\n`);
  const answer = Buffer.alloc(256);
  const n = readSync(pipe, answer, 0, answer.length, null);
  return (JSON.parse(answer.toString('utf8', 0, n)) as { wake?: unknown }).wake === true;
}

if (process.argv.includes(CONTINUE_SWITCH)) {
  let code = 0;
  try {
    if (mayGoOn()) {
      writeSync(2, continueSentence());
      code = 2;
    }
  } catch {
    code = 0; // an error nobody caught would open a message box of Electron
  }
  process.exit(code);
}
