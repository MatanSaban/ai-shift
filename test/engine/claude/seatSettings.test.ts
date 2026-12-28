// The user's settings in the folder of a Claude account (seatSettings.ts): settings.json as a link or as a copy and
// CLAUDE.md as one line that imports the main one, or nothing starts on that account; what was changed in a session of
// it is never undone without the user; ~/.claude is only read. Everything in a made-up home folder.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HandoffRequest, ProviderContext } from '../../../src/shared/contract.ts';
import { chooseSettings, folderPeriod, importLine, keepPeriod, LINK_FILES, settingsBroken, settingsState, syncSettings, waitsForAnswer } from '../../../src/engine/claude/seatSettings.ts';
import { ensureSharedBrain, seatDirFor } from '../../../src/engine/claude/seats.ts';
import { createClaudeProvider } from '../../../src/engine/claude/index.ts';
import type { ProbeRunner } from '../../../src/engine/claude/probe.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import type { ProgramTrust } from '../../../src/engine/trust.ts';
import { buildClaudeFixture, signInSeat, ACC_B, ORG_B } from './fixture.ts';
import { tempDir } from '../core/tmp.ts';

const NOW = Date.UTC(2026, 11, 7, 14, 0, 0);
const DAY = 24 * 3600_000;
const DENY = JSON.stringify({ permissions: { deny: ['Read(./secrets/**)'] }, hooks: { PreToolUse: [] } });
const MEMORY = 'ai-shift-test-settings.json';
const NOTHING = { created: [], fixed: [], missing: [], skipped: [] };

function machine() {
  const root = tempDir('shift-seat-settings-');
  const home = path.join(root, 'home', '.claude');
  const seat = path.join(root, 'data', 'seats', 'claude-aaaaaaaa');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(seat, { recursive: true });
  fs.writeFileSync(path.join(home, 'settings.json'), DENY);
  fs.writeFileSync(path.join(home, 'CLAUDE.md'), '# my rules\n');
  const at = (dir: string) => (name: string) => path.join(dir, name);
  const read = (dir: string) => (name: string) => fs.readFileSync(path.join(dir, name), 'utf8');
  /** saved the way Claude Code and most editors do it: a new file takes the place of the old one */
  const save = (dir: string, name: string, text: string) => {
    fs.writeFileSync(path.join(dir, `${name}.new`), text);
    fs.renameSync(path.join(dir, `${name}.new`), path.join(dir, name));
  };
  return {
    root, home, seat, main: at(home), inSeat: at(seat), readMain: read(home), readSeat: read(seat),
    /** all that CLAUDE.md of the account says */
    line: `${importLine(home)}\n`,
    saveMain: (name: string, text: string) => save(home, name, text),
    saveInSeat: (name: string, text: string) => save(seat, name, text),
    sync: (t = NOW) => syncSettings(seat, home, t),
    state: () => settingsState(seat, home),
    waits: () => waitsForAnswer(settingsState(seat, home), seat, home),
    choose: (use: 'main' | 'own', t = NOW) => chooseSettings(seat, home, use, t),
    others: () => fs.readdirSync(seat).filter((n) => !LINK_FILES.includes(n) && n !== MEMORY).sort(),
  };
}
type Machine = ReturnType<typeof machine>;

const linked = (m: Machine) => fs.statSync(m.main('settings.json'), { bigint: true }).ino === fs.statSync(m.inSeat('settings.json'), { bigint: true }).ino;
/** Everything about the user's own files that this must not change. */
const mainFiles = (m: Machine) => fs.readdirSync(m.home).sort().map((n) => {
  const st = fs.statSync(m.main(n), { bigint: true });
  return [n, st.ino, st.size, st.mtimeNs, st.mode, st.isFile() ? m.readMain(n) : null];
});
const windowsSays = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
/** ~/.claude on another drive, or on one without NTFS: Windows makes no hard link. */
const noLinks = (t: TestContext) => t.mock.method(fs, 'linkSync', windowsSays('EXDEV'));

test('a link works: settings.json is one, CLAUDE.md is the import line, and a change of either is in the account', () => {
  const m = machine();
  const before = mainFiles(m);
  assert.deepEqual(m.sync(), { ...NOTHING, created: LINK_FILES });
  assert.deepEqual([linked(m), m.readSeat('CLAUDE.md'), m.state()], [true, m.line, null]);
  assert.deepEqual(m.sync(), NOTHING, 'a second look changes nothing');
  assert.deepEqual(mainFiles(m), before, 'the user\'s own files are only read');

  m.saveMain('CLAUDE.md', ['# new rules', '@RULES.md', ''].join('\n')); // the line leads there by itself
  assert.deepEqual([m.state(), m.sync(), m.readSeat('CLAUDE.md')], [null, NOTHING, m.line]);
  m.saveMain('settings.json', '{"permissions":{"deny":["Bash(rm:*)"]}}');
  assert.deepEqual(m.sync().fixed, ['settings.json']);
  assert.equal(m.readSeat('settings.json'), '{"permissions":{"deny":["Bash(rm:*)"]}}');
  assert.deepEqual([linked(m), m.state(), m.others()], [true, null, []], 'and no copy of the old text stays');
  assert.doesNotMatch(m.readSeat(MEMORY), /deny|rule/, 'what is remembered is a hash');
});

test('no link possible (another drive): a copy is there, and every look renews it', (t) => {
  const m = machine();
  noLinks(t);
  const before = mainFiles(m);
  assert.deepEqual(m.sync(), { ...NOTHING, created: LINK_FILES });
  assert.deepEqual([m.readSeat('settings.json'), m.readSeat('CLAUDE.md'), linked(m), m.state()], [DENY, m.line, false, null]);
  assert.deepEqual(mainFiles(m), before);
  for (const text of ['{"a":1}', '{"a":2}']) {
    fs.writeFileSync(m.main('settings.json'), text); // also in place: a copy does not follow by itself
    assert.deepEqual(m.state(), { state: 'missing', files: ['settings.json'] }, 'until it is renewed nothing may start');
    assert.deepEqual(m.sync().fixed, ['settings.json']);
    assert.deepEqual([m.readSeat('settings.json'), m.state(), m.others()], [text, null, []]);
  }
  t.mock.restoreAll();
  m.sync();
  assert.deepEqual([m.readSeat('settings.json'), m.state()], ['{"a":2}', null], 'a good copy is left alone when links work again');
});

test('the import line: the full path, in the form that Claude Code reads; `~` for the user\'s own folder when a sign in the path would end it; else nothing', (t) => {
  const line = (dir: string) => importLine(path.join(dir, '.claude'));
  assert.equal(line('D:\\People\\dana'), '@D:/People/dana/.claude/CLAUDE.md');
  assert.equal(line('D:\\People\\Dana Example'), '@D:/People/Dana\\ Example/.claude/CLAUDE.md', 'a space ends the path, unless a backslash is before it');
  for (const name of ['דנה כהן', 'dana_example', "d'ana (work)", 'dana.e+1~2']) assert.equal(line(`D:\\People\\${name}`), `@D:/People/${name.replace(/ /g, '\\ ')}/.claude/CLAUDE.md`);
  const odd = ['_dana_', '__dana__', 'dana#1', 'da`na', '[dana](x)', 'dana\u00a0e', 'dana\u3000e', '*dana*'];
  for (const name of odd) assert.equal(line(`D:\\People\\${name}`), null, name);
  t.mock.method(os, 'homedir', () => 'D:\\People\\dana#1');
  assert.equal(line('D:\\People\\dana#1'), '@~/.claude/CLAUDE.md');
  assert.equal(line('d:\\people\\DANA#1'), '@~/.claude/CLAUDE.md', 'Windows sees one folder there');
  assert.equal(line('D:\\People\\else#2'), null);

  // none can be written: the account is without the user's rules, and nothing may start
  const m = machine();
  const home = path.join(m.root, 'home#1', '.claude');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'CLAUDE.md'), '# my rules\n');
  assert.deepEqual([syncSettings(m.seat, home, NOW).missing, settingsState(m.seat, home)], [['CLAUDE.md'], { state: 'missing', files: ['CLAUDE.md'] }]);
  assert.deepEqual(fs.readdirSync(m.seat), []);
});

test('CLAUDE.md of the account is a link to the main one, or a copy of it: the line takes its place, and the main file stays as it is', () => {
  for (const make of [(m: Machine) => fs.linkSync(m.main('CLAUDE.md'), m.inSeat('CLAUDE.md')), (m: Machine) => fs.copyFileSync(m.main('CLAUDE.md'), m.inSeat('CLAUDE.md'))]) {
    const m = machine();
    make(m);
    const before = mainFiles(m);
    assert.deepEqual(m.state(), { state: 'missing', files: LINK_FILES }, 'what it imports is not found from there');
    assert.deepEqual([m.sync().fixed, m.readSeat('CLAUDE.md'), m.state(), m.others()], [['CLAUDE.md'], m.line, null, []]);
    assert.deepEqual(mainFiles(m), before);
  }
  // the same when the main file has changed and the memory says that the copy was put there
  const m = machine();
  fs.copyFileSync(m.main('CLAUDE.md'), m.inSeat('CLAUDE.md'));
  fs.writeFileSync(m.inSeat(MEMORY), JSON.stringify({ v: 1, files: { 'CLAUDE.md': { put: crypto.createHash('sha256').update('# my rules\n').digest('hex') } } }));
  m.saveMain('CLAUDE.md', '# newer rules\n');
  assert.deepEqual([m.sync().fixed, m.readSeat('CLAUDE.md'), m.state()], [['CLAUDE.md'], m.line, null]);
});

test('a file that has all the links Windows allows gets a copy too', () => {
  const m = machine();
  const more = path.join(m.root, 'links');
  fs.mkdirSync(more);
  for (let i = 0; i < 1023; i++) fs.linkSync(m.main('settings.json'), path.join(more, String(i)));
  assert.deepEqual(m.sync().created, LINK_FILES);
  assert.deepEqual([linked(m), m.readSeat('settings.json'), m.state()], [false, DENY, null]);
});

test('neither a link nor a copy nor the line: the account is reported as without the settings, until it works', (t) => {
  const m = machine();
  const write = fs.writeFileSync;
  noLinks(t);
  t.mock.method(fs, 'copyFileSync', windowsSays('EACCES'));
  t.mock.method(fs, 'writeFileSync', ((p: string, ...a: unknown[]) => (String(p).includes('CLAUDE.md') ? windowsSays('EACCES')() : (write as (...x: unknown[]) => unknown)(p, ...a))) as typeof fs.writeFileSync);
  assert.deepEqual(m.sync(), { ...NOTHING, missing: LINK_FILES });
  assert.deepEqual([m.state(), fs.readdirSync(m.seat)], [{ state: 'missing', files: LINK_FILES }, []]);
  t.mock.restoreAll();
  assert.deepEqual(m.sync().created, LINK_FILES);
  assert.equal(m.state(), null);

  // the main file changed, and the new one does not get there: the old one stays, and that is not good enough
  m.saveMain('settings.json', '{"new":"rule"}');
  noLinks(t);
  t.mock.method(fs, 'copyFileSync', windowsSays('ENOSPC'));
  assert.deepEqual(m.sync().missing, ['settings.json']);
  assert.deepEqual([m.readSeat('settings.json'), m.state(), m.others()], [DENY, { state: 'missing', files: ['settings.json'] }, []]);
});

test('something else has the name of the file, in the account or in ~/.claude: missing, never skipped', () => {
  const m = machine();
  fs.mkdirSync(m.inSeat('settings.json'));
  fs.writeFileSync(path.join(m.inSeat('settings.json'), 'own.txt'), 'mine');
  assert.deepEqual([m.sync().missing, m.sync().skipped, m.state()], [['settings.json'], [], { state: 'missing', files: ['settings.json'] }]);
  assert.equal(fs.readFileSync(path.join(m.inSeat('settings.json'), 'own.txt'), 'utf8'), 'mine');

  const n = machine();
  n.sync();
  fs.unlinkSync(n.main('CLAUDE.md'));
  fs.mkdirSync(n.main('CLAUDE.md'));
  assert.deepEqual([n.sync().missing, n.sync().skipped, n.state()], [['CLAUDE.md'], [], { state: 'missing', files: ['CLAUDE.md'] }]);
  assert.equal(n.readSeat('CLAUDE.md'), n.line);
});

test('the main file is there but cannot be read: missing, also when the account has a link to it', (t) => {
  const m = machine();
  m.sync();
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', ((p: string, ...a: unknown[]) => (p === m.main('settings.json') ? windowsSays('EACCES')() : (read as (...x: unknown[]) => unknown)(p, ...a))) as typeof fs.readFileSync);
  assert.deepEqual([m.sync().missing, m.sync().skipped, m.state()], [['settings.json'], [], { state: 'missing', files: ['settings.json'] }]);
  t.mock.restoreAll();
  assert.equal(m.state(), null);

  t.mock.method(fs, 'lstatSync', windowsSays('EPERM'));
  assert.deepEqual([m.sync().missing, m.state()], [LINK_FILES, { state: 'missing', files: LINK_FILES }], 'no answer is not "there is none"');
});

test('a user without these files: nothing to put there and nothing to say', () => {
  const m = machine();
  for (const n of LINK_FILES) fs.unlinkSync(m.main(n));
  assert.deepEqual([m.sync(), m.state(), fs.readdirSync(m.seat)], [{ ...NOTHING, skipped: LINK_FILES }, null, []]);
  // settings that were made in a session of the account are its own; nothing of the user's is missing there
  fs.writeFileSync(m.inSeat('settings.json'), '{"mine":1}');
  assert.deepEqual([m.sync().skipped, m.state(), m.waits(), m.readSeat('settings.json')], [LINK_FILES, null, false, '{"mine":1}']);
});

test('the main settings were deleted: the account still has them, so it is asked about; the main CLAUDE.md: the line leads nowhere, like in the user\'s own sessions', () => {
  const m = machine();
  m.sync();
  for (const n of LINK_FILES) fs.unlinkSync(m.main(n));
  for (let i = 1; i < 3; i++) assert.deepEqual([m.sync(NOW + i), m.state(), m.waits(), m.readSeat('settings.json')], [NOTHING, { state: 'behind', files: ['settings.json'] }, true, DENY]);
  // "the main ones": the account has none either, and what it had stays for a while
  m.choose('main', NOW + 7);
  assert.deepEqual([fs.existsSync(m.inSeat('settings.json')), m.state(), m.others()], [false, null, [`settings.json.ai-shift-test-${NOW + 7}.bak`]]);
  assert.deepEqual([m.sync(NOW + 8).skipped, m.state(), m.readSeat(`settings.json.ai-shift-test-${NOW + 7}.bak`)], [['settings.json'], null, DENY]);
  // and when there are main ones again, they arrive
  m.saveMain('settings.json', '{"again":1}');
  assert.deepEqual([m.sync().created, m.readSeat('settings.json'), m.state()], [['settings.json'], '{"again":1}', null]);

  // "its own": the account keeps them; new main ones are asked about
  fs.unlinkSync(m.main('settings.json'));
  m.choose('own');
  assert.deepEqual([m.sync(), m.state(), m.waits(), m.readSeat('settings.json')], [NOTHING, { state: 'own', files: ['settings.json'] }, false, '{"again":1}']);
  m.saveMain('settings.json', '{"third":1}');
  assert.deepEqual([m.sync(), m.state(), m.waits()], [NOTHING, { state: 'behind', files: ['settings.json'] }, true]);

  // all of ~/.claude is gone (another drive, a renamed folder): that is said somewhere else, and nothing is asked
  const n = machine();
  n.sync();
  fs.renameSync(n.home, `${n.home}-away`);
  assert.deepEqual([n.sync().skipped, n.state(), n.readSeat('settings.json')], [['settings.json'], null, DENY]);
  fs.renameSync(`${n.home}-away`, n.home);
  assert.deepEqual([n.sync(), n.state()], [NOTHING, null]);
});

test('changed in a session of the account: it stays, whatever the looks find, and the user is asked', () => {
  const m = machine();
  m.sync();
  const mine = JSON.stringify({ permissions: { deny: ['Read(./secrets/**)', 'Read(./private/**)'] } });
  m.saveInSeat('settings.json', mine);
  for (let i = 1; i < 4; i++) {
    assert.deepEqual(m.sync(NOW + i), NOTHING);
    assert.deepEqual([m.readSeat('settings.json'), m.state(), m.others()], [mine, { state: 'changed', files: ['settings.json'] }, []]);
  }
  // the main file changes as well: still nothing by itself, but now the account lacks something
  m.saveMain('settings.json', '{"permissions":{"deny":["Bash(rm:*)"]}}');
  m.sync(NOW + 5);
  assert.deepEqual([m.readSeat('settings.json'), m.state()], [mine, { state: 'behind', files: ['settings.json'] }]);
  assert.equal(m.readMain('settings.json'), '{"permissions":{"deny":["Bash(rm:*)"]}}', 'what was changed there never reaches ~/.claude');
});

test('CLAUDE.md changed in a session of the account: with the import line still in it the user is asked and a move goes on; without the line it waits for the answer', () => {
  const m = machine();
  m.sync();
  m.saveInSeat('CLAUDE.md', `${m.line}\n- one more thing to remember\n`); // what `#` in a session does
  assert.deepEqual([m.sync(), m.state(), m.waits()], [NOTHING, { state: 'changed', files: ['CLAUDE.md'] }, false]);
  m.saveMain('CLAUDE.md', '# newer rules\n');
  assert.deepEqual([m.sync(), m.state(), m.waits()], [NOTHING, { state: 'changed', files: ['CLAUDE.md'] }, false], 'the account lacks nothing');
  m.choose('own');
  m.saveMain('CLAUDE.md', '# newest rules\n');
  assert.deepEqual([m.sync(), m.state(), m.waits()], [NOTHING, { state: 'own', files: ['CLAUDE.md'] }, false], 'so it is not asked again');
  // without the line the account lacks what is new
  m.saveInSeat('CLAUDE.md', '# other rules\n');
  assert.deepEqual([m.state()?.state, m.waits()], ['behind', true]);
  m.choose('own');
  assert.deepEqual([m.state()?.state, m.waits()], ['own', false]);
  m.saveMain('CLAUDE.md', '# yet newer rules\n');
  assert.deepEqual([m.sync(), m.state()?.state, m.waits(), m.readSeat('CLAUDE.md')], [NOTHING, 'behind', true, '# other rules\n']);
  m.choose('main', NOW + 9);
  assert.deepEqual([m.readSeat('CLAUDE.md'), m.state(), m.others()], [m.line, null, [`CLAUDE.md.ai-shift-test-${NOW + 9}.bak`]]);
  m.saveInSeat('CLAUDE.md', '# other rules\n');
  assert.deepEqual([m.state(), m.waits()], [{ state: 'changed', files: ['CLAUDE.md'] }, true]);
});

test('the import line between other lines: it counts where Claude Code follows it (each of these was tried with the installed version)', () => {
  const m = machine();
  m.sync();
  const waits = (text: string) => {
    m.saveInSeat('CLAUDE.md', text.replace('@@', () => m.line.trim()));
    assert.deepEqual(m.state(), { state: 'changed', files: ['CLAUDE.md'] }, 'the user is asked in any case');
    return m.waits();
  };
  for (const [what, text] of [
    ['own lines above and below', '# mine\n\ntext\n@@\n\n- more\n'], ['Windows line ends', '# mine\r\n@@\r\nmore\r\n'],
    ['directly below a paragraph', 'text\n@@\nmore text\n'], ['below a list', '- mine\n\n  text\n@@\n'], ['made a heading by the line below', 'mine\n\n@@\n---\n'],
    ['a code block and a comment below it', '@@\n```\ncode\n```\n<!-- mine -->\n'], ['with the mark of an editor at the start', '\ufeff# mine\n@@\n'], ['with spaces behind it', '@@  \n- mine\n'],
  ]) assert.equal(waits(text), false, what);
  for (const [what, text] of [
    ['in a code block', 'mine\n```\n@@\n```\n'], ['in a code block with the other marks', 'mine\n~~~\n@@\n~~~\n'], ['in a comment', 'mine\n<!--\n@@\n-->\n'],
    ['in HTML', '<div>\n@@\n</div>\n'], ['in a front matter', '---\n@@\n---\nmine\n'], ['as the target of a reference', '[x]:\n@@\n\nmine\n'],
    ['with four spaces in front, which make it code', '    @@\n'], ['with a tab in front', '\n\t@@\n'],
  ]) assert.equal(waits(text), true, what);
  // Claude Code may follow these. They are not looked at so closely: one question too many
  for (const [what, text] of [
    ['below a code block that has ended', '```\nmine\n```\n@@\n'], ['not a line of its own', 'see @@\n'], ['with a space in front', ' @@\n'],
  ]) assert.equal(waits(text), true, what);
  for (const text of ['', '\n', '@OTHER.md\n', `${m.line.trim()}x\n`]) assert.equal(waits(text), true, JSON.stringify(text));
  // nothing but the line: nothing to ask, however an editor saved it
  for (const text of [m.line.trim(), `\ufeff${m.line}`, `\r\n\r\n${m.line.trim()}  \r\n`]) {
    m.saveInSeat('CLAUDE.md', text);
    assert.deepEqual([m.state(), m.waits()], [null, false], JSON.stringify(text));
  }
});

test('one file was decided on before the other one changed: only the new change is asked about, and only that can hold a move up', () => {
  const m = machine();
  m.sync();
  m.saveInSeat('settings.json', '{"theme":"light"}'); // without the user's deny rule
  assert.equal(m.waits(), true);
  m.choose('own');
  m.saveInSeat('CLAUDE.md', `${m.line}- mine\n`);
  assert.deepEqual([m.state(), m.waits()], [{ state: 'changed', files: ['CLAUDE.md'] }, false]);
  m.saveInSeat('CLAUDE.md', '# other rules\n');
  assert.deepEqual([m.state(), m.waits()], [{ state: 'changed', files: ['CLAUDE.md'] }, true]);
  m.choose('own');
  m.choose('main', NOW + 1);
  // the other way round
  m.saveInSeat('CLAUDE.md', '# other rules\n');
  m.choose('own');
  m.saveInSeat('settings.json', JSON.stringify({ ...(JSON.parse(DENY) as object), theme: 'light' }));
  assert.deepEqual([m.state(), m.waits()], [{ state: 'changed', files: ['settings.json'] }, false]);
  m.saveInSeat('settings.json', '{"theme":"light"}');
  assert.deepEqual([m.state(), m.waits()], [{ state: 'changed', files: ['settings.json'] }, true]);
});

test('settings.json changed in a session of the account: a move waits for the answer only when a rule, a limit or a hook of the user is missing there', () => {
  const hook = (command: string) => ({ type: 'command', command, timeout: 5 });
  // (the last one under `permissions` is not a setting that anybody knows today)
  const limits = { disableAutoMode: 'disable', blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true, denyInsteadOfPrompting: true, askAboutEverything: true };
  const main = {
    permissions: { deny: ['Read(./secrets/**)', 'Bash(rm:*)'], ask: ['Bash(git push:*)'], allow: ['Bash(npm test)'], defaultMode: 'plan', disableBypassPermissionsMode: 'disable', ...limits },
    disableAutoMode: 'disable',
    sandbox: { enabled: true, network: { allowedDomains: ['example.com'] } },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [hook('guard.cmd'), hook('second.cmd')] }], Stop: [{ hooks: [hook('done.cmd')] }] },
  };
  const m = machine();
  m.saveMain('settings.json', JSON.stringify(main));
  m.sync();
  const waits = (text: string) => { m.saveInSeat('settings.json', text); assert.equal(m.state()?.state, 'changed'); return m.waits(); };
  const changed = (over: Record<string, unknown>) => waits(JSON.stringify({ ...main, ...over }));
  const { permissions: p, hooks: h } = main;

  // nothing of the user's is missing
  assert.equal(changed({ model: 'opus', theme: 'light' }), false, 'a new model');
  assert.equal(changed({ permissions: { ...p, deny: ['Read(./private/**)', ...[...p.deny].reverse()] } }), false, 'one more rule, in another order');
  assert.equal(changed({ permissions: { ...p, allow: [] } }), false, 'fewer things allowed');
  assert.equal(changed({ permissions: { ...p, additionalDirectories: ['../more'] } }), false, 'one more folder');
  assert.equal(changed({ permissions: Object.fromEntries(Object.entries(p).reverse()) }), false, 'the same permissions, in another order');
  assert.equal(changed({ permissions: { ...p, ask: [], deny: [...p.deny, ...p.ask] } }), false, 'forbidden instead of asked');
  assert.equal(changed({ hooks: { Stop: [{ matcher: '', hooks: [{ timeout: 5, command: 'done.cmd', type: 'command' }] }], PreToolUse: [{ hooks: [hook('second.cmd')], matcher: 'Bash' }, { matcher: 'Bash', hooks: [hook('guard.cmd'), hook('new.cmd')] }] } }), false, 'the same hooks, grouped and written in another way');
  assert.equal(changed({ sandbox: { network: { allowedDomains: ['example.com'] }, enabled: true } }), false, 'the same sandbox, written in another way');
  assert.equal(waits(`\ufeff${JSON.stringify(main, null, 2)}\r\n`), false, 'saved by another editor');

  // something is
  assert.equal(changed({ permissions: { ...p, deny: ['Read(./secrets/**)'] } }), true, 'a deny rule');
  assert.equal(changed({ permissions: { ...p, deny: ['Read(./secrets/**)'], allow: ['Bash(rm:*)'] } }), true, 'allowed instead');
  assert.equal(changed({ permissions: { ...p, deny: ['Read(./secrets/**)'], ask: [...p.ask, 'Bash(rm:*)'] } }), true, 'asked instead of forbidden');
  assert.equal(changed({ permissions: { ...p, ask: [] } }), true, 'an ask rule');
  assert.equal(changed({ permissions: undefined }), true, 'all rules');
  assert.equal(changed({ hooks: { ...h, Stop: [] } }), true, 'a hook');
  assert.equal(changed({ hooks: { ...h, PreToolUse: [{ matcher: 'Bash', hooks: [hook('second.cmd')] }] } }), true, 'one of two hooks');
  assert.equal(changed({ hooks: { ...h, PreToolUse: [{ matcher: 'Write', hooks: h.PreToolUse[0].hooks }] } }), true, 'a hook of another tool');
  assert.equal(changed({ hooks: { ...h, PreToolUse: [{ matcher: 'Bash', hooks: [hook('guard.cmd --off'), hook('second.cmd')] }] } }), true, 'another command in the hook');
  assert.equal(changed({ hooks: { PreToolUse: h.PreToolUse, SessionEnd: h.Stop } }), true, 'the same hook at another moment');
  assert.equal(changed({ disableAllHooks: true }), true, 'all hooks switched off');
  for (const sandbox of [undefined, { ...main.sandbox, enabled: false }, { enabled: true }, { enabled: true, network: { allowedDomains: ['example.com', 'example.org'] } }]) assert.equal(changed({ sandbox }), true, `the sandbox: ${JSON.stringify(sandbox)}`);
  for (const defaultMode of [undefined, 'acceptEdits', 'default']) assert.equal(changed({ permissions: { ...p, defaultMode } }), true, `what is asked about when nothing else is said: ${defaultMode}`);
  assert.equal(changed({ permissions: { ...p, disableBypassPermissionsMode: undefined } }), true, 'working without any question is possible again');
  for (const [key, value] of Object.entries(limits)) for (const other of [undefined, value === true ? false : 'no']) assert.equal(changed({ permissions: { ...p, [key]: other } }), true, `${key}: ${other}`);
  assert.equal(changed({ disableAutoMode: undefined }), true, 'also where it stands at the top level');
  for (const text of ['{ "permissions": ', '[]', 'null', '""', '', '{}', '{"permissions":[],"hooks":"none"}']) assert.equal(waits(text), true, text);

  // it depends on what the main one says: nothing at all, hooks switched off there too, or nobody can tell
  for (const [main2, account, expected] of [
    ['', '{"model":"opus"}', false], ['', '{"disableAllHooks":true}', true], ['{"disableAllHooks":true}', '{"disableAllHooks":true,"model":"opus"}', false],
    ['{}', '{"sandbox":{"enabled":true}}', true], ['{}', '{"permissions":{"defaultMode":"acceptEdits"}}', true], ['{}', '{"permissions":{"disableBypassPermissionsMode":"disable"}}', true],
    ['{}', '{"permissions":{"denyInsteadOfPrompting":true}}', true], ['{}', '{"disableAutoMode":"disable"}', true], ['{}', '{"permissions":{"allow":["Bash(npm test)"],"additionalDirectories":["../more"]}}', false],
    ['{ broken', '{"model":"opus"}', true], ['{ broken', JSON.stringify(main), true],
  ] as const) {
    m.choose('main');
    m.saveMain('settings.json', main2);
    m.sync();
    assert.deepEqual([m.state(), m.waits()], [null, false], 'the account says exactly the same');
    assert.equal(waits(account), expected, `${main2} | ${account}`);
  }
  m.choose('own');
  assert.deepEqual([m.state()?.state, m.waits()], ['own', false], 'the user has answered');
});

/** `main` was put into the account, and a session of the account made `account` of it. Does a move wait then? */
function waitsAfter(main: object, account: object): boolean {
  const m = machine();
  m.saveMain('settings.json', JSON.stringify(main));
  m.sync();
  m.saveInSeat('settings.json', JSON.stringify(account, null, 1));
  assert.equal(m.state()?.state, 'changed');
  return m.waits();
}

test('every other setting that is not the same holds a move up as well, but not the ones that change neither what Claude may do nor what runs', () => {
  const deny = { permissions: { deny: ['Read(./secrets/**)'] } };
  const counts: Record<string, [unknown, unknown]> = {
    enabledPlugins: [{ 'guard@demo': true }, { 'guard@demo': false }], strictPluginOnlyCustomization: [true, false], disableSkillShellExecution: [true, false], skillOverrides: [{ deploy: 'off' }, {}],
    deniedMcpServers: [[{ serverName: 'demo' }], []], disabledMcpjsonServers: [['demo'], ['other']], disableClaudeAiConnectors: [true, false],
    disableRemoteControl: [true, false], crossSessionInbound: ['off', 'on'], isolatePeerMachines: [true, false],
    autoMode: [{ soft_deny: ['a push'] }, {}], useAutoModeDuringPlan: [false, true], claudeMdExcludes: [['**/demo/**'], []], env: [{ DEMO: '1' }, { DEMO: '2' }],
    // these could look harmless: one runs a command, one holds instructions, one costs more
    statusLine: [{ type: 'command', command: 'line.cmd' }, { type: 'command', command: 'other.cmd' }], outputStyle: ['Explanatory', 'mine'], fastMode: [false, true],
    aSettingOfTomorrow: ['yes', 'no'],
  };
  for (const [key, [mine, other]] of Object.entries(counts)) {
    const main = { ...deny, [key]: mine };
    assert.equal(waitsAfter(main, deny), true, `${key} is missing`);
    assert.equal(waitsAfter(deny, main), true, `${key} was added`);
    assert.equal(waitsAfter(main, { ...deny, [key]: other }), true, `${key} has another value`);
    assert.equal(waitsAfter(main, { theme: 'light', [key]: mine, ...deny }), false, `${key} is the same`);
  }
  const harmless: Record<string, [unknown, unknown]> = {
    model: ['opus', 'sonnet'], effortLevel: ['high', 'low'], modelSettings: [{ opus: { effortLevel: 'high' } }, { opus: { effortLevel: 'low' } }], alwaysThinkingEnabled: [true, false], language: ['hebrew', 'english'],
    theme: ['dark', 'light'], tui: ['fullscreen', 'default'], verbose: [true, false], editorMode: ['vim', 'normal'], autoScrollEnabled: [true, false], prefersReducedMotion: [true, false],
    showTurnDuration: [true, false], spinnerTipsEnabled: [true, false], terminalProgressBarEnabled: [true, false], timeFormat: ['24h', '12h'],
    cleanupPeriodDays: [365, 7], desktopSessionCleanupPeriodDays: [365, 7], // `keepPeriod` sees to these
  };
  for (const [key, [mine, other]] of Object.entries(harmless)) {
    const main = { ...deny, [key]: mine };
    for (const [what, account] of Object.entries({ missing: deny, 'another value': { ...deny, [key]: other } })) assert.equal(waitsAfter(main, account), false, `${key}: ${what}`);
    assert.equal(waitsAfter(deny, main), false, `${key} was added`);
  }
});

test('a rule with ! in front of its path is an exception to the ones before it: with one in a list, the list has to be the same, in its order', () => {
  const list = ['Read(./private/**)', 'Read(!./private/open.txt)', 'Edit(./private/**)'];
  const [rule, exception, more] = list;
  for (const kind of ['deny', 'ask'] as const) {
    const of = (rules: string[], over: object = {}) => ({ permissions: { [kind]: rules, ...over } });
    assert.equal(waitsAfter(of(list), { model: 'opus', ...of(list) }), false, `${kind}: the same`);
    assert.equal(waitsAfter(of([exception, rule]), of([rule, exception])), true, `${kind}: the same two, and the exception takes effect now`);
    assert.equal(waitsAfter(of([rule, more]), of([rule, more, exception])), true, `${kind}: an exception was added`);
    assert.equal(waitsAfter(of([rule, more]), of([rule, more, 'Read( !./private/open.txt)'])), true, `${kind}: with a space in front`);
    assert.equal(waitsAfter(of(list), of([...list, 'Read(!./private/more.txt)'])), true, `${kind}: one more`);
    assert.equal(waitsAfter(of(list), of([rule, more])), true, `${kind}: whatever else is not the same is asked about too`);
    assert.equal(waitsAfter(of([rule, 'Bash(echo Hi!)', 'Read(./what!/**)']), of(['Read(./what!/**)', 'Bash(echo Hi!)', more, rule])), false, `${kind}: a ! in another place is none`);
  }
  // forbidden is more than asked, unless an exception stands next to it
  assert.equal(waitsAfter({ permissions: { ask: [rule] } }, { permissions: { deny: [rule] } }), false);
  assert.equal(waitsAfter({ permissions: { deny: list, ask: [rule] } }, { permissions: { deny: list } }), true);
});

test('a window on an account with settings of its own keeps the conversations for the longest period that the user\'s settings name', async () => {
  const m = machine();
  const cwd = path.join(m.root, 'work');
  const days = async (dir: string | null = null) => {
    const a = keepPeriod(m.seat, m.home, await folderPeriod(dir));
    if (!a.length) return null;
    assert.deepEqual([a.length, a[0]], [2, '--settings']);
    return JSON.parse(a[1]) as unknown;
  };
  const of = (n: number) => ({ cleanupPeriodDays: n });
  assert.equal(await days(), null, 'there is nothing in the account yet');
  m.saveMain('settings.json', '{"cleanupPeriodDays":365}');
  m.sync();
  assert.equal(await days(), null, 'the main one is there: it says the period itself');

  m.saveInSeat('settings.json', '{"model":"opus"}');
  assert.deepEqual(await days(), of(365), 'the account says nothing, and Claude Code would delete after 30 days');
  m.saveInSeat('settings.json', '{"cleanupPeriodDays":400}');
  assert.deepEqual(await days(), of(400));
  m.saveMain('settings.json', '{"cleanupPeriodDays":7}');
  m.saveInSeat('settings.json', '{"cleanupPeriodDays":3}');
  assert.deepEqual(await days(), of(7));
  m.saveMain('settings.json', '{}');
  assert.deepEqual(await days(), of(30), 'a file that says nothing means 30 days');
  fs.unlinkSync(m.main('settings.json'));
  assert.deepEqual(await days(), of(30), 'the same without a file');

  // nobody can tell which period is meant: nothing is deleted
  for (const text of ['{ broken', '[]', '{"cleanupPeriodDays":0}', '{"cleanupPeriodDays":-1}', '{"cleanupPeriodDays":1.5}', '{"cleanupPeriodDays":"90"}', '{"cleanupPeriodDays":null}']) {
    m.saveMain('settings.json', text);
    assert.deepEqual(await days(), of(36_500), text);
  }

  // what the folder says would count without this argument, so it counts with it; a shorter period does not
  m.saveMain('settings.json', '{"cleanupPeriodDays":60}');
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  assert.deepEqual([await days(cwd), await days(path.join(m.root, 'nowhere'))], [of(60), of(60)]);
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), '{"cleanupPeriodDays":90}');
  assert.deepEqual(await days(cwd), of(90));
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.local.json'), '{"cleanupPeriodDays":120}');
  assert.deepEqual(await days(cwd), of(120));
  for (const text of ['{"cleanupPeriodDays":10}', '{}', '{ broken']) {
    for (const n of ['settings.json', 'settings.local.json']) fs.writeFileSync(path.join(cwd, '.claude', n), text);
    assert.deepEqual(await days(cwd), of(60), text);
  }
});

test('the conversations of the Claude app have a period of their own: when the account names one, the longer one goes with the window too', () => {
  const m = machine();
  const front = () => { const a = keepPeriod(m.seat, m.home, 0); return a.length ? JSON.parse(a[1]) as unknown : null; };
  const app = (n: unknown, more: object = {}) => JSON.stringify({ theme: 'light', desktopSessionCleanupPeriodDays: n, ...more });
  m.saveMain('settings.json', app(90));
  m.sync();
  assert.equal(front(), null, 'the main one is there: it says the period itself');
  for (const [main, account, expected] of [
    [app(90), app(7), 90], [app(90), app(365), 365], [app(7), app(7, { model: 'opus' }), 7],
    ['{}', app(7), 0], [app(0), app(7), 0], ['{ broken', app(7), 0], [app('90'), app(7), 0], // the user's own say "never", or nobody can tell
    [app(90), '{}', null], [app(90), app(0), null], [app(90), app('7'), null], [app(90), app(-7), null], [app(90), app(1.5), null], [app(90), '{ broken', null], // the account deletes none of them
  ] as const) {
    m.saveMain('settings.json', main);
    m.saveInSeat('settings.json', account);
    const days = main === '{ broken' || account === '{ broken' ? 36_500 : 30;
    assert.deepEqual(front(), { cleanupPeriodDays: days, ...(expected === null ? {} : { desktopSessionCleanupPeriodDays: expected }) }, `${main} | ${account}`);
  }
  fs.unlinkSync(m.main('settings.json'));
  m.saveInSeat('settings.json', app(7, { cleanupPeriodDays: 10 }));
  assert.deepEqual(front(), { cleanupPeriodDays: 30, desktopSessionCleanupPeriodDays: 0 }, 'no main file: never');
});

test('a settings.json that Claude Code cannot read: exactly the forms that the installed version leaves out', () => {
  const m = machine();
  const good = '{"theme":"dark","model":"opus"}';
  assert.equal(settingsBroken(m.seat), false, 'none at all');
  for (const [what, text] of [
    ['plain', good], ['over several lines', '{\r\n  "theme": "dark"\r\n}\r\n'], ['with the mark of an editor', `\ufeff${good}`],
    ['UTF-16 with its mark (Windows PowerShell)', Buffer.from(`\ufeff${good}`, 'utf16le')], ['the same name twice', '{"theme":"light","theme":"dark"}'], ['empty', ''], ['only spaces', ' \r\n '],
  ] as const) {
    fs.writeFileSync(m.inSeat('settings.json'), text);
    assert.equal(settingsBroken(m.seat), false, what);
  }
  for (const [what, text] of [
    ['cut off', good.slice(0, -1)], ['a comma too many', good.replace('}', ',}')], ['a comment', `// mine\n${good}`], ['a comment inside', good.replace('{', '{ /* mine */')],
    ['other quotes', good.replaceAll('"', "'")], ['two marks', `\ufeff\ufeff${good}`], ['UTF-16 the other way round', Buffer.from(`\ufeff${good}`, 'utf16le').swap16()], ['a list', '[]'], ['null', 'null'],
  ] as const) {
    fs.writeFileSync(m.inSeat('settings.json'), text);
    assert.equal(settingsBroken(m.seat), true, what);
  }
  fs.unlinkSync(m.inSeat('settings.json'));
  fs.mkdirSync(m.inSeat('settings.json'));
  assert.equal(settingsBroken(m.seat), true, 'no file at all, but something with its name');
});

test('the answer "main": the main ones are back, the other text stays next to them for a while', () => {
  const m = machine();
  m.sync();
  m.saveInSeat('settings.json', '{"mine":1}');
  const before = mainFiles(m);
  m.choose('main', NOW + 7);
  assert.deepEqual([m.readSeat('settings.json'), linked(m), m.state(), mainFiles(m)], [DENY, true, null, before]);
  assert.deepEqual(m.others(), [`settings.json.ai-shift-test-${NOW + 7}.bak`]);
  assert.equal(m.readSeat(`settings.json.ai-shift-test-${NOW + 7}.bak`), '{"mine":1}');
  m.sync(NOW + 7 + 29 * DAY);
  assert.equal(m.others().length, 1);
  m.sync(NOW + 7 + 31 * DAY);
  assert.deepEqual(m.others(), []);
  m.saveMain('settings.json', '{"next":1}');
  m.sync(NOW + 7 + 31 * DAY);
  assert.equal(m.readSeat('settings.json'), '{"next":1}', 'and a change of the main ones arrives again');
});

test('the answer "own": the account keeps its file; a later change of the main one is asked about, and there is a way back', () => {
  const m = machine();
  m.sync();
  m.saveInSeat('settings.json', '{"mine":1}');
  m.choose('own');
  assert.deepEqual([m.readSeat('settings.json'), m.state(), m.others()], ['{"mine":1}', { state: 'own', files: ['settings.json'] }, []]);
  m.saveInSeat('settings.json', '{"mine":2}'); // the account's own file: it may go on changing
  m.sync();
  assert.deepEqual([m.readSeat('settings.json'), m.state()?.state], ['{"mine":2}', 'own']);
  m.saveMain('settings.json', '{"permissions":{"deny":["Bash(rm:*)"]}}');
  m.sync();
  assert.deepEqual([m.readSeat('settings.json'), m.state()?.state], ['{"mine":2}', 'behind']);
  m.choose('own');
  assert.equal(m.state()?.state, 'own');
  m.choose('main', NOW + 1);
  assert.deepEqual([m.readSeat('settings.json'), m.state()], ['{"permissions":{"deny":["Bash(rm:*)"]}}', null]);
  // the same text on both sides ends the exception by itself
  m.saveInSeat('settings.json', '{"mine":3}');
  m.choose('own');
  m.saveInSeat('settings.json', '{"permissions":{"deny":["Bash(rm:*)"]}}');
  m.sync();
  m.saveMain('settings.json', '{"next":1}');
  m.sync();
  assert.deepEqual([m.readSeat('settings.json'), m.state()], ['{"next":1}', null]);
});

test('an account folder in which nothing is remembered: a file that differs is asked about, not replaced', () => {
  const m = machine();
  fs.writeFileSync(m.inSeat('settings.json'), '{"from":"before"}');
  fs.linkSync(m.main('CLAUDE.md'), m.inSeat('CLAUDE.md'));
  m.sync();
  assert.deepEqual([m.readSeat('settings.json'), m.state()], ['{"from":"before"}', { state: 'behind', files: ['settings.json'] }]);
  // the same when the memory is unreadable
  fs.writeFileSync(m.inSeat(MEMORY), '{ broken');
  m.sync();
  assert.deepEqual([m.readSeat('settings.json'), m.state()?.state], ['{"from":"before"}', 'behind']);
});

test('read-only files, on either side, are renewed too', () => {
  const m = machine();
  fs.chmodSync(m.main('settings.json'), 0o444);
  assert.deepEqual([m.sync().created, linked(m)], [LINK_FILES, true]);
  fs.chmodSync(m.main('settings.json'), 0o666);
  m.saveMain('settings.json', '{"next":1}');
  m.saveInSeat('CLAUDE.md', '# my rules\n');
  for (const n of LINK_FILES) fs.chmodSync(m.inSeat(n), 0o444);
  assert.deepEqual([m.sync().fixed, m.readSeat('settings.json'), m.readSeat('CLAUDE.md'), m.others()], [LINK_FILES, '{"next":1}', m.line, []]);
});

test('left over from an interrupted start: gone at the next look, by its exact name only', () => {
  const m = machine();
  const keep = ['settings.json.tmp', 'settings.json.ai-shift-test-x.tmp', 'settings.json.ai-shift-1.tmp', 'settingsXjson.ai-shift-test-1.tmp', 'CLAUDE.md.ai-shift-test-1.tmp.txt', 'my.settings.json.ai-shift-test-1.tmp'];
  for (const n of [...keep, 'settings.json.ai-shift-test-1.tmp', 'CLAUDE.md.ai-shift-test-22.tmp']) fs.writeFileSync(m.inSeat(n), 'x');
  fs.mkdirSync(m.inSeat('settings.json.ai-shift-test-3.tmp'));
  m.sync();
  assert.deepEqual(m.others(), [...keep, 'settings.json.ai-shift-test-3.tmp'].sort());
});

// ---- the same with the real provider ------------------------------------------------------------------------------

const accB = `claude:${ACC_B.slice(0, 8)}`;

/** Account B is signed in through AI-Shift. `started` = every program that was started with its folder, `checked()` = how often a program file was checked. */
async function provider(t: TestContext, prepare: (seat: string, home: string) => void = () => {}, env: Record<string, string> = {}) {
  const root = tempDir('shift-seat-settings-');
  const fx = buildClaudeFixture(root, NOW);
  const dataDir = path.join(root, 'shift');
  const seat = seatDirFor(dataDir, ACC_B);
  signInSeat(seat, ORG_B);
  prepare(seat, fx.homeClaudeDir);
  const clock = { now: NOW };
  const started: string[] = [];
  const probe: ProbeRunner = async (file, args, o) => {
    if (o.env.CLAUDE_CONFIG_DIR) started.push(args.join(' '));
    return fx.probe(file, args, o);
  };
  let checks = 0;
  const trust: ProgramTrust = (...a) => { checks++; return fx.trust(...a); };
  const launcher = createRecordingLauncher();
  const ctx: ProviderContext = { dataDir, env: { ...fx.env, ...env }, now: () => clock.now, log: () => {}, launcher, onChange: () => {}, onHandoffUpdate: () => {} };
  const p = createClaudeProvider(ctx, { probe, trust, homeClaudeDir: fx.homeClaudeDir, watch: false, pollMs: 2000 });
  t.after(() => p.stop());
  await p.start();
  await p.ready();
  await new Promise((r) => setTimeout(r, 50));
  const account = () => p.accounts().find((a) => a.id === accB)!;
  const cli = () => account().surfaces.find((s) => s.kind === 'claude_cli')!;
  const stopped = p.accounts().flatMap((a) => a.tasks).find((x) => x.status === 'limit_stopped')!;
  const move = (transferId: string, cwd: string | null = stopped.cwd) => {
    const req: HandoffRequest = { transferId, task: { ...stopped, cwd }, transcriptPath: fx.transcript, briefPath: null, continuePrompt: 'go on', method: 'claude_cli', permissionMode: 'inherit' };
    return p.receiveHandoff(accB, req);
  };
  return {
    p, fx, seat, clock, started, launcher, account, move,
    file: (name: string) => path.join(seat, name),
    cli,
    checked: () => checks,
    /** the app looks at everything again by itself (every 2 s here) */
    ready: async () => { for (let i = 0; i < 150 && !cli().ready; i++) await new Promise((r) => setTimeout(r, 20)); return cli().ready; },
  };
}

test('no link possible: a conversation moves to the account all the same, with the settings copied', async (t) => {
  noLinks(t);
  const s = await provider(t);
  assert.deepEqual([fs.readFileSync(s.file('settings.json'), 'utf8'), s.cli().ready, s.account().seatSettings], ['{"theme":"dark"}', true, undefined]);
  assert.ok(s.started.some((a) => a.includes('auth')), 'the background checks run');
  assert.deepEqual(await s.move('tr_1'), { state: 'running', detail: null });
  assert.equal(s.launcher.calls.length, 1);
});

test('neither a link nor a copy: nothing at all starts on the account, and the reason is there to read', async (t) => {
  const s = await provider(t);
  assert.equal(s.cli().ready, true);
  s.started.length = 0;
  // a new rule in the main settings, and it does not get into the account
  noLinks(t);
  t.mock.method(fs, 'copyFileSync', windowsSays('EACCES'));
  fs.unlinkSync(path.join(s.fx.homeClaudeDir, 'settings.json'));
  fs.writeFileSync(path.join(s.fx.homeClaudeDir, 'settings.json'), '{"permissions":{"deny":["Bash(rm:*)"]}}');
  s.clock.now += 11 * 60_000;
  await s.p.refresh(accB); // looks at the sign-ins and at the usage of every account
  assert.deepEqual([s.account().seatSettings, s.cli().ready, s.cli().detail], [{ state: 'missing', files: ['settings.json'] }, false, 'surface.cli_settings']);
  assert.deepEqual(await s.move('tr_1'), { state: 'failed', detail: 'surface.cli_settings' });
  await assert.rejects(s.p.connectSeat(accB), /^Error: surface\.cli_settings$/);
  await assert.rejects(s.p.chooseSettings!(accB, 'main').then(() => { throw new Error(s.account().seatSettings?.state); }), /^Error: missing$/, 'and there is no answer that gets around it');
  assert.deepEqual([s.started, s.launcher.calls], [[], []], 'no check of the sign-in, no usage run, no terminal');

  // Windows lets it copy again: the next look of the app, a minute later, repairs it without the user
  t.mock.restoreAll();
  s.clock.now += 61_000;
  assert.deepEqual([await s.ready(), s.account().seatSettings], [true, undefined]);
  assert.deepEqual(await s.move('tr_2'), { state: 'running', detail: null });
  assert.equal(fs.readFileSync(s.file('settings.json'), 'utf8'), '{"permissions":{"deny":["Bash(rm:*)"]}}');
});

test('the same from the first start on: an account whose folder never got the settings is not even asked who is signed in', async (t) => {
  noLinks(t);
  t.mock.method(fs, 'copyFileSync', windowsSays('EACCES'));
  const s = await provider(t);
  assert.equal(fs.readFileSync(s.file('CLAUDE.md'), 'utf8'), `${importLine(s.fx.homeClaudeDir)}\n`, 'one of the two is not enough');
  await s.p.refresh(accB);
  assert.deepEqual([s.started, s.account().seatSettings, s.cli().ready], [[], undefined, false]);
  assert.equal((await s.move('tr_1')).state, 'failed');
  await assert.rejects(s.p.connectSeat(accB), /^Error: surface\.cli_settings$/, 'and a click on the sign-in says why');
  assert.deepEqual(s.launcher.calls, []);

  t.mock.restoreAll();
  s.clock.now += 61_000;
  assert.deepEqual([await s.ready(), s.account().seatSettings, s.started.some((a) => a.includes('auth'))], [true, undefined, true], 'as soon as they are there it is asked');
});

test('a settings file changed in the account: told, not undone, also not by a move or a new sign-in', async (t) => {
  const mine = '{"permissions":{"deny":["Read(./private/**)"]}}';
  const s = await provider(t, (seat, home) => {
    ensureSharedBrain(seat, home, 1);
    fs.unlinkSync(path.join(seat, 'settings.json'));
    fs.writeFileSync(path.join(seat, 'settings.json'), mine);
  });
  assert.deepEqual([s.account().seatSettings, s.cli().ready], [{ state: 'changed', files: ['settings.json'] }, true]);
  assert.deepEqual(await s.move('tr_1'), { state: 'running', detail: null }, 'the main ones have nothing that it lacks');
  await s.p.connectSeat(accB);
  assert.equal(fs.readFileSync(s.file('settings.json'), 'utf8'), mine);

  // a new rule in the main settings: until the user says which ones count, no conversation goes there
  fs.writeFileSync(path.join(s.fx.homeClaudeDir, 'settings.json'), '{"permissions":{"deny":["Bash(rm:*)"]}}');
  await s.p.refresh(accB);
  assert.deepEqual([s.account().seatSettings?.state, s.cli().ready, s.cli().detail], ['behind', false, 'surface.cli_settings_choice']);
  assert.deepEqual(await s.move('tr_2'), { state: 'failed', detail: 'surface.cli_settings_choice' });
  assert.equal(s.launcher.calls.length, 2, 'the first move and the sign-in');

  await s.p.chooseSettings!(accB, 'own');
  assert.deepEqual([s.account().seatSettings?.state, s.cli().ready, fs.readFileSync(s.file('settings.json'), 'utf8')], ['own', true, mine]);
  await s.p.chooseSettings!(accB, 'main');
  assert.deepEqual([s.account().seatSettings, fs.readFileSync(s.file('settings.json'), 'utf8')], [undefined, '{"permissions":{"deny":["Bash(rm:*)"]}}']);
  assert.deepEqual(await s.move('tr_3'), { state: 'running', detail: null });
  await assert.rejects(s.p.chooseSettings!('claude:nobody', 'main'), /^Error: transfer\.unknown_account$/);
});

test('a deny rule of the main settings is gone in the account: no conversation goes there until the user has answered; its window then keeps the longer period', async (t) => {
  const s = await provider(t, (seat, home) => {
    fs.unlinkSync(path.join(home, 'settings.json'));
    fs.writeFileSync(path.join(home, 'settings.json'), '{"permissions":{"deny":["Read(./secrets/**)"]},"cleanupPeriodDays":365}');
    ensureSharedBrain(seat, home, 1);
    fs.unlinkSync(path.join(seat, 'settings.json'));
    fs.writeFileSync(path.join(seat, 'settings.json'), '{"theme":"light"}');
  });
  assert.deepEqual([s.account().seatSettings, s.cli().ready, s.cli().detail], [{ state: 'changed', files: ['settings.json'] }, false, 'surface.cli_settings_choice']);
  assert.deepEqual(await s.move('tr_1'), { state: 'failed', detail: 'surface.cli_settings_choice' });
  assert.ok(s.started.some((a) => a.includes('auth')), 'the background checks go on');
  await s.p.connectSeat(accB);
  assert.equal(s.launcher.calls.length, 1, 'and a new sign-in is possible');

  const started = async (id: string, use: 'main' | 'own') => {
    await s.p.chooseSettings!(accB, use);
    assert.deepEqual([s.cli().ready, await s.move(id)], [true, { state: 'running', detail: null }]);
    return s.launcher.calls.at(-1)!.spec!.args;
  };
  const args = await started('tr_2', 'own');
  assert.deepEqual([args.slice(0, 2), args.filter((a) => a === '--settings').length], [['--settings', '{"cleanupPeriodDays":365}'], 1], 'the account itself says nothing about a period: 30 days');
  assert.deepEqual(await started('tr_3', 'main'), args.slice(2), 'the main settings say it themselves');
});

test('own lines in the CLAUDE.md of the account: the user is asked, and a conversation goes there all the same', async (t) => {
  const s = await provider(t);
  fs.appendFileSync(s.file('CLAUDE.md'), '- mine\n');
  await s.p.refresh(accB);
  assert.deepEqual([s.account().seatSettings, s.cli().ready], [{ state: 'changed', files: ['CLAUDE.md'] }, true]);
  assert.deepEqual(await s.move('tr_1'), { state: 'running', detail: null });
  fs.writeFileSync(s.file('CLAUDE.md'), '- mine\n');
  await s.p.refresh(accB);
  assert.deepEqual([s.cli().ready, s.cli().detail, await s.move('tr_2')], [false, 'surface.cli_settings_choice', { state: 'failed', detail: 'surface.cli_settings_choice' }]);
});

test('a mistake in the settings that count for the account: no conversation goes there until it is corrected, and there is nothing to choose; everything else goes on', async (t) => {
  for (const copied of [false, true]) {
    if (copied) noLinks(t);
    const s = await provider(t);
    const main = path.join(s.fx.homeClaudeDir, 'settings.json');
    const save = (file: string, text: string) => { fs.unlinkSync(file); fs.writeFileSync(file, text); };
    const good = '{"permissions":{"deny":["Bash(rm:*)"]}}';
    save(main, good.replace(']', ',]'));
    s.started.length = 0;
    s.clock.now += 11 * 60_000;
    await s.p.refresh(accB);
    assert.deepEqual([s.account().seatSettings, s.account().seat.connected, s.cli().ready, s.cli().detail], [undefined, true, false, 'surface.cli_settings_broken']);
    assert.deepEqual(await s.move('tr_1'), { state: 'failed', detail: 'surface.cli_settings_broken' });
    assert.ok(s.started.some((a) => a.includes('auth')), 'the background checks go on');
    await s.p.connectSeat(accB);
    assert.equal(s.launcher.calls.length, 1, 'and a new sign-in is possible');

    save(main, good);
    await s.p.refresh(accB);
    assert.deepEqual([s.account().seatSettings, s.cli().ready, await s.move('tr_2')], [undefined, true, { state: 'running', detail: null }]);

    // the file that the account has of its own, once the user has chosen it
    save(s.file('settings.json'), '{ broken');
    await s.p.refresh(accB);
    assert.equal(s.cli().detail, 'surface.cli_settings_choice');
    await s.p.chooseSettings!(accB, 'own');
    assert.deepEqual([s.account().seatSettings?.state, s.cli().detail, await s.move('tr_3')], ['own', 'surface.cli_settings_broken', { state: 'failed', detail: 'surface.cli_settings_broken' }]);
    // a main file with a mistake holds up only the accounts that have it
    save(s.file('settings.json'), good);
    save(main, '{ broken');
    await s.p.chooseSettings!(accB, 'own');
    assert.deepEqual([s.cli().ready, await s.move('tr_4')], [true, { state: 'running', detail: null }]);
    assert.equal(s.launcher.calls.length, 3);
  }
});

test('what the folder of the conversation says about the period is read before the last checks: nothing waits between them and the start', async (t) => {
  const s = await provider(t);
  assert.deepEqual(await s.move('tr_1'), { state: 'running', detail: null });
  const cwd = s.launcher.calls[0].spec!.cwd!;
  const nowhere = path.join(cwd, 'gone');
  const { readFile } = fs.promises;
  let asked = 0;
  let go = (): void => {};
  const held = new Promise<void>((r) => { go = r; });
  t.mock.method(fs.promises, 'readFile', async (p: string, ...more: []) => {
    if (![cwd, nowhere].includes(path.dirname(path.dirname(p)))) return readFile(p, ...more);
    asked++;
    await held;
    throw new Error('ENOENT');
  });
  // a folder that is not there is not asked
  assert.deepEqual([await s.move('tr_2', nowhere), asked], [{ state: 'failed', detail: 'transfer.no_cwd' }, 0]);
  const before = s.checked();
  const moving = s.move('tr_3');
  for (let i = 0; i < 100 && asked < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual([asked, s.checked()], [2, before], 'its two settings files, and only then the check of the program');
  const gone = s.p.disconnectAccount!(accB); // the user disconnects the account meanwhile
  go();
  assert.deepEqual(await moving, { state: 'failed', detail: 'surface.no_seat' });
  await gone;
  assert.deepEqual([s.launcher.calls.length, fs.existsSync(s.seat), s.checked() > before], [1, false, true]);
});

test('the main settings were deleted: no conversation goes to the account until the user has answered', async (t) => {
  const s = await provider(t);
  assert.deepEqual([s.cli().ready, s.account().seatSettings], [true, undefined]);
  fs.unlinkSync(path.join(s.fx.homeClaudeDir, 'settings.json'));
  await s.p.refresh(accB);
  assert.deepEqual([s.account().seatSettings, s.cli().ready, s.cli().detail], [{ state: 'behind', files: ['settings.json'] }, false, 'surface.cli_settings_choice']);
  assert.deepEqual(await s.move('tr_1'), { state: 'failed', detail: 'surface.cli_settings_choice' });
  await s.p.chooseSettings!(accB, 'main');
  assert.deepEqual([s.account().seatSettings, s.cli().ready, fs.existsSync(s.file('settings.json'))], [undefined, true, false]);
  assert.deepEqual(await s.move('tr_2'), { state: 'running', detail: null });
});

test('while the sign-in of the account is being deleted, nothing is put in its folder again', async (t) => {
  const s = await provider(t);
  const unlink = fs.unlinkSync;
  let tries = 0;
  // a program that is just closing still holds one file: the removal waits a moment and tries again
  t.mock.method(fs, 'unlinkSync', (p: fs.PathLike) => {
    if (path.basename(String(p)) === 'signed-in.marker' && ++tries === 1) windowsSays('EBUSY')();
    unlink(p);
  });
  const gone = s.p.disconnectAccount!(accB);
  for (let i = 0; i < 100 && !tries; i++) await new Promise((r) => setTimeout(r, 10));
  await s.p.refresh(); // meanwhile the app looks at its accounts
  assert.deepEqual([tries, fs.readdirSync(s.seat)], [1, ['signed-in.marker']]);
  assert.equal(await gone, null);
  assert.deepEqual([fs.existsSync(s.seat), s.account().seatSettings, s.cli().detail], [false, undefined, 'surface.no_seat']);
});

test('a dry run puts nothing there: it asks nothing, and nothing runs on the account', async (t) => {
  const s = await provider(t, () => {}, { SHIFT_DRY_RUN: '1' });
  assert.deepEqual([fs.existsSync(s.file('settings.json')), s.account().seatSettings, s.started], [false, undefined, []]);
});
