// Right after the hooks were installed: do they work on this PC? They are run the way Claude Code runs them, with the
// exact commands that were just written, for a conversation that does not exist. Without a bell nothing may happen,
// with one the sentence has to come. That also finds a PC on which cmd.exe or AI-Shift itself may not be started.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { continueSentence } from '../../../shared/autoContinue.ts';
import type { ContinueEvent } from '../../../shared/continuePipe.ts';
import { cleanChildEnv } from '../../childEnv.ts';
import type { HookCommand } from './entries.ts';
import type { ContinuePlace } from './places.ts';

const TIMEOUT_MS = 20_000;

interface Ended {
  code: number | null;
  out: string;
  err: string;
}

/** As Claude Code does it: the program and its words without a shell, the input as one line of JSON. */
function runHook(hook: HookCommand, input: string, env: Record<string, string>): Promise<Ended> {
  return new Promise((resolve) => {
    const r: Ended = { code: null, out: '', err: '' };
    const p = spawn(hook.command, hook.args, { env, windowsHide: true, timeout: TIMEOUT_MS });
    p.stdout.setEncoding('utf8').on('data', (d: string) => { r.out += d; });
    p.stderr.setEncoding('utf8').on('data', (d: string) => { r.err += d; });
    p.stdin.on('error', () => undefined);
    p.on('error', (e) => resolve({ ...r, err: e.message }));
    p.on('close', (code) => resolve({ ...r, code }));
    p.stdin.end(input);
  });
}

/** null = they work, else what went wrong (for the log). `expect` = AI-Shift says yes to this conversation, once. */
export async function selfTest(place: ContinuePlace, env: Record<string, string | undefined>, expect: (session: string, account: string) => void): Promise<string | null> {
  const [session, account] = [randomUUID(), randomUUID()];
  const run = (hook: HookCommand, event: ContinueEvent): Promise<Ended> =>
    runHook(hook, JSON.stringify({ session_id: session, hook_event_name: event }), cleanChildEnv(env, { ...place.vars, CLAUDE_CODE_SESSION_ID: session, CLAUDE_CODE_ACCOUNT_UUID: account }));
  // an empty line is no difference: Electron writes one at every start, before anything of a program runs
  const fits = (what: string, r: Ended, want: Ended): string | null =>
    r.code === want.code && r.out.trim() === want.out && r.err === want.err ? null : `${what}: exit ${r.code}, ${r.out.length} characters out, error output: ${r.err.slice(0, 200)}`;

  const [start, opened] = place.hooks.SessionStart.map((g) => g.hooks[0]);
  const changed = place.hooks.FileChanged[0].hooks[0];
  const seed = fs.readFileSync(path.join(path.dirname(place.bells), 'seed.json'), 'utf8');
  const quiet: Ended = { code: 0, out: '', err: '' };
  let wrong = fits('start', await run(start, 'SessionStart'), { ...quiet, out: seed }) ?? fits('no bell, opened', await run(opened, 'SessionStart'), quiet) ?? fits('no bell', await run(changed, 'FileChanged'), quiet);
  if (wrong) return wrong;
  try {
    expect(session, account);
    place.ring(session);
    wrong = fits('bell', await run(changed, 'FileChanged'), { code: 2, out: '', err: continueSentence() });
  } finally {
    place.quiet(session);
  }
  return wrong;
}
