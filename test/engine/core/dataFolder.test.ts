// Ownership and removal of the data folder, with REAL junctions and hard links to "precious" scratch
// folders: whatever is removed, not one precious file may change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { claimDataDir, firstTime, foreignNames, OWNER_FILE, ownsDataDir, RemovalRefused, removeDataFolder, removeSeatFolder, seatFolder } from '../../../src/engine/dataFolder.ts';
import { openLedger, RECORD_FILE } from '../../../src/engine/claude/autoContinue/ledger.ts';
import { ensureSharedBrain, LINK_DIRS, seatDirFor } from '../../../src/engine/claude/seats.ts';
import { BAD_SUFFIX, setAside } from '../../../src/engine/settingsFile.ts';
import { BRAND, brandOf } from '../../../src/shared/brand.ts';
import { tempDir } from './tmp.ts';

const ACC = 'bbbbbbbb-1111-4111-8111-000000000002';
const ACC_2 = 'cccccccc-1111-4111-8111-000000000003';

function write(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** Every entry below `dir`: kind, size, content hash, time and the read-only bit. */
function listing(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => path.join(e.parentPath, e.name))
    .sort()
    .map((p) => {
      const st = fs.lstatSync(p);
      const rel = path.relative(dir, p);
      if (!st.isFile()) return `${rel} dir`;
      return `${rel} ${st.size} ${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 16)} ${st.mtimeMs} ${(st.mode & 0o200) === 0 ? 'ro' : 'rw'}`;
    });
}

/** A user folder with a full ~/.claude, a second precious folder, and a data folder of AI-Shift with two linked seats. */
function machine() {
  const root = tempDir('shift-remove-');
  const precious = path.join(root, 'precious');
  const home = path.join(precious, '.claude');
  for (const d of LINK_DIRS) {
    write(path.join(home, d, 'one.txt'), `${d} one`);
    write(path.join(home, d, 'deep', 'er', 'two.txt'), `${d} two`);
  }
  write(path.join(home, 'settings.json'), '{"a":1}');
  write(path.join(home, 'CLAUDE.md'), '# rules');
  write(path.join(home, '.credentials.json'), 'never linked');
  write(path.join(precious, 'documents', 'thesis.txt'), 'years of work');
  const locked = write(path.join(precious, 'documents', 'locked.txt'), 'read-only');
  fs.chmodSync(locked, 0o444);

  const dataDir = path.join(root, 'AI-Shift-Data');
  assert.equal(claimDataDir(dataDir), 'ours');
  for (const f of ['settings.json', 'engine-state.json', 'claude-seats.json', path.join('electron', 'Cache', 'data_0'), path.join('logs', 'a.log'), path.join('cache', 'codex-app.json')]) write(path.join(dataDir, f), f);
  const seat = seatDirFor(dataDir, ACC);
  const seat2 = seatDirFor(dataDir, ACC_2);
  for (const s of [seat, seat2]) {
    assert.deepEqual(ensureSharedBrain(s, home, 1).conflicts, []);
    write(path.join(s, '.credentials.json'), 'the sign-in of this seat');
    write(path.join(s, 'sessions', 'x', 'y.json'), '{}');
  }
  // more links than AI-Shift itself makes, further down
  fs.symlinkSync(path.join(precious, 'documents'), path.join(seat, 'sessions', 'x', 'elsewhere'), 'junction');
  fs.linkSync(path.join(precious, 'documents', 'thesis.txt'), path.join(seat, 'sessions', 'x', 'thesis.txt'));
  fs.linkSync(locked, path.join(seat, 'sessions', 'locked.txt'));
  fs.symlinkSync(path.join(root, 'nowhere'), path.join(seat, 'broken'), 'junction');
  fs.symlinkSync(precious, path.join(dataDir, 'cache', 'all-of-it'), 'junction');
  return { root, precious, home, dataDir, seat, seat2, before: listing(precious) };
}

const LINKS_PER_SEAT = LINK_DIRS.length + 1; // settings.json (CLAUDE.md is a file of the seat: one line)
const GONE = { ok: true, links: 0, files: 0, left: [], conversations: [], foreign: [] };
const onWindows = { skip: process.platform !== 'win32' };
const kernel32 = () => createRequire(import.meta.url)('koffi').load('kernel32.dll');

/**
 * The same folder, reached through the name of its volume instead of the drive letter. A junction to such a path is
 * the nearest thing to a mounted volume that needs no administrator: `lstat` calls both a plain folder.
 */
function byVolumeName(dir: string): string {
  const drive = path.parse(dir).root;
  const name = Buffer.alloc(100);
  assert.ok(kernel32().func('bool __stdcall GetVolumeNameForVolumeMountPointW(str16 root, _Out_ uint8_t* name, uint32 chars)')(drive, name, 50));
  return path.join(name.toString('utf16le').split('\0')[0], dir.slice(drive.length));
}

/** Windows gives no real path for what is behind a mounted volume without a drive letter. */
function noRealPath(t: { mock: { method: typeof import('node:test').mock.method } }, of: (p: string) => boolean): void {
  const native = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', ((p: string) => {
    if (of(p)) throw Object.assign(new Error('no answer'), { code: 'ENOENT' });
    return native(p);
  }) as typeof native);
}

function refused(f: () => unknown, why: RegExp): void {
  assert.throws(f, (e) => e instanceof RemovalRefused && why.test(e.message));
}

test('seat folder: every junction and hard link goes, no precious file changes, the other seat stays', () => {
  const m = machine();
  const other = listing(m.seat2);
  const r = removeSeatFolder(m.dataDir, path.basename(m.seat));
  assert.deepEqual(r, { ...GONE, links: LINKS_PER_SEAT + 4, files: 4 }, 'the sign-in, a session, CLAUDE.md, and what AI-Shift remembers about the settings');
  assert.equal(fs.existsSync(m.seat), false);
  assert.deepEqual(listing(m.precious), m.before);
  assert.deepEqual(listing(m.seat2), other);
  assert.deepEqual(removeSeatFolder(m.dataDir, path.basename(m.seat)), GONE, 'already gone');
});

test('data folder: everything goes, no precious file changes', () => {
  const m = machine();
  const r = removeDataFolder(m.dataDir);
  assert.deepEqual([r.ok, r.left, r.links, r.conversations, r.foreign], [true, [], 2 * LINKS_PER_SEAT + 5, [], []]);
  assert.equal(fs.existsSync(m.dataDir), false);
  assert.deepEqual(listing(m.precious), m.before);
  assert.deepEqual(removeDataFolder(m.dataDir), GONE, 'already gone');
});

test('data folder: `keep` leaves the named file and the owner file; the second call finishes, with nothing but empty folders', () => {
  const m = machine();
  const lock = path.join('electron', 'lockfile');
  write(path.join(m.dataDir, lock), '');
  const r = removeDataFolder(m.dataDir, { keep: [lock] });
  assert.deepEqual([r.ok, r.left], [true, []]);
  assert.deepEqual(fs.readdirSync(m.dataDir, { recursive: true }).sort(), [OWNER_FILE, 'electron', lock].sort());
  assert.deepEqual(listing(m.precious), m.before);
  // the lock file goes with the lock; another AI-Shift that starts right then keeps what it has written
  fs.unlinkSync(path.join(m.dataDir, lock));
  write(path.join(m.dataDir, 'settings.json'), 'of the new one');
  fs.symlinkSync(m.precious, path.join(m.dataDir, 'cache'), 'junction');
  const busy = removeDataFolder(m.dataDir, { emptyOnly: true });
  assert.deepEqual([busy.ok, busy.links, busy.files, busy.left], [false, 0, 0, ['cache', 'settings.json']]);
  assert.deepEqual(fs.readdirSync(m.dataDir).sort(), ['cache', OWNER_FILE, 'electron', 'settings.json']);
  fs.unlinkSync(path.join(m.dataDir, 'settings.json'));
  fs.unlinkSync(path.join(m.dataDir, 'cache'));
  assert.deepEqual(removeDataFolder(m.dataDir, { emptyOnly: true }), { ...GONE, files: 1 });
  assert.equal(fs.existsSync(m.dataDir), false);
  assert.deepEqual(listing(m.precious), m.before);
});

test('conversations that exist only in a Claude seat stay, untouched and named; everything else goes', () => {
  const m = machine();
  // the seat has a real `projects` folder (no folder of that name could be linked when it was made)
  fs.unlinkSync(path.join(m.seat, 'projects'));
  write(path.join(m.seat, 'projects', 'C--work', 'talk.jsonl'), 'the only copy');
  fs.symlinkSync(m.precious, path.join(m.seat, 'projects', 'a link in it'), 'junction');
  // the other seat has a real one with nothing in it
  fs.unlinkSync(path.join(m.seat2, 'projects'));
  fs.mkdirSync(path.join(m.seat2, 'projects'));
  // Codex conversations are AI-Shift's own: the question before the removal names them
  write(path.join(m.dataDir, 'seats', 'codex', 'sessions', 'a.jsonl'), 'codex');
  write(path.join(m.dataDir, 'seats', 'codex', 'projects', 'b.txt'), 'only a name');
  const kept = listing(path.join(m.seat, 'projects'));
  const stays = path.join('seats', path.basename(m.seat), 'projects');
  const r = removeDataFolder(m.dataDir);
  assert.deepEqual([r.ok, r.left, r.conversations, r.foreign], [true, [], [stays], []]);
  assert.deepEqual(fs.readdirSync(m.dataDir), ['seats'], 'without the owner file');
  assert.deepEqual(fs.readdirSync(path.join(m.dataDir, 'seats')), [path.basename(m.seat)]);
  assert.deepEqual(fs.readdirSync(m.seat), ['projects']);
  assert.deepEqual(listing(path.join(m.seat, 'projects')), kept);
  assert.deepEqual(listing(m.precious), m.before);
  // asked again: the same answer; the next start takes the folder over
  assert.deepEqual(removeDataFolder(m.dataDir), { ...GONE, conversations: [stays] });
  assert.equal(claimDataDir(m.dataDir), 'ours');
  // removing only that account's seat
  assert.deepEqual(removeSeatFolder(m.dataDir, path.basename(m.seat)), { ...GONE, conversations: ['projects'] });
  assert.deepEqual(listing(path.join(m.seat, 'projects')), kept);
});

test('names that are not AI-Shift\'s, directly in the data folder, stay and are named; only AI-Shift\'s own go', () => {
  const m = machine();
  write(path.join(m.dataDir, 'chromium', '135.0.0', 'other.dll'), 'another program');
  write(path.join(m.dataDir, 'continue', 'config.yaml'), 'another program');
  write(path.join(m.dataDir, 'hooks', 'pre-commit'), 'the user');
  write(path.join(m.dataDir, 'unins000.exe'), 'its uninstaller');
  fs.symlinkSync(path.join(m.precious, 'documents'), path.join(m.dataDir, 'their-link'), 'junction');
  const theirs = ['chromium', 'continue', 'hooks', 'their-link', 'unins000.exe'];
  const before = listing(m.dataDir).filter((l) => theirs.some((n) => l.startsWith(n)));
  const r = removeDataFolder(m.dataDir);
  assert.deepEqual([r.ok, r.left, r.foreign, r.conversations], [true, [], theirs, []]);
  assert.deepEqual(listing(m.dataDir), before, 'their files as they were, and nothing else');
  assert.deepEqual(listing(m.precious), m.before);
  assert.equal(claimDataDir(m.dataDir), 'foreign', 'their folder from now on');
  assert.deepEqual(foreignNames(m.dataDir), theirs);
});

test('a settings file that could not be read and was set aside is AI-Shift\'s own: it goes with the data', () => {
  const m = machine();
  const settings = path.join(m.dataDir, 'settings.json');
  assert.equal(setAside(settings), true);
  assert.ok(fs.existsSync(settings + BAD_SUFFIX));
  assert.deepEqual(foreignNames(m.dataDir), []);
  fs.unlinkSync(path.join(m.dataDir, OWNER_FILE));
  assert.equal(ownsDataDir(m.dataDir), true, 'also when the owner file is lost');
  const r = removeDataFolder(m.dataDir);
  assert.deepEqual([r.ok, r.left, r.foreign, fs.existsSync(m.dataDir)], [true, [], [], false]);
});

test('the record of the automatic continue is AI-Shift\'s own, also half written: it goes with the data', () => {
  const m = machine();
  openLedger(m.dataDir).save({ starts: [{ session: ACC, account: ACC_2, at: 0, turn: null }] });
  write(path.join(m.dataDir, `${RECORD_FILE}.1234.0a1b2c3d.tmp`), '{"star');
  assert.equal(fs.readdirSync(m.dataDir).filter((n) => n.startsWith(RECORD_FILE)).length, 2);
  assert.deepEqual(foreignNames(m.dataDir), []);
  const r = removeDataFolder(m.dataDir);
  assert.deepEqual([r.ok, r.left, r.foreign, fs.existsSync(m.dataDir)], [true, [], [], false]);
});

test('refused, with nothing touched: links in place of the folders, foreign folders, wrong names, user folders', () => {
  const m = machine();
  // the data folder is a link
  const link = path.join(m.root, 'link-to-data');
  fs.symlinkSync(m.dataDir, link, 'junction');
  refused(() => removeDataFolder(link), /is a link/);
  // `seats` is a link, a seat is a link, a seat is a file
  const other = path.join(m.root, 'other');
  write(path.join(m.precious, 'codex-s2', 'sign-in.json'), 'x');
  fs.mkdirSync(other);
  fs.symlinkSync(m.precious, path.join(other, 'seats'), 'junction');
  refused(() => removeSeatFolder(other, 'codex-s2'), /seats folder is a link/);
  fs.symlinkSync(m.precious, path.join(m.dataDir, 'seats', 'codex-s3'), 'junction');
  refused(() => removeSeatFolder(m.dataDir, 'codex-s3'), /seat folder is a link/);
  write(path.join(m.dataDir, 'seats', 'codex-s4'), 'x');
  refused(() => removeSeatFolder(m.dataDir, 'codex-s4'), /not a folder/);
  // names that are no seat
  for (const bad of ['', '.', '..', 'codex-s', 'codex-s2x', 'claude-', 'claude-bbbbbbb', `..\\${path.basename(m.seat)}`, 'claude-bbbbbbbb\\projects', 'x/codex', 'Codex']) refused(() => removeSeatFolder(m.dataDir, bad), /not the name/);
  // the same check for whoever only asks for a seat folder
  assert.equal(seatFolder(m.dataDir, path.basename(m.seat)), fs.realpathSync.native(m.seat));
  assert.equal(seatFolder(m.dataDir, 'codex-s9'), null);
  refused(() => seatFolder(m.dataDir, 'codex-s3'), /seat folder is a link/);
  // no owner file, the owner file of the other channel
  refused(() => removeDataFolder(m.precious), /not this app's/);
  refused(() => removeDataFolder(m.dataDir, { app: brandOf('release').appId }), /not this app's/);
  // folders of the user, also with an owner file in them
  for (const dir of [os.homedir(), path.dirname(os.homedir()), path.parse(os.homedir()).root, path.join(os.homedir(), '.claude'), path.join(os.homedir(), '.codex', 'sessions')]) refused(() => removeDataFolder(dir), /user's own|whole drive/);
  refused(() => removeDataFolder('AI-Shift-Data'), /absolute/);
  assert.deepEqual(listing(m.precious).filter((l) => !l.startsWith('codex-s2')), m.before);
  assert.ok(fs.existsSync(path.join(m.seat, 'projects', 'one.txt')) && fs.existsSync(path.join(m.dataDir, 'settings.json')));
});

test('a link that cannot be taken away ends the removal with everything else in place', onWindows, () => {
  const m = machine();
  const k32 = kernel32();
  const open = k32.func('intptr_t __stdcall CreateFileW(str16 name, uint32 access, uint32 share, void* sa, uint32 how, uint32 flags, void* template)');
  const close = k32.func('bool __stdcall CloseHandle(intptr_t h)');
  const held = path.join(m.seat, 'settings.json');
  const h = open(held, 0x80000000, 1 /* FILE_SHARE_READ: nobody may delete it */, null, 3 /* OPEN_EXISTING */, 0, null);
  assert.notEqual(h, -1);
  const r = removeDataFolder(m.dataDir);
  assert.deepEqual([r.ok, r.files, r.left], [false, 0, [path.relative(m.dataDir, held)]]);
  for (const f of [held, path.join(m.seat, '.credentials.json'), path.join(m.dataDir, 'engine-state.json'), path.join(m.dataDir, OWNER_FILE)]) assert.ok(fs.existsSync(f), f);
  assert.deepEqual(listing(m.precious), m.before);
  close(h);
  assert.equal(removeDataFolder(m.dataDir).ok, true, 'the next attempt finishes');
  assert.deepEqual(listing(m.precious), m.before);
});

test('a folder that is really somewhere else (a mounted volume, which lstat calls a folder) is not entered', (t) => {
  const m = machine();
  const volume = path.join(m.dataDir, 'cache', 'volume');
  write(path.join(volume, 'photos.txt'), 'on another disk');
  const native = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', ((p: string) => (p.endsWith('volume') ? 'X:\\' : native(p))) as typeof native);
  const r = removeDataFolder(m.dataDir);
  assert.deepEqual([r.ok, r.files, r.left], [false, 0, [path.join('cache', 'volume')]]);
  assert.equal(fs.readFileSync(path.join(volume, 'photos.txt'), 'utf8'), 'on another disk');
  assert.deepEqual(listing(m.precious), m.before);
});

test('what the listing calls a link is one, whatever `lstat` says: a volume name inside, as a seat, as `seats`, as the data folder', onWindows, (t) => {
  const m = machine();
  const target = byVolumeName(m.precious);
  const inside = path.join(m.dataDir, 'cache', 'mounted');
  fs.symlinkSync(target, inside, 'junction');
  assert.deepEqual([fs.lstatSync(inside).isSymbolicLink(), fs.lstatSync(inside).isDirectory()], [false, true], 'the case this is about');
  fs.symlinkSync(target, path.join(m.dataDir, 'seats', 'codex-s3'), 'junction');
  const other = path.join(m.root, 'other');
  fs.mkdirSync(other);
  fs.symlinkSync(target, path.join(other, 'seats'), 'junction');
  const whole = path.join(m.root, 'whole');
  fs.symlinkSync(byVolumeName(m.dataDir), whole, 'junction');
  noRealPath(t, (p) => p.startsWith(inside) || p.endsWith('codex-s3') || p.startsWith(path.join(other, 'seats')) || p.startsWith(whole));

  refused(() => seatFolder(m.dataDir, 'codex-s3'), /seat folder is a link/);
  refused(() => removeSeatFolder(m.dataDir, 'codex-s3'), /seat folder is a link/);
  refused(() => removeSeatFolder(other, 'codex-s2'), /seats folder is a link/);
  refused(() => removeDataFolder(whole), /data folder is a link/);
  assert.deepEqual(listing(m.precious), m.before);
  const r = removeDataFolder(m.dataDir);
  assert.deepEqual([r.ok, r.left, r.links], [true, [], 2 * LINKS_PER_SEAT + 5 + 2]);
  assert.equal(fs.existsSync(m.dataDir), false);
  assert.deepEqual(listing(m.precious), m.before);
});

/**
 * Junctions to a volume that is not there, as when a drive is unplugged (the name of the volume is made up). `lstat`
 * says "unknown" (ELOOP) about the first and "nothing there" (ENOENT) about the second; the listing calls both a link.
 */
const GONE_VOLUME = { volume: `\\\\?\\Volume{${ACC}}\\`, folder: `\\\\?\\Volume{${ACC}}\\some\\folder` };

test('links to a volume that is not there go like every other link; as a seat or as the data folder they are refused', onWindows, () => {
  const m = machine();
  const codes: unknown[] = [];
  for (const [name, target] of Object.entries(GONE_VOLUME)) {
    for (const dir of [m.seat, path.join(m.seat, 'sessions', 'x'), path.join(m.dataDir, 'cache')]) fs.symlinkSync(target, path.join(dir, name), 'junction');
    try { fs.lstatSync(path.join(m.seat, name)); } catch (e) { codes.push((e as NodeJS.ErrnoException).code); }
    const seat = `codex-s${codes.length + 2}`;
    fs.symlinkSync(target, path.join(m.dataDir, 'seats', seat), 'junction');
    refused(() => seatFolder(m.dataDir, seat), /seat folder is a link/);
    refused(() => removeSeatFolder(m.dataDir, seat), /seat folder is a link/);
    fs.symlinkSync(target, path.join(m.root, name), 'junction');
    refused(() => removeDataFolder(path.join(m.root, name)), /data folder is a link/);
  }
  assert.deepEqual(codes, ['ELOOP', 'ENOENT'], 'the case this is about');
  const one = removeSeatFolder(m.dataDir, path.basename(m.seat));
  assert.deepEqual([one.ok, one.left, one.links, fs.existsSync(m.seat)], [true, [], LINKS_PER_SEAT + 4 + 4, false]);
  const all = removeDataFolder(m.dataDir);
  assert.deepEqual([all.ok, all.left, all.links, fs.existsSync(m.dataDir)], [true, [], LINKS_PER_SEAT + 1 + 2 + 2, false]);
  assert.deepEqual(listing(m.precious), m.before);
});

test("the user's own .claude and .codex are links to a volume that is not there: the seats work, the removals too, and the links stay", onWindows, (t) => {
  for (const target of Object.values(GONE_VOLUME)) {
    const m = machine();
    const user = path.join(m.root, 'user');
    fs.mkdirSync(user);
    const own = ['.claude', '.codex'];
    for (const name of own) fs.symlinkSync(target, path.join(user, name), 'junction');
    t.mock.method(os, 'homedir', () => user);
    t.mock.method(os, 'userInfo', () => ({ homedir: user }) as os.UserInfo<string>);
    assert.equal(seatFolder(m.dataDir, path.basename(m.seat), own.map((name) => path.join(user, name))), fs.realpathSync.native(m.seat));
    assert.equal(removeSeatFolder(m.dataDir, path.basename(m.seat)).ok, true);
    assert.equal(removeDataFolder(m.dataDir).ok, true);
    assert.equal(fs.existsSync(m.dataDir), false);
    for (const name of own) refused(() => removeDataFolder(path.join(user, name, 'x')), /user's own/);
    assert.deepEqual(fs.readdirSync(user).sort(), own);
    assert.deepEqual(listing(m.precious), m.before);
  }
});

test('a link counts as gone when the listing no longer names it, whatever `lstat` says', onWindows, (t) => {
  const m = machine();
  fs.symlinkSync(GONE_VOLUME.folder, path.join(m.seat, 'stays'), 'junction');
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', ((p: string) => { if (!p.endsWith('stays')) unlink(p); }) as typeof unlink);
  const r = removeSeatFolder(m.dataDir, path.basename(m.seat));
  assert.deepEqual([r.ok, r.links, r.files, r.left], [false, LINKS_PER_SEAT + 4, 0, ['stays']]);
  assert.ok(fs.existsSync(path.join(m.seat, '.credentials.json')), 'everything else is still there');
});

test('Windows does not say where a folder really is: refused, with nothing touched', (t) => {
  const m = machine();
  const odd = path.join(m.dataDir, 'cache', 'odd');
  write(path.join(odd, 'x.txt'), 'x');
  const all = listing(m.dataDir);
  noRealPath(t, (p) => p.endsWith('odd'));
  refused(() => removeDataFolder(m.dataDir), /does not say where "odd" really is/);
  noRealPath(t, (p) => p.endsWith(path.basename(m.seat)));
  refused(() => removeSeatFolder(m.dataDir, path.basename(m.seat)), /does not say where/);
  assert.deepEqual(listing(m.dataDir), all);
  assert.deepEqual(listing(m.precious), m.before);
});

test('the same, but only after the links are gone: the removal ends, the rest stays', (t) => {
  const m = machine();
  const native = fs.realpathSync.native;
  let asked = 0; // the seat's `sessions` is asked about once per scan
  t.mock.method(fs.realpathSync, 'native', ((p: string) => {
    if (p.endsWith('sessions') && ++asked > 1) throw Object.assign(new Error('no answer'), { code: 'EPERM' });
    return native(p);
  }) as typeof native);
  const r = removeSeatFolder(m.dataDir, path.basename(m.seat));
  assert.deepEqual([r.ok, r.links, r.files, r.left], [false, LINKS_PER_SEAT + 4, 0, ['sessions']]);
  assert.ok(fs.existsSync(path.join(m.seat, '.credentials.json')));
  assert.deepEqual(listing(m.precious), m.before);
});

test('paths longer than 260 characters are removed too', () => {
  const m = machine();
  const deep = path.join(m.seat, ...Array.from({ length: 12 }, (_, i) => `a-folder-with-a-long-name-${i}`));
  write(path.join(deep, 'x.txt'), 'x');
  fs.symlinkSync(m.precious, path.join(deep, 'elsewhere'), 'junction');
  assert.ok(deep.length > 300);
  assert.equal(removeDataFolder(m.dataDir).ok, true);
  assert.equal(fs.existsSync(m.dataDir), false);
  assert.deepEqual(listing(m.precious), m.before);
});

test('claim: new and empty folders are taken, the folder of another program is not', () => {
  const root = tempDir('shift-claim-');
  const dir = path.join(root, 'a', 'AI-Shift-Data');
  assert.equal(claimDataDir(dir), 'ours');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, OWNER_FILE), 'utf8')), { v: 1, app: BRAND.appId });
  write(path.join(dir, 'notes of the user.txt'), 'x');
  assert.equal(claimDataDir(dir), 'ours', 'the owner file decides');
  assert.equal(claimDataDir(dir, brandOf('release').appId), 'foreign', 'the other channel');
  // the owner file is lost
  fs.unlinkSync(path.join(dir, OWNER_FILE));
  assert.equal(claimDataDir(dir), 'foreign', 'files AI-Shift does not make');
  assert.deepEqual(fs.readdirSync(dir), ['notes of the user.txt'], 'nothing is written into a foreign folder');
  fs.unlinkSync(path.join(dir, 'notes of the user.txt'));
  for (const n of ['settings.json', path.join('logs', 'x.log')]) write(path.join(dir, n), '{}');
  assert.equal(claimDataDir(dir), 'foreign', 'names another program could have too');
  for (const n of ['engine-state.json', 'claude-cli-usage-state.json', 'engine-state.json.1234.0a1b2c3d.tmp']) write(path.join(dir, n), '{}');
  assert.equal(claimDataDir(dir), 'ours', 'the engine state says it is AI-Shift');
});

test('claim: a folder with nothing but seats is AI-Shift\'s own (a terminal wrote its seat again after the data was removed)', () => {
  const dir = path.join(tempDir('shift-claim-'), 'AI-Shift-Data');
  const unowned = (): boolean => { fs.rmSync(path.join(dir, OWNER_FILE), { force: true }); return ownsDataDir(dir); };
  assert.equal(ownsDataDir(dir), false, 'no folder');
  write(path.join(dir, 'seats', `claude-${ACC.slice(0, 8)}`, 'sessions', 'x.json'), '{}');
  write(path.join(dir, 'seats', 'codex-s2', 'log'), 'x');
  assert.equal(unowned(), true);
  assert.equal(claimDataDir(dir), 'ours');
  assert.equal(removeDataFolder(dir).ok, true, 'and it can be removed again');
  // the owner file of the other channel decides, whatever else is there
  write(path.join(dir, 'seats', 'codex', 'log'), 'x');
  write(path.join(dir, OWNER_FILE), JSON.stringify({ v: 1, app: brandOf('release').appId }));
  assert.equal(claimDataDir(dir), 'foreign');
  // a damaged owner file says nothing
  write(path.join(dir, OWNER_FILE), '\0\0\0');
  assert.equal(claimDataDir(dir), 'ours');
  // a name in `seats` that is no seat, or a name beside it that AI-Shift does not make
  write(path.join(dir, 'seats', 'theatre', 'row-1'), 'x');
  assert.equal(unowned(), false);
  fs.rmSync(path.join(dir, 'seats', 'theatre'), { recursive: true });
  write(path.join(dir, 'their.db'), 'x');
  assert.equal(unowned(), false);
  assert.equal(claimDataDir(dir), 'foreign');
});

test('a message shown once stays shown; the owner file is still the owner file', () => {
  const dir = path.join(tempDir('shift-told-'), 'AI-Shift-Data');
  assert.equal(firstTime(dir, 'admin'), false, 'no data folder: nothing to remember it in');
  claimDataDir(dir);
  assert.deepEqual([firstTime(dir, 'admin'), firstTime(dir, 'admin'), firstTime(dir, 'other')], [true, false, true]);
  assert.ok(ownsDataDir(dir));
  assert.equal(claimDataDir(dir), 'ours');
  assert.equal(firstTime(dir, 'admin'), false, 'also after the next start');
});
