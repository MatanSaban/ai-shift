import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProbeResult, ProbeRunner } from '../../../src/engine/claude/probe.ts';
import { ensureSharedBrain, seatDirFor, parseAuthStatus, planLabel, verifySeat, LINK_DIRS, NEVER_LINK } from '../../../src/engine/claude/seats.ts';
import { chooseSettings, KEEP_BACKUP_MS } from '../../../src/engine/claude/seatSettings.ts';
import { tempDir } from '../core/tmp.ts';

/** The id of a file in full. Read as a plain number the last digits get lost, and two files made one after the other can look like one. */
const fileId = (p: string): bigint => fs.statSync(p, { bigint: true }).ino;

/** the shared folders that `fakeHome` does not have */
const MISSING = ['rules', 'agent-memory', 'workflows', 'output-styles'];

function fakeHome(): { root: string; home: string; seat: string } {
  const root = tempDir('shift-seat-');
  const home = path.join(root, 'home', '.claude');
  for (const d of ['projects', 'agents', 'skills', 'hooks', 'commands', 'plugins', 'sessions']) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.writeFileSync(path.join(home, 'projects', 'marker.txt'), 'p');
  fs.writeFileSync(path.join(home, 'settings.json'), '{"a":1}');
  fs.writeFileSync(path.join(home, 'CLAUDE.md'), '# rules');
  fs.writeFileSync(path.join(home, '.credentials.json'), 'never');
  fs.writeFileSync(path.join(home, '.claude.json'), '{}');
  const seat = seatDirFor(path.join(root, 'shift'), 'bbbbbbbb-1111-4111-8111-000000000002');
  return { root, home, seat };
}

test('what a seat shares with the user: exactly these folders, each named in README.md with what stays with the account', () => {
  assert.deepEqual(LINK_DIRS, ['projects', 'agents', 'skills', 'hooks', 'rules', 'commands', 'plugins', 'agent-memory', 'workflows', 'output-styles']);
  const readme = fs.readFileSync(path.join(import.meta.dirname, '../../../README.md'), 'utf8');
  for (const name of [...LINK_DIRS, 'themes', 'keybindings.json']) assert.ok(readme.includes(`\`${name}\``), name);
});

test('seat dir name uses the 8-char account id inside <dataDir>\\seats', () => {
  assert.equal(seatDirFor('C:\\d', 'BBBBBBBB-1111-4111-8111-000000000002'), path.join('C:\\d', 'seats', 'claude-bbbbbbbb'));
});

test('shared settings: junctions for folders, hard links for files, never sessions / credentials / .claude.json', () => {
  const { home, seat } = fakeHome();
  const before = fs.readdirSync(home).sort();
  const rep = ensureSharedBrain(seat, home, 1);
  assert.equal(rep.ok, true, JSON.stringify(rep));
  assert.deepEqual([rep.made, rep.skipped], [MISSING, []], 'the folders that are missing there are made');
  for (const d of LINK_DIRS) {
    assert.ok(fs.lstatSync(path.join(seat, d)).isSymbolicLink(), `${d} is a junction`);
  }
  assert.equal(fs.readFileSync(path.join(seat, 'projects', 'marker.txt'), 'utf8'), 'p', 'the junction shows the home folder');
  assert.equal(fileId(path.join(seat, 'settings.json')), fileId(path.join(home, 'settings.json')), 'hard link');
  for (const n of NEVER_LINK) assert.equal(fs.existsSync(path.join(seat, n)), false, `${n} not linked`);
  assert.deepEqual(fs.readdirSync(home).sort(), [...before, ...MISSING].sort(), 'nothing else written into the home dir');
  for (const d of MISSING) assert.deepEqual(fs.readdirSync(path.join(home, d)), []);
  // idempotent
  const again = ensureSharedBrain(seat, home, 2);
  assert.deepEqual([again.made, again.created, again.fixed, again.conflicts], [[], [], [], []]);
});

test('no Claude folder yet (a user who never opened Claude Code): the folders the links need are made, empty, and conversations land there', () => {
  const root = tempDir('shift-seat-new-');
  const home = path.join(root, 'home', '.claude');
  const seat = seatDirFor(path.join(root, 'shift'), 'bbbbbbbb-1111-4111-8111-000000000002');
  fs.mkdirSync(path.join(root, 'home'));
  const dry = ensureSharedBrain(seat, home, 1, 'none');
  assert.deepEqual([dry.made, dry.conflicts, fs.existsSync(home)], [[], ['projects'], false], 'a dry run makes nothing');
  const rep = ensureSharedBrain(seat, home, 1);
  assert.deepEqual([rep.made, rep.created, rep.conflicts, rep.skipped], [LINK_DIRS, LINK_DIRS, [], ['settings.json', 'CLAUDE.md']]);
  assert.deepEqual(fs.readdirSync(home, { recursive: true }).sort(), [...LINK_DIRS].sort(), 'empty folders, no file');
  // what the CLI does in a session of this seat
  fs.mkdirSync(path.join(seat, 'projects', 'C--work'));
  fs.writeFileSync(path.join(seat, 'projects', 'C--work', 'talk.jsonl'), 'a conversation');
  assert.equal(fs.readFileSync(path.join(home, 'projects', 'C--work', 'talk.jsonl'), 'utf8'), 'a conversation');
  // the user deletes the folder: the next check makes it again, so the link leads somewhere
  fs.rmSync(path.join(home, 'projects'), { recursive: true });
  assert.deepEqual(ensureSharedBrain(seat, home, 2).made, ['projects']);
  assert.deepEqual(fs.readdirSync(path.join(seat, 'projects')), []);
});

test('the start and the checks (`inside`) make a shared folder again, never the Claude folder itself', () => {
  const { home, seat } = fakeHome();
  assert.deepEqual(ensureSharedBrain(seat, home, 1, 'inside').made, MISSING);
  fs.renameSync(home, `${home}-away`);
  const rep = ensureSharedBrain(seat, home, 2, 'inside');
  assert.deepEqual([rep.ok, rep.made, rep.created, rep.fixed, fs.existsSync(home)], [false, [], [], [], false]);
  assert.deepEqual(LINK_DIRS.filter((d) => !fs.lstatSync(path.join(seat, d)).isSymbolicLink()), [], 'the links wait for it');
  assert.deepEqual(ensureSharedBrain(seat, home, 3).made, LINK_DIRS, 'a sign-in, or a conversation that moves here');
});

test('something else in the place of `projects` (a file, a link that leads nowhere) is not replaced: a conflict', () => {
  for (const put of [(p: string) => fs.writeFileSync(p, 'a file'), (p: string) => fs.symlinkSync(path.join(p, '..', '..', 'gone'), p, 'junction')]) {
    const { home, seat } = fakeHome();
    fs.rmSync(path.join(home, 'projects'), { recursive: true });
    put(path.join(home, 'projects'));
    const was = fs.lstatSync(path.join(home, 'projects'));
    const rep = ensureSharedBrain(seat, home, 1);
    assert.deepEqual([rep.ok, rep.conflicts, rep.made], [false, ['projects'], MISSING]);
    assert.deepEqual(fs.lstatSync(path.join(home, 'projects')), was, 'still what it was');
    assert.equal(fs.existsSync(path.join(seat, 'projects')), false);
  }
});

test('re-verification of the shared settings repairs a detached settings.json and a wrong junction', () => {
  const { root, home, seat } = fakeHome();
  ensureSharedBrain(seat, home, 1);
  // Claude saves settings.json by replacing the file: the old hard link detaches
  const tmpFile = path.join(home, 'settings.json.tmp');
  fs.writeFileSync(tmpFile, '{"a":2}');
  fs.renameSync(tmpFile, path.join(home, 'settings.json'));
  assert.notEqual(fileId(path.join(seat, 'settings.json')), fileId(path.join(home, 'settings.json')));
  // a junction pointing somewhere else
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  fs.unlinkSync(path.join(seat, 'agents'));
  fs.symlinkSync(other, path.join(seat, 'agents'), 'junction');
  const rep = ensureSharedBrain(seat, home, 5);
  assert.deepEqual(rep.fixed.sort(), ['agents', 'settings.json']);
  assert.equal(fs.readFileSync(path.join(seat, 'settings.json'), 'utf8'), '{"a":2}');
  assert.deepEqual(fs.readdirSync(seat).filter((n) => /\.(bak|tmp)$/.test(n)), [], 'no old copy of the settings stays');
  assert.equal(path.resolve(fs.readlinkSync(path.join(seat, 'agents'))).toLowerCase(), path.join(home, 'agents').toLowerCase());
});

test('the 3 newest backups per file stay, no other file is ever deleted', () => {
  const { home, seat } = fakeHome();
  ensureSharedBrain(seat, home, 1);
  const others = [
    'CLAUDE.md.ai-shift-test-.bak', 'CLAUDE.md.ai-shift-test-1x.bak', 'CLAUDE.md.ai-shift-test-1.bak.txt', 'CLAUDE.md.ai-shift-test-1.BAK', 'my-CLAUDE.md.ai-shift-test-1.bak',
    'CLAUDExmd.ai-shift-test-1.bak', 'CLAUDE.md.other-1.bak', 'CLAUDE.md.bak', 'settings.local.json.ai-shift-test-1.bak', '.credentials.json.ai-shift-test-1.bak', 'notes.txt',
  ];
  for (const n of others) fs.writeFileSync(path.join(seat, n), n);
  fs.mkdirSync(path.join(seat, 'CLAUDE.md.ai-shift-test-2.bak')); // a folder with a backup's name
  fs.mkdirSync(path.join(seat, 'sub'));
  fs.writeFileSync(path.join(seat, 'sub', 'CLAUDE.md.ai-shift-test-1.bak'), 'nested');
  fs.writeFileSync(path.join(seat, 'agents', 'CLAUDE.md.ai-shift-test-1.bak'), 'behind a junction');
  const before = fs.readdirSync(seat);
  // saved in a session of this account, and the user wants the main ones back
  const save = (name: string, text: string) => {
    fs.writeFileSync(path.join(seat, `${name}.new`), text);
    fs.renameSync(path.join(seat, `${name}.new`), path.join(seat, name));
  };
  save('settings.json', '{"a":2}');
  for (const at of [8, 9, 10, 11, 100]) { // by number, not by text: "100" < "8"
    save('CLAUDE.md', `# rules before ${at}`);
    chooseSettings(seat, home, 'main', at);
    assert.deepEqual(ensureSharedBrain(seat, home, at).conflicts, []);
  }
  const backups = () => fs.readdirSync(seat).filter((n) => !before.includes(n)).sort();
  assert.deepEqual(backups(), ['CLAUDE.md.ai-shift-test-10.bak', 'CLAUDE.md.ai-shift-test-100.bak', 'CLAUDE.md.ai-shift-test-11.bak', 'settings.json.ai-shift-test-8.bak'], 'counted per file');
  assert.equal(fs.readFileSync(path.join(seat, 'CLAUDE.md.ai-shift-test-100.bak'), 'utf8'), '# rules before 100');
  ensureSharedBrain(seat, home, 10 + KEEP_BACKUP_MS);
  assert.deepEqual(backups(), ['CLAUDE.md.ai-shift-test-10.bak', 'CLAUDE.md.ai-shift-test-100.bak', 'CLAUDE.md.ai-shift-test-11.bak'], 'after 30 days they go too');
  ensureSharedBrain(seat, home, 101 + KEEP_BACKUP_MS);
  assert.deepEqual(backups(), []);
  assert.deepEqual(before.filter((n) => !fs.existsSync(path.join(seat, n))), [], 'everything else is still there');
  assert.equal(fs.readFileSync(path.join(seat, 'sub', 'CLAUDE.md.ai-shift-test-1.bak'), 'utf8'), 'nested');
  assert.equal(fs.readFileSync(path.join(home, 'agents', 'CLAUDE.md.ai-shift-test-1.bak'), 'utf8'), 'behind a junction');
});

test('sharing the settings leaves a real non-empty folder alone (conflict) and refuses overlapping dirs', () => {
  const { home, seat } = fakeHome();
  fs.mkdirSync(path.join(seat, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(seat, 'projects', 'own.txt'), 'mine');
  const rep = ensureSharedBrain(seat, home, 1);
  assert.equal(rep.ok, false);
  assert.deepEqual(rep.conflicts, ['projects']);
  assert.equal(fs.readFileSync(path.join(seat, 'projects', 'own.txt'), 'utf8'), 'mine');
  const bad = ensureSharedBrain(path.join(home, 'seat-inside-home'), home, 1);
  assert.deepEqual(bad.conflicts, ['seat_dir_overlaps_home']);
  assert.equal(fs.existsSync(path.join(home, 'seat-inside-home')), false);
});

test('the sign-in check: one that did not run or took too long is no answer, one without a usable answer is a failed check', async () => {
  const answers = (r: Partial<ProbeResult>): ProbeRunner => async () => ({ code: null, stdout: '', stderr: '', timedOut: false, ...r });
  const check = (r: Partial<ProbeResult>) => verifySeat(answers(r), 'claude.exe', {}, 'C:\\seat', 5);
  assert.equal(await check({ notRun: true }), 'not_run');
  assert.equal(await verifySeat(async () => { throw new Error('boom'); }, 'claude.exe', {}, 'C:\\seat', 5), 'not_run');
  assert.equal(await check({ timedOut: true }), 'timeout');
  assert.equal(await check({ timedOut: true, stdout: '{"loggedIn":' }), 'timeout');
  assert.partialDeepStrictEqual(await check({}), { loggedIn: false, error: 'seat.auth_status_unreadable' });
  for (const timedOut of [false, true]) assert.partialDeepStrictEqual(await check({ code: 0, stdout: '{"loggedIn":true}', timedOut }), { loggedIn: true, error: null }, 'the whole answer is there');
});

test('auth status parsing keeps no email; plan label', () => {
  const st = parseAuthStatus(JSON.stringify({ loggedIn: true, email: 'x@example.invalid', orgId: 'D0D0D0D0-0000-4000-8000-000000000000', orgName: 'Demo', subscriptionType: 'max', planTier: 'max_20x' }), 5);
  assert.deepEqual(st, { loggedIn: true, orgId8: 'd0d0d0d0', subscriptionType: 'max', planTier: 'max_20x', verifiedAt: 5, error: null });
  assert.ok(!JSON.stringify(st).includes('@'));
  assert.equal(planLabel(st), 'Max 20x');
  assert.equal(parseAuthStatus('not json', 1).error, 'seat.auth_status_unreadable');
  assert.equal(parseAuthStatus('{"loggedIn":false}', 1).loggedIn, false);
  assert.equal(planLabel(parseAuthStatus('{"loggedIn":false}', 1)), null);
});
