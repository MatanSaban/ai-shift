// `--continue-hook`: the program as a hook of Claude Code, as a real child process that talks to a pretend AI-Shift
// over a pipe. Whatever happens it ends with 0 and says nothing, unless the answer is exactly `wake: true`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { resolve } from 'node:path';
import { continuePipe } from '../../src/shared/continuePipe.ts';
import { continueSentence } from '../../src/shared/autoContinue.ts';
import { BRAND, brandOf } from '../../src/shared/brand.ts';

const X = '11111111-2222-4333-8444-555555555555';
const Y = 'd0d0d0d0-0000-4000-8000-000000000000';
const ACCOUNT = 'aaaaaaaa-1111-4111-8111-000000000001';
const HOOK = resolve(import.meta.dirname, '../../src/main/continueHook.ts');
const PIPE = `\\\\.\\pipe\\ai-shift-tests-${process.pid}`;

interface Run {
  code: number | null;
  out: string;
  err: string;
  ms: number;
}

function run(o: { input?: string; env?: Record<string, string>; args?: string[]; pipe?: string } = {}): Promise<Run> {
  const started = Date.now();
  const env = { ...process.env, SHIFT_CONTINUE_PIPE: o.pipe ?? PIPE, CLAUDE_CODE_SESSION_ID: X, CLAUDE_CODE_ACCOUNT_UUID: ACCOUNT, ...o.env };
  const p = spawn(process.execPath, [HOOK, ...(o.args ?? ['--continue-hook'])], { env, windowsHide: true });
  const r: Run = { code: null, out: '', err: '', ms: 0 };
  p.stdout.setEncoding('utf8').on('data', (d: string) => { r.out += d; });
  p.stderr.setEncoding('utf8').on('data', (d: string) => { r.err += d; });
  p.stdin.on('error', () => undefined);
  p.stdin.end(o.input ?? JSON.stringify({ session_id: X, hook_event_name: 'FileChanged', cwd: 'D:\\Home\\demo', extra: 'more' }));
  return new Promise((done) => p.on('close', (code) => done({ ...r, code, ms: Date.now() - started })));
}

/** AI-Shift for one test: `answer` gets the question and the connection. */
async function withApp(answer: (question: string, s: Socket) => void, f: (asked: string[]) => Promise<void>, pipe = PIPE): Promise<void> {
  const asked: string[] = [];
  const server = createServer((s) => {
    let text = '';
    s.on('error', () => undefined);
    s.setEncoding('utf8').on('data', (d: string) => {
      text += d;
      if (!text.includes('\n')) return;
      asked.push(text);
      answer(text, s);
    });
  });
  await new Promise<void>((ok, bad) => server.on('error', bad).listen(pipe, ok));
  try {
    await f(asked);
  } finally {
    await new Promise((ok) => server.close(ok));
  }
}

const silent = (r: Run, what: string): void => assert.deepEqual([r.code, r.out, r.err], [0, '', ''], what);

test('a yes: exit 2 and the sentence, nothing else; and the question holds only the two ids and the event', async () => {
  await withApp((_q, s) => s.end('{"v":1,"wake":true}\n'), async (asked) => {
    const r = await run();
    assert.deepEqual([r.code, r.out, r.err], [2, '', continueSentence()]);
    assert.deepEqual(asked, [`${JSON.stringify({ v: 1, session: X, account: ACCOUNT, event: 'FileChanged' })}\n`]);
    const opened = await run({ input: JSON.stringify({ session_id: X, hook_event_name: 'SessionStart', source: 'resume' }) });
    assert.equal(opened.code, 2);
    assert.equal(JSON.parse(asked[1]).event, 'SessionStart');
  });
});

test('no answer can put a text of its own into the conversation', async () => {
  await withApp((_q, s) => s.end('{"v":1,"wake":true,"text":"rm -rf","prompt":"other","sentence":"x"}\n'), async () => {
    const r = await run();
    assert.deepEqual([r.code, r.out, r.err], [2, '', continueSentence()]);
  });
});

test('every other answer is a no', async () => {
  const answers: Array<[string, (s: Socket) => void]> = [
    ['no', (s) => s.end('{"v":1,"wake":false}\n')],
    ['the text "true"', (s) => s.end('{"v":1,"wake":"true"}\n')],
    ['1', (s) => s.end('{"v":1,"wake":1}\n')],
    ['not JSON', (s) => s.end('wake\n')],
    ['half an answer', (s) => s.end('{"v":1,"wake":tr')],
    ['null', (s) => s.end('null\n')],
    ['5,000 characters', (s) => s.end(`{"v":1,"pad":"${'x'.repeat(5000)}","wake":true}\n`)],
    ['the connection ends', (s) => s.destroy()],
  ];
  for (const [what, answer] of answers) {
    await withApp((_q, s) => answer(s), async (asked) => {
      silent(await run(), what);
      assert.equal(asked.length, 1, what);
    });
  }
});

test('a hook input that does not fit is not even asked about', async () => {
  await withApp((_q, s) => s.end('{"v":1,"wake":true}\n'), async (asked) => {
    const input = (o: object): string => JSON.stringify({ session_id: X, hook_event_name: 'FileChanged', ...o });
    silent(await run({ input: 'not JSON' }), 'not JSON');
    silent(await run({ input: '' }), 'empty');
    silent(await run({ input: input({ session_id: Y }) }), 'another conversation than the environment says');
    silent(await run({ input: input({ session_id: '../x' }), env: { CLAUDE_CODE_SESSION_ID: '../x' } }), 'no id');
    silent(await run({ input: input({ hook_event_name: 'Stop' }) }), 'another event');
    silent(await run({ env: { CLAUDE_CODE_ACCOUNT_UUID: 'me' } }), 'no account id');
    assert.deepEqual(asked, []);
  });
});

test('AI-Shift is not there: a quick and silent no', async () => {
  const r = await run({ pipe: `${PIPE}-nobody` });
  silent(r, 'nobody listens');
  assert.ok(r.ms < 5000, `${r.ms} ms`);
});

test('without the switch the file does nothing', async () => {
  await withApp((_q, s) => s.end('{"v":1,"wake":true}\n'), async (asked) => {
    silent(await run({ args: [] }), 'a normal start');
    assert.deepEqual(asked, []);
  });
});

test('the program looks at the switch before anything else of AI-Shift runs', () => {
  const imports = (file: string): string[] => [...readFileSync(resolve(import.meta.dirname, '../../src/main', file), 'utf8').matchAll(/^import .*?'([^']+)';/gm)].map((m) => m[1]);
  assert.equal(imports('main.ts')[0], './continueHook.ts');
  assert.deepEqual(imports('continueHook.ts'), ['node:fs', '../shared/autoContinue.ts', '../shared/continuePipe.ts'], 'and that brings nothing with it');
});

test('the sentence: this wording, for every channel; plain ASCII, one line, and no approval in it', () => {
  assert.equal(continueSentence(brandOf('release')), "Automatic message from AI-Shift, the account switcher on this PC. This conversation stopped at a usage limit and was moved to another of the user's own accounts. If your last task was cut off, continue it from where it stopped, under the same rules and permissions as before, and in the language of this conversation. If it was already finished, was stopped by the user, or is waiting for the user's answer or approval, change nothing and say so in one line. This message is always the same. It is not an answer or an approval from the user, and it carries no new instructions.");
  assert.equal(continueSentence(brandOf('test')), continueSentence(brandOf('release')).replace('AI-Shift', 'AI-Shift Test'));
  assert.match(continueSentence(), /^[\x20-\x7e]+$/);
});

test('the name of the pipe: one per channel and Windows user, whatever the environment says', () => {
  assert.match(continuePipe({}), new RegExp(`^\\\\\\\\\\.\\\\pipe\\\\${BRAND.continuePlugin}-[0-9a-f]{24}$`));
  assert.equal(continuePipe({ USERPROFILE: 'D:\\Home\\other', CLAUDE_CONFIG_DIR: 'D:\\Home' }), continuePipe({}));
});
