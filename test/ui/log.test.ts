// The log file: nothing of the user gets in (scrub.ts), it does not grow without end, and it does not stay for ever
// (log.ts). What must not appear is planted: a prompt, a title, a folder and a nickname, all made up.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanText, scrub } from '../../src/main/scrub.ts';
import { createLog, KEEP_LOGS_MS, LOG_FOLDER, logFileName, MAX_LOG_BYTES, sweepLogs, type Level } from '../../src/main/log.ts';
import { createLauncher } from '../../src/main/launcher.ts';
import { RpcSession } from '../../src/engine/codex/rpc.ts';
import { familyOf } from '../../src/engine/trust.ts';
import type { LaunchHandle } from '../../src/shared/contract.ts';
import { tempDir } from '../engine/core/tmp.ts';

const PROMPT = 'please finish the Quartzbridge offer';
const TITLE = 'Quartzbridge offer for spring';
const FOLDER = 'Quartzbridge drafts';
const NICKNAME = 'Work Quartzbridge';
const PLANTED = /quartzbridge/i;
const DAY = 24 * 3600_000;
/** a made-up user folder (in pieces: the tree holds no path of a real one) */
const home = (...names: string[]) => ['C:', 'Users', 'dana cohen', ...names].join('\\');
const quiet = (t: TestContext) => t.mock.method(console, 'log', () => {});

test('an error text keeps its words, not what it names', () => {
  const said: Array<[string, string]> = [
    [`ENOENT: no such file or directory, open '${home(FOLDER, "it's x.json")}'`, 'ENOENT: no such file or directory, open [...]'],
    [`EPERM: operation not permitted, rename '${home(FOLDER)}' -> '${home('b')}'`, 'EPERM: operation not permitted, rename [...]'],
    [`spawn ${home(FOLDER, 'claude.exe')} ENOENT`, 'spawn [path] ENOENT'],
    [`spawn ${home('EVIL QUARTZBRIDGE')}`, 'spawn [path]'],
    [`CreateProcessW failed for \\\\server\\${FOLDER}\\codex.exe`, 'CreateProcessW failed for [path]'],
    [`cannot read ../${FOLDER}\\notes.txt`, 'cannot read [path]'],
    [`cat: /home/dana/${FOLDER}/file: missing`, 'cat: [path]'],
    [`file:///C:/work/${FOLDER}/x.mjs broke`, '[path]'],
    [`Unexpected token 'q', "${TITLE.replace('for', "isn't 'for")}"... is not valid JSON`, 'Unexpected token [...], [...]... is not valid JSON'],
    [`Expected ',' or '}' after property value in JSON at position 52`, 'Expected [...] after property value in JSON at position 52'],
    [`thread "${TITLE}`, 'thread [...]'],
    [`thread \u201c${TITLE}\u201d not found`, 'thread [...] not found'],
    [`failed: claude://code/new?q=${encodeURIComponent(PROMPT)}&folder=x`, 'failed: claude:[link]'],
    [`failed: codex:threads/new?prompt=${encodeURIComponent(PROMPT)}`, 'failed: codex:[link]'],
    ['GET https://quartzbridge.example/offer?id=1 answered 500', 'GET https:[link] answered 500'],
    ['nobody at dana@quartzbridge.example', 'nobody at [address]'],
    [`key ${'sk-ant-' + 'api03-' + 'a1B2'.repeat(8)} refused`, 'key [masked] refused'],
    // and these stay as they are
    ["can't read it, it isn't there", "can't read it, it isn't there"],
    ['connect ECONNREFUSED 127.0.0.1:443', 'connect ECONNREFUSED 127.0.0.1:443'],
    ['cli_usage switched off: /usage was not handled locally', 'cli_usage switched off: /usage was not handled locally'],
    ['account codex:s2 and claude:aaaaaaaa, and/or 1/2', 'account codex:s2 and claude:aaaaaaaa, and/or 1/2'],
    ['two\r\nlines\u2028and \u202emore', 'two lines and more'],
  ];
  for (const [text, clean] of said) assert.equal(cleanText(text), clean);
  assert.equal(cleanText('long '.repeat(400)).length, 303);
});

test('the words of a line are cleaned too, not only its data', (t) => {
  quiet(t);
  const dir = tempDir('shift-log-');
  const at = new Date('2030-01-07T10:00:00Z');
  createLog(dir, 'main', () => at)('warn', `could not read '${home(FOLDER)}'\nand "${TITLE}"`);
  assert.equal(fs.readFileSync(path.join(dir, LOG_FOLDER, logFileName(at)), 'utf8'), '2030-01-07T10:00:00.000Z WARN  [main] could not read [...] and [...]\n');
});

test('fields: private and secret ones go by their name, other texts stay only when they are codes', () => {
  assert.equal(scrub({
    title: TITLE, label: NICKNAME, cwd: home(FOLDER), prompt: PROMPT, args: ['--x', PROMPT], url: 'claude://x', folder: null, apiKey: 'x', refreshToken: 'x', n: 5, args2: 3,
  }), '{"title":"[removed]","label":"[removed]","cwd":"[removed]","prompt":"[removed]","args":"[removed]","url":"[removed]","folder":null,"apiKey":"[removed]","refreshToken":"[removed]","n":5,"args2":3}');
  assert.equal(scrub({ account: 'claude:aaaaaaaa', version: '2.1.400', window: 'Chrome_WidgetWin_1', key: 'transfer.task_running', at: '2030-01-07T10:00:00Z', ok: true, big: 7n }),
    '{"account":"claude:aaaaaaaa","version":"2.1.400","window":"Chrome_WidgetWin_1","key":"transfer.task_running","at":"2030-01-07T10:00:00Z","ok":true,"big":"7"}');
  assert.equal(scrub({ note: TITLE, dataDir: home('x'), file: home(FOLDER, 'claude.exe'), other: home(FOLDER, 'x.exe'), env: { B: PROMPT, A: '1' }, list: ['rules', TITLE] }),
    `{"note":"[text, ${TITLE.length} chars]","dataDir":"[path]","file":"claude.exe","other":"[path]","env":{"keys":["A","B"]},"list":["rules","[text, ${TITLE.length} chars]"]}`);
  assert.doesNotMatch(scrub({ [TITLE]: 1, a: { b: { c: { d: { e: { f: { g: TITLE } } } } } }, map: Array.from({ length: 60 }, () => TITLE) }), PLANTED);
  const round: Record<string, unknown> = {};
  round.self = round;
  assert.match(scrub(round), /\[more\]/);
  assert.equal(scrub(`it says "${PROMPT}"`), '"it says [...]"');
});

test('an error with its stack: the message is cleaned, the places in the code keep only file and line', () => {
  const e = Object.assign(new Error(`cannot open '${home(FOLDER)}'\nsecond line about "${TITLE}"`), { code: 'EACCES' });
  e.stack = `Error: ${e.message}\n    at Object.load (${home(FOLDER, 'app', 'main.cjs')}:12:5)\n    at async Promise.all (index 0)\n    at file:///${home(FOLDER, 'y.mjs').replaceAll('\\', '/')}:1:2\n    at node:internal/x:3:4`;
  const told = { error: 'Error: cannot open [...] second line about [...]', at: ['Object.load (main.cjs:12:5)', '?', 'y.mjs:1:2', 'node:internal/x:3:4'.split('/')[1]] };
  assert.deepEqual(JSON.parse(scrub(e)), { ...told, code: 'EACCES' });
  assert.deepEqual(JSON.parse(scrub({ error: e.stack })), { error: told }, 'and as the text that some callers pass');
});

test('starts, links and errors of the other programs: none of the planted texts is in the file', async (t) => {
  quiet(t);
  const dataDir = tempDir('shift-log-');
  const log = createLog(dataDir, 'main');
  const terminal = { kind: 'terminal' as const, file: home(FOLDER, 'claude.exe'), args: ['--resume', 'x', PROMPT], cwd: home(FOLDER), title: `${NICKNAME}: ${TITLE}`, env: { CLAUDE_CONFIG_DIR: home('x') } };
  const dry = createLauncher({ env: {}, log, dryRun: true, openExternal: async () => assert.fail('must not open') });
  await dry.launch(terminal);
  await dry.openExternal(`claude://code/new?q=${encodeURIComponent(PROMPT)}&folder=${encodeURIComponent(home(FOLDER))}`);
  const real = createLauncher({ env: { ...process.env }, log, dryRun: false, openExternal: async () => {}, linkFamily: () => familyOf('codex') });
  await real.openExternal(`codex://threads/new?prompt=${encodeURIComponent(PROMPT)}`);
  await assert.rejects(real.openExternal(`https://example.com/${TITLE.replaceAll(' ', '-')}`), /refused/);
  process.env.SHIFT_DEBUG = '1'; // the most talkative form of the log
  t.after(() => { delete process.env.SHIFT_DEBUG; });
  const h = await real.launch({ kind: 'child', file: process.execPath, args: ['-e', 'process.stderr.write(process.argv[1]); process.exit(3)', PROMPT] });
  assert.equal(await new Promise((r) => h.onExit(r)), 3);
  await new Promise((r) => setTimeout(r, 50));

  // the Codex server answers with an error that quotes a conversation
  let answer: (line: string) => void = () => {};
  const handle: LaunchHandle = { pid: 1, onExit: () => {}, kill: () => {}, write: () => {}, onStdout: (cb) => { answer = cb; } };
  const session = new RpcSession(handle, { setTimeout: () => 0, clearTimeout: () => {} }, () => {});
  const asked = session.request('account/read', {}, 1000);
  answer(`${JSON.stringify({ id: 1, error: { code: -32600, message: `thread ${TITLE} in ${FOLDER} is unknown` } })}\n`);
  const err = await asked.then(() => assert.fail(), (e: Error & { said: string }) => e);
  assert.match(err.said, PLANTED, 'the code can still look at it');
  log('warn', 'codex app-server poll failed', { error: err.message });
  log('warn', 'codex app-server poll failed', { error: String(err) });
  log('error', 'x', err);

  const text = fs.readFileSync(path.join(dataDir, LOG_FOLDER, logFileName(new Date())), 'utf8');
  assert.doesNotMatch(text, PLANTED);
  assert.doesNotMatch(text, /dana|secret|please|finish/i);
  assert.match(text, /launcher dry run \{"kind":"terminal","program":"claude\.exe","args":3\}/);
  assert.match(text, /launcher dry run: openExternal \{"scheme":"claude:"\}/);
  assert.match(text, /openExternal \{"scheme":"codex:"\}/);
  assert.match(text, /child stderr \{"program":"node\.exe","chars":36\}/);
  assert.match(text, /app-server answered account\/read with error -32600/);
});

test('files older than 14 days go, by their exact names and only out of a plain folder', () => {
  const dataDir = tempDir('shift-log-');
  const dir = path.join(dataDir, LOG_FOLDER);
  assert.equal(sweepLogs(dataDir, Date.now()), 0, 'no folder yet');
  fs.mkdirSync(dir);
  const now = new Date(2030, 0, 20, 12).getTime();
  const day = (n: number) => logFileName(new Date(now - n * DAY));
  const old = [day(15), day(200), day(15).replace('.log', '.1.log'), day(-30)];
  const stay = [day(0), day(13), day(13).replace('.log', '.1.log'), `x${day(15)}`, `${day(15)}.txt`, day(15).replace('.log', '.2.log'), day(15).replace('ai-shift-test', 'ai-shift'), 'notes.log'];
  for (const n of [...old, ...stay]) fs.writeFileSync(path.join(dir, n), 'x');
  fs.mkdirSync(path.join(dir, day(16)));
  assert.equal(sweepLogs(dataDir, now), old.length);
  assert.deepEqual(fs.readdirSync(dir).sort(), [...stay, day(16)].sort());

  const other = tempDir('shift-log-');
  fs.symlinkSync(dir, path.join(other, LOG_FOLDER), 'junction');
  fs.writeFileSync(path.join(dir, day(20)), 'not in a folder of its own');
  assert.throws(() => sweepLogs(other, now), /not a plain folder/);
  assert.ok(fs.existsSync(path.join(dir, day(20))));
});

test('the old files go at the start and on a timer; a full file makes room once', (t) => {
  quiet(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dataDir = tempDir('shift-log-');
  const dir = path.join(dataDir, LOG_FOLDER);
  const clock = { now: new Date(2030, 0, 20, 12) };
  fs.mkdirSync(dir);
  const old = path.join(dir, logFileName(new Date(2030, 0, 1)));
  fs.writeFileSync(old, 'x');
  const log = createLog(dataDir, 'main', () => clock.now);
  const engine = createLog(dataDir, 'engine', () => clock.now);
  assert.ok(!fs.existsSync(old));
  fs.writeFileSync(old, 'x');
  t.mock.timers.tick(KEEP_LOGS_MS);
  assert.ok(!fs.existsSync(old), 'while it runs, too');

  const file = path.join(dir, logFileName(clock.now));
  const line = { list: Array.from({ length: 50 }, (_, i) => `${'x'.repeat(60)}${i}`) };
  for (let i = 0; i < 1500; i++) (i % 2 ? log : engine)('info' satisfies Level, 'a line', line);
  const names = [path.basename(file), path.basename(file).replace('.log', '.1.log')];
  assert.deepEqual(fs.readdirSync(dir).sort(), [...names].sort());
  for (const n of names) assert.ok(fs.statSync(path.join(dir, n)).size <= MAX_LOG_BYTES, n);
  assert.ok(fs.statSync(path.join(dir, names[1])).size > MAX_LOG_BYTES - 5000);
  assert.match(fs.readFileSync(file, 'utf8'), /\[engine\] a line/);

  clock.now = new Date(2030, 0, 21, 9);
  log('info', 'next day');
  assert.match(fs.readFileSync(path.join(dir, logFileName(clock.now)), 'utf8'), /next day/);
  // the folder is gone (the data was removed): the log does not bring it back
  fs.rmSync(dir, { recursive: true });
  log('info', 'after');
  assert.ok(!fs.existsSync(dir));
});
