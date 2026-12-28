// The one question the hook asks the running AI-Shift, and the pipe it goes over (see autoContinue.ts). Both ends
// work the name out by themselves: src/main/continueHook.ts and src/engine/claude/autoContinue/pipe.ts.
import { createHash } from 'node:crypto';
import { userInfo } from 'node:os';
import { BRAND } from './brand.ts';
import { DEV } from './build.ts';

/**
 * Every channel and every Windows user has a pipe of its own. The profile folder comes from Windows itself, so no
 * variable of the environment can lead the hook to another pipe (a test may: SHIFT_CONTINUE_PIPE in a dev build).
 */
export function continuePipe(env: Record<string, string | undefined> = process.env): string {
  const other = DEV ? env.SHIFT_CONTINUE_PIPE : undefined;
  if (other) return other;
  const whose = createHash('sha256').update(`${BRAND.appId}\n${userInfo().homedir.toLowerCase()}`).digest('hex').slice(0, 24);
  return `\\\\.\\pipe\\${BRAND.continuePlugin}-${whose}`;
}

export type ContinueEvent = 'SessionStart' | 'FileChanged';

/** May this conversation, open in this account, go on now? One line of JSON. */
export interface ContinueQuestion {
  v: 1;
  session: string;
  account: string;
  event: ContinueEvent;
}

/** One line of JSON. The hook looks at `wake` alone, and only an exact `true` counts. */
export interface ContinueAnswer {
  v: 1;
  wake: boolean;
}

export const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v);
