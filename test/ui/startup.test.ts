// What the main process decides before and around the start: administrator rights, the data folder from
// Windows instead of the environment, "start with Windows", what a page may ask for, the publisher of a
// program file. The Windows calls here only read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fakeElectron } from './fakeElectron.ts';
import { tempDir } from '../engine/core/tmp.ts';
import { system32, windowsDir } from '../../src/engine/systemTools.ts';
import { windowsAppsDir } from '../../src/engine/trust.ts';
import { elevationOf, readElevation } from '../../src/main/elevation.ts';
import { localAppDataDir, programFilesDir, windowsFolder } from '../../src/main/knownFolder.ts';
import { applyLoginItem, LOGIN_ITEM_NAMES } from '../../src/main/loginItem.ts';
import { HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, registryText, WINDOWS_KEY } from '../../src/main/registry.ts';
import { loadOpenSigned } from '../../src/main/signature.ts';
import { BRAND } from '../../src/shared/brand.ts';

const windows = { skip: process.platform !== 'win32' };

test('administrator rights: refuse what has a normal way to start, warn where there is none', () => {
  assert.equal(elevationOf(1, false), 'normal', 'a standard user');
  assert.equal(elevationOf(3, false), 'normal', 'an administrator account, started with a click');
  assert.equal(elevationOf(2, true), 'raised', 'the same account, "Run as administrator"');
  assert.equal(elevationOf(1, true), 'always', 'UAC off or the built-in Administrator: no other way to start');
  assert.ok(['normal', 'raised', 'always'].includes(readElevation()));
});

test('the data folder, the Windows folder and the program folder do not follow the environment', windows, () => {
  const [local, win, programs, programs32] = [localAppDataDir(), windowsFolder(), programFilesDir(), programFilesDir('ProgramFilesDir (x86)')];
  assert.match(local, /^[a-z]:\\.+\\/i);
  assert.equal(win?.toLowerCase(), windowsDir(process.env).toLowerCase());
  assert.equal(`${programs}\\WindowsApps`.toLowerCase(), windowsAppsDir(process.env).toLowerCase());
  assert.equal(programs32?.toLowerCase(), process.env['ProgramFiles(x86)']?.toLowerCase());
  const names = ['LOCALAPPDATA', 'USERPROFILE', 'APPDATA', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'SystemRoot', 'windir', 'ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)'];
  const was = names.map((n) => process.env[n]);
  try {
    for (const n of names) process.env[n] = 'D:\\elsewhere';
    assert.equal(windowsFolder(), win);
    process.env.SystemRoot = win!; // as src/main/main.ts does first of all
    assert.equal(localAppDataDir(), local);
    assert.equal(programFilesDir(), programs);
    assert.equal(programFilesDir('ProgramFilesDir (x86)'), programs32);
  } finally {
    names.forEach((n, i) => (was[i] === undefined ? delete process.env[n] : (process.env[n] = was[i])));
  }
});

/** Windows' own list of login items (name and command), with Electron's two functions over it. */
function fakeLogin(entries: Record<string, string> = {}, isPackaged = true) {
  const run = new Map(Object.entries(entries));
  const off = new Set<string>(); // switched off in the Task Manager
  const calls: string[] = [];
  const app = {
    isPackaged,
    // as Electron does: only the entries of the program that is asked for
    getLoginItemSettings: ({ path: p }: { path: string }) => ({ launchItems: [...run].filter(([, c]) => c.startsWith(p)).map(([name]) => ({ name, enabled: !off.has(name) })) }),
    setLoginItemSettings(s: { openAtLogin: boolean; name: string; path: string; enabled: boolean }) {
      calls.push(s.name);
      off.delete(s.name);
      if (!s.openAtLogin) return void run.delete(s.name);
      run.set(s.name, s.path);
      if (!s.enabled) off.add(s.name);
    },
  } as unknown as Parameters<typeof applyLoginItem>[0];
  return { run, off, calls, apply: (wanted: boolean, exe: string, read = (name: string): string | null => run.get(name) ?? '') => applyLoginItem(app, wanted, exe, read) };
}

const [NAME_1, NAME_2] = LOGIN_ITEM_NAMES;
const EXE = 'D:\\Home\\demo\\AppData\\Local\\Programs\\ai-shift-test\\AI-Shift Test.exe';

test('start with Windows: one entry for this exe, only while the setting is on, never in a development run', () => {
  const l = fakeLogin();
  assert.equal(l.apply(false, EXE), 'unchanged');
  assert.deepEqual(l.calls, [], 'off on a fresh install: the list is not touched');
  assert.equal(l.apply(true, EXE), 'written');
  assert.deepEqual([...l.run], [[BRAND.loginItem, `"${EXE}"`]], 'in quotes: the path has spaces');
  assert.equal(l.apply(true, EXE.toUpperCase()), 'unchanged');
  l.off.add(NAME_1);
  assert.equal(l.apply(true, EXE), 'unchanged', 'switched off in the Task Manager: stays off');
  assert.equal(l.off.size, 1);
  assert.equal(l.apply(false, EXE), 'removed');
  assert.equal(l.run.size, 0);

  const other = fakeLogin({ 'Another App': `"${EXE}"` });
  assert.equal(other.apply(false, EXE), 'unchanged', 'only an entry with our name is ours');
  const dev = fakeLogin({ [NAME_1]: `"${EXE}"` }, false);
  assert.deepEqual([dev.apply(true, EXE), dev.apply(false, EXE), dev.calls.length], ['not_packaged', 'not_packaged', 0]);
});

test("start with Windows: another program's entry of the same name is neither replaced nor removed", windows, () => {
  const theirs = path.join(tempDir('shift-other-'), 'AI-Shift Test.exe'); // even with the same file name
  fs.writeFileSync(theirs, 'x');
  for (const command of [`"${theirs}" --background`, theirs, '%ProgramFiles%\\Other\\other.exe', 'rundll32 other.dll,Start']) {
    const l = fakeLogin({ [NAME_1]: command });
    assert.equal(l.apply(false, EXE), 'unchanged', command);
    assert.equal(l.apply(true, EXE), 'written');
    assert.deepEqual([...l.run], [[NAME_1, command], [NAME_2, `"${EXE}"`]], 'ours takes the second name');
    assert.equal(l.apply(true, EXE), 'unchanged');
    assert.equal(l.apply(false, EXE), 'removed');
    assert.deepEqual([...l.run], [[NAME_1, command]]);
  }
  const both = fakeLogin({ [NAME_1]: `"${theirs}"`, [NAME_2]: `"${theirs}"` });
  assert.deepEqual([both.apply(true, EXE), both.apply(false, EXE), both.calls.length], ['names_taken', 'unchanged', 0]);
  const mute = fakeLogin();
  assert.deepEqual([mute.apply(true, EXE, () => null), mute.apply(false, EXE, () => null), mute.calls.length], ['names_taken', 'unchanged', 0], 'what Windows does not tell counts as taken');
});

test('start with Windows: the entry of an installation that moved is ours, and "switched off" moves with it', windows, () => {
  const old = path.join(tempDir('shift-moved-'), 'gone', 'AI-Shift Test.exe');
  const moved = fakeLogin({ [NAME_1]: `"${old}"` });
  moved.off.add(NAME_1);
  assert.equal(moved.apply(true, EXE), 'written');
  assert.deepEqual([[...moved.run], [...moved.off]], [[[NAME_1, `"${EXE}"`]], [NAME_1]]);
  const removed = fakeLogin({ [NAME_1]: `"${old}"` });
  assert.equal(removed.apply(false, EXE), 'removed', 'also when the switch is turned off after the move');
  assert.equal(removed.run.size, 0);
  const more = fakeLogin({ [NAME_1]: `"${EXE}" --something` });
  assert.equal(more.apply(true, EXE), 'written');
  assert.deepEqual([...more.run], [[NAME_1, `"${EXE}"`]], 'our exe, but with arguments that AI-Shift never writes');
  const away = fakeLogin({ [NAME_1]: '"Q:\\Portable\\AI-Shift Test.exe"' });
  if (!fs.existsSync('Q:\\')) assert.equal(away.apply(false, EXE), 'unchanged', 'a drive that is not there now: nobody knows whose it is');
});

test('the registry is only read, and says "no such value" apart from "no answer"', windows, () => {
  assert.equal(registryText(HKEY_CURRENT_USER, `${WINDOWS_KEY}\\Run`, 'AI-Shift test: no entry has this name'), '');
  assert.equal(registryText(HKEY_CURRENT_USER, `${WINDOWS_KEY}\\no such key of AI-Shift`, 'x'), '');
  assert.equal(registryText(HKEY_LOCAL_MACHINE, WINDOWS_KEY, 'ProgramFilesDir'), programFilesDir());
});

test('a page gets no permission, no other address, no new window and no menu', async () => {
  const { closeDoors } = await import('../../src/main/guards.ts');
  const e = await fakeElectron();
  closeDoors();
  assert.equal(e.Menu.application, null);

  const asked: Record<string, (...a: any[]) => unknown> = {};
  const session = { on: (ev: string, f: any) => (asked[ev] = f) } as Record<string, unknown>;
  for (const m of ['setPermissionRequestHandler', 'setPermissionCheckHandler', 'setDevicePermissionHandler']) session[m] = (f: any) => (asked[m] = f);
  e.app.handlers['session-created'](session);
  let answer: unknown = null;
  asked.setPermissionRequestHandler(null, 'media', (ok: boolean) => (answer = ok));
  assert.equal(answer, false);
  assert.equal(asked.setPermissionCheckHandler(null, 'clipboard-read'), false);
  assert.equal(asked.setDevicePermissionHandler({}), false);

  let open: (() => { action: string }) | null = null;
  e.app.handlers['web-contents-created'](null, { on: (ev: string, f: any) => (asked[ev] = f), setWindowOpenHandler: (f: any) => (open = f) });
  assert.deepEqual(open!(), { action: 'deny' });
  for (const ev of ['will-navigate', 'will-redirect', 'will-frame-navigate', 'will-attach-webview', 'will-download']) {
    let stopped = false;
    asked[ev]({ preventDefault: () => (stopped = true) });
    assert.ok(stopped, ev);
  }
});

test('the address of the page answers for the files of the page and for nothing else', async () => {
  const { claimPageAddress, PAGE_URL, servePage } = await import('../../src/main/page.ts');
  const { protocol } = await fakeElectron();
  claimPageAddress();
  assert.deepEqual(protocol.schemes.map((s) => `${s.scheme}:`), [new URL(PAGE_URL).protocol]);

  const dist = tempDir('shift-page-');
  const dir = path.join(dist, 'renderer');
  fs.mkdirSync(path.join(dir, 'assets', 'deeper'), { recursive: true });
  for (const f of ['index.html', 'other.html', 'assets/index-B1c.js', 'assets/index-D3e.css', 'assets/Font-F5.woff2', 'assets/logo-A1b.png', 'assets/picture-C2d.jpg', 'assets/deeper/x.js', '../main.cjs']) fs.writeFileSync(path.join(dir, f), f);
  servePage(dir);
  const get = async (url: string) => {
    const r = await protocol.answer({ url });
    return r.type === 'error' ? 'refused' : `${r.status} ${r.headers.get('content-type')} ${await r.text()}`;
  };
  const at = (p: string) => new URL(p, PAGE_URL).href;
  assert.equal(await get(PAGE_URL), '200 text/html index.html');
  assert.equal(await get(at('assets/index-B1c.js')), '200 text/javascript assets/index-B1c.js');
  assert.equal(await get(at('assets/index-D3e.css')), '200 text/css assets/index-D3e.css');
  assert.equal(await get(at('assets/Font-F5.woff2')), '200 application/octet-stream assets/Font-F5.woff2');
  assert.equal(await get(at('assets/logo-A1b.png')), '200 image/png assets/logo-A1b.png');
  assert.equal(await get(at('assets/picture-C2d.jpg')), '200 image/jpeg assets/picture-C2d.jpg');
  const no = ['/', 'other.html', 'assets/', 'assets/deeper/x.js', 'assets/..', '../main.cjs', '..%2fmain.cjs', 'assets/..%5c..%5cmain.cjs', 'assets/.%2e/other.html', '/C:/Windows/win.ini', 'assets/index-B1c.js:stream'];
  for (const p of no) assert.equal(await get(at(p)), 'refused', p);
  assert.equal(await get(PAGE_URL.replace('widget', 'elsewhere')), 'refused');
  await assert.rejects(get(at('assets/none.js')), /ENOENT/, 'a missing file is an error, so the start is tried again');
});

test('the publisher of a program comes from a valid signature only', windows, async () => {
  const openSigned = loadOpenSigned(() => {})!;
  assert.ok(openSigned);
  const signerOf = async (file: string): Promise<string | null> => {
    const f = await openSigned(file);
    f.close();
    return f.signer;
  };
  const real = path.win32.join(windowsDir(process.env), 'explorer.exe');
  assert.equal(await signerOf(real), 'Microsoft Corporation');

  const dir = fs.realpathSync.native(tempDir('shift-sign-'));
  const copy = path.join(dir, 'copy.exe');
  fs.copyFileSync(real, copy);
  assert.equal(await signerOf(copy), 'Microsoft Corporation', 'the signature belongs to the content, not to the place');
  const fd = fs.openSync(copy, 'r+');
  const byte = Buffer.alloc(1);
  fs.readSync(fd, byte, 0, 1, 0x1000);
  byte[0] ^= 0xff;
  fs.writeSync(fd, byte, 0, 1, 0x1000);
  fs.closeSync(fd);
  assert.equal(await signerOf(copy), null, 'one changed byte');

  fs.writeFileSync(path.join(dir, 'plain.exe'), 'not a program');
  assert.equal(await signerOf(path.join(dir, 'plain.exe')), null);
  await assert.rejects(signerOf(path.join(dir, 'missing.exe')), /cannot be opened/);
  await assert.rejects(signerOf(system32(process.env, 'nothing-here.exe')), /cannot be opened/);
});

test('a program file that is held can be started, but not changed, replaced, renamed or deleted', windows, async () => {
  const openSigned = loadOpenSigned(() => {})!;
  const dir = fs.realpathSync.native(tempDir('shift-held-'));
  const exe = path.join(dir, 'sub', 'whoami.exe');
  const other = path.join(dir, 'other.exe');
  fs.mkdirSync(path.dirname(exe));
  for (const f of [exe, other]) fs.copyFileSync(system32(process.env, 'whoami.exe'), f);
  fs.symlinkSync(path.dirname(exe), path.join(dir, 'link'), 'junction');
  const attempts: Record<string, () => void> = {
    write: () => fs.closeSync(fs.openSync(exe, 'r+')),
    truncate: () => fs.writeFileSync(exe, 'x'),
    replace: () => fs.renameSync(other, exe),
    rename: () => fs.renameSync(exe, `${exe}.old`),
    delete: () => fs.unlinkSync(exe),
    'rename its folder': () => fs.renameSync(path.dirname(exe), path.join(dir, 'sub2')),
  };
  const held = await openSigned(path.join(dir, 'link', 'whoami.exe'));
  try {
    assert.equal(held.path.toLowerCase(), exe.toLowerCase(), 'the real place of the open file');
    for (const [name, attempt] of Object.entries(attempts)) assert.throws(attempt, /EBUSY|EPERM|EACCES/, name);
    assert.match(execFileSync(exe, { encoding: 'utf8', windowsHide: true }), /\S/, 'it runs all the same');
  } finally {
    held.close();
    held.close(); // twice does no harm
  }
  attempts.write();
  attempts.delete();
  // somebody has it open for writing: that is no moment to start it
  const fd = fs.openSync(other, 'r+');
  await assert.rejects(openSigned(other), /cannot be opened \(error 32\)/);
  fs.closeSync(fd);
});
