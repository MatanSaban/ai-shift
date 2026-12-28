// The hooks of the automatic continue for the tests, run the way Claude Code runs them. Their lines for cmd.exe are the
// real ones, and so is what they start in the end (src/main/continueHook.ts). Only the installed program between the two
// is missing here: its place takes a small script that starts the same code under node.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { cleanChildEnv } from '../../../src/engine/childEnv.ts';
import { programPath } from '../../../src/engine/claude/autoContinue/entries.ts';
import type { ContinuePlace } from '../../../src/engine/claude/autoContinue/places.ts';
import { tempDir } from '../core/tmp.ts';

const PROGRAM = `!LOCALAPPDATA!${programPath()}`;

const script = path.join(tempDir('shift-hook-'), 'the program.cmd');
fs.writeFileSync(script, `@"${process.execPath}" "%~dp0run.mjs" %*\r\n@exit /b %errorlevel%\r\n`);
// the empty line: Electron writes it at every start, before anything of a program runs
fs.writeFileSync(path.join(path.dirname(script), 'run.mjs'), `import fs from 'node:fs';\nfs.writeSync(1, '\\r\\n');\nawait import('${new URL('../../../src/main/continueHook.ts', import.meta.url).href}');\n`);

const spawn = childProcess.spawn;
let program: string | null = script;
/** For the whole test file: whoever starts a hook gets the script in place of the installed program. */
childProcess.spawn = ((file: string, args: string[], options: object) => spawn(file, args.map((a) => (a === PROGRAM ? program ?? a : a)), options)) as typeof spawn;
syncBuiltinESMExports();

/** false = as on a PC where the installed program was deleted, or may not run. */
export function programThere(there: boolean): void {
  program = there ? script : null;
}

export interface HookRun {
  code: number | null;
  out: string;
  err: string;
}

/** Runs one hook for a conversation that is open in this account. `out` comes without the empty line of Electron. */
export function runHook(place: ContinuePlace, event: 'start' | 'opened' | 'changed', session: string, account: string, env: Record<string, string>): Promise<HookRun> {
  const hook = event === 'changed' ? place.hooks.FileChanged[0].hooks[0] : place.hooks.SessionStart[event === 'start' ? 0 : 1].hooks[0];
  const vars = { ...place.vars, CLAUDE_CODE_SESSION_ID: session, CLAUDE_CODE_ACCOUNT_UUID: account };
  return new Promise((resolve) => {
    const r: HookRun = { code: null, out: '', err: '' };
    const p = childProcess.spawn(hook.command, hook.args, { env: cleanChildEnv(env, vars), windowsHide: true });
    p.stdout.setEncoding('utf8').on('data', (d: string) => { r.out += d; });
    p.stderr.setEncoding('utf8').on('data', (d: string) => { r.err += d; });
    p.stdin.on('error', () => undefined);
    p.on('close', (code) => resolve({ ...r, out: r.out.trim(), code }));
    p.stdin.end(JSON.stringify({ session_id: session, hook_event_name: event === 'changed' ? 'FileChanged' : 'SessionStart' }));
  });
}
