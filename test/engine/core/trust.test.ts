// Which program files count as Claude / Codex and how they are started (src/engine/trust.ts), and that no
// Windows tool or DLL is ever named without its folder (src/engine/systemTools.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { explorerExe, powershellExe, regExe, system32, windowsDir } from '../../../src/engine/systemTools.ts';
import { checkedLauncher, createTrust, familyOf, insidePackage, NOT_WANTED, VENDORS, windowsAppsDir, type SignedFile } from '../../../src/engine/trust.ts';
import type { LaunchHandle, Launcher, LaunchSpec } from '../../../src/shared/contract.ts';
import { tempDir } from './tmp.ts';

const APPS = 'C:\\Program Files\\WindowsApps';
const CLAUDE = `${APPS}\\Claude_19.1.2.0_x64__${VENDORS.claude.publisherId}\\app\\Claude.exe`;
const CODEX = `${APPS}\\OpenAI.Codex_26.1.2.0_x64__${VENDORS.codex.publisherId}\\app\\resources\\codex.exe`;

test('inside the installed package: the exact package of the vendor, and nothing that only looks like it', () => {
  assert.ok(insidePackage(CLAUDE, 'claude', {}));
  assert.ok(insidePackage(CLAUDE.toUpperCase(), 'claude', {}));
  assert.ok(insidePackage(CODEX, 'codex', {}));
  assert.ok(insidePackage('E:\\Programs\\WindowsApps\\' + CLAUDE.slice(APPS.length + 1), 'claude', { ProgramW6432: 'E:\\Programs' }));
  const id = VENDORS.claude.publisherId;
  const no = [
    CODEX,
    `${APPS}\\Claude_19.1.2.0_x64__aaaaaaaaaaaaa\\app\\Claude.exe`, // another publisher
    `${APPS}\\NotClaude_19.1.2.0_x64__${id}\\app\\Claude.exe`,
    `${APPS}\\Claude.Helper_19.1.2.0_x64__${id}\\app\\Claude.exe`,
    `${APPS}\\Claude_x_x64__${id}\\app\\Claude.exe`,
    `${APPS}\\Claude_19.1.2.0_x64__${id}`, // the folder itself
    `${APPS}\\Claude_19.1.2.0_x64__${id}\\..\\..\\..\\Temp\\claude.exe`,
    `${APPS}\\Claude_19.1.2.0_x64__${id}\\..\\Other_1.0.0.0_x64__zzzzzzzzzzzzz\\x.exe`,
    `${APPS}2\\Claude_19.1.2.0_x64__${id}\\app\\Claude.exe`,
    `D:\\Home\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\Claude_19.1.2.0_x64__${id}\\Claude.exe`, // the user can write here
    `Claude_19.1.2.0_x64__${id}\\app\\Claude.exe`,
    '',
  ];
  for (const p of no) assert.ok(!insidePackage(p, 'claude', {}), p);
  assert.equal(windowsAppsDir({ ProgramW6432: '.\\here' }), APPS, 'a relative variable does not count');
  assert.equal(familyOf('claude'), `Claude_${id}`);
});

/** A reader of signatures that counts what is open; `answer` = the organisation in the signature. */
function reader() {
  const r = {
    asked: [] as string[],
    open: 0,
    answer: (async () => VENDORS.claude.organisation) as () => Promise<string | null>,
    path: (file: string) => file,
    openSigned: async (file: string): Promise<SignedFile> => {
      r.asked.push(file);
      const signer = await r.answer();
      r.open++;
      return { path: r.path(file), signer, close: () => void r.open-- };
    },
  };
  return r;
}
/** Tests run in a folder that may be named through a link: programs are looked at by their real path. */
const realTemp = (name: string): string => fs.realpathSync.native(tempDir(name));

test('elsewhere only a valid signature of the vendor counts; nothing readable means no', async () => {
  const dir = realTemp('shift-trust-');
  const exe = path.join(dir, 'claude.exe');
  fs.writeFileSync(exe, 'v1');
  const r = reader();
  const lines: unknown[] = [];
  const trust = createTrust({ env: {}, openSigned: r.openSigned, log: (...a) => lines.push(a) });

  assert.equal(await trust(exe, 'claude'), true);
  assert.equal(await trust(exe, 'claude'), true);
  assert.equal(trust.why!(exe), null);
  assert.equal(r.asked.length, 1, 'an unchanged file is read once');
  assert.equal(await trust(exe, 'codex'), false, 'signed, but by the other vendor');
  assert.equal(trust.why!(exe), 'signature');

  fs.writeFileSync(exe, 'another program');
  r.answer = async () => 'Somebody Else, Inc.';
  assert.equal(await trust(exe, 'claude'), false, 'a swapped file is read again');
  assert.equal(await trust(exe, 'claude'), false);
  assert.equal(lines.length, 2, 'logged once per file and state');

  fs.writeFileSync(exe, 'v3, unsigned');
  r.answer = async () => null;
  assert.equal(await trust(exe, 'claude'), false);
  assert.deepEqual([trust.why!(exe), lines.at(-1)], ['signature', ['warn', 'program not started: no valid signature of the vendor', { vendor: 'claude', file: exe, signer: null }]]);

  fs.writeFileSync(exe, 'v4, the check breaks once');
  r.answer = async () => { throw new Error('busy'); };
  assert.equal(await trust(exe, 'claude'), false);
  assert.equal(await trust(exe, 'claude'), false);
  assert.deepEqual([trust.why!(exe), lines.at(-1)], ['unreadable', ['warn', 'program not started: its file cannot be read right now', { vendor: 'claude', file: exe, error: 'Error: busy' }]], 'a failed check says nothing about the signature');
  assert.equal(lines.length, 4, 'logged once');
  r.answer = async () => VENDORS.claude.organisation;
  assert.equal(await trust(exe, 'claude'), true, 'a failed check is not remembered');
  assert.equal(trust.why!(exe), null);

  const before = r.asked.length;
  assert.equal(await trust('claude.exe', 'claude'), false, 'a bare name is never accepted');
  assert.equal(await trust(path.join(dir, 'missing.exe'), 'claude'), false);
  assert.equal(trust.why!(path.join(dir, 'missing.exe')), null, 'nothing there: nothing refused');
  assert.equal(await trust(dir, 'claude'), false, 'a folder');
  assert.equal(await trust(CLAUDE, 'claude'), true, 'the installed app needs no look at the file');
  assert.equal(r.asked.length, before);
  assert.equal(r.open, 0, 'every file is closed again');
  assert.equal(await createTrust({ env: {} })(exe, 'claude'), false, 'without a signature reader only the installed app counts');
});

test('a signed program counts only in the user folder and the program folders, by its real path', { skip: process.platform !== 'win32' }, async () => {
  const dir = realTemp('shift-place-');
  const r = reader();
  const trust = createTrust({ env: {}, openSigned: r.openSigned });
  const refused = async (file: string, says: string): Promise<void> => {
    assert.equal(await trust(file, 'claude'), false, says);
    assert.equal(trust.why!(file), 'place', says);
    assert.equal(await trust.hold!(file, 'claude'), null, says);
  };
  const outside = explorerExe(process.env); // a real file, in neither of the folders
  await refused(outside, 'outside');
  fs.symlinkSync(path.dirname(outside), path.join(dir, 'link'), 'junction');
  await refused(path.join(dir, 'link', 'explorer.exe'), 'reached through a link that lies in the user folder');
  const exe = path.join(dir, 'claude.exe');
  fs.writeFileSync(exe, 'v1');
  await refused(`\\\\?\\${exe}`, 'a device path');
  await refused(`\\\\localhost\\${exe[0]}$${exe.slice(2)}`, 'a network path');
  assert.deepEqual(r.asked, [], 'none of them was even opened');

  assert.equal(await trust(exe, 'claude'), true, 'the user folder');
  // the program folders: from the environment that main.ts fills in from Windows
  const programs = createTrust({ env: { 'ProgramFiles(x86)': path.dirname(outside) }, openSigned: r.openSigned });
  assert.equal(await programs(outside, 'claude'), true);
  assert.equal(await createTrust({ env: { ProgramFiles: '.\\here', ProgramW6432: '\\\\host\\share' }, openSigned: r.openSigned })(outside, 'claude'), false);
});

test('a start never uses the remembered answer, and the file stays open until it runs', async () => {
  const exe = path.join(realTemp('shift-hold-'), 'claude.exe');
  fs.writeFileSync(exe, 'good');
  const old = fs.statSync(exe);
  const r = reader();
  const trust = createTrust({ env: {}, openSigned: r.openSigned });
  assert.equal(await trust(exe, 'claude'), true);
  const held = await trust.hold!(exe, 'claude');
  assert.equal(held!.file, exe);
  assert.equal(r.open, 1);
  held!.release();
  assert.equal(r.open, 0);
  assert.equal(r.asked.length, 2);

  // overwritten in place, with the size and the time of before: for the display it is the same file
  fs.writeFileSync(exe, 'evil');
  fs.utimesSync(exe, old.atime, old.mtime);
  r.answer = async () => null;
  assert.equal(await trust.hold!(exe, 'claude'), null);
  assert.equal(trust.why!(exe), 'signature');
  assert.equal(r.open, 0, 'refused: closed at once');
  assert.equal(await trust(exe, 'claude'), false, 'the display follows what the start found');

  r.answer = async () => VENDORS.claude.organisation;
  r.path = () => 'C:\\elsewhere\\claude.exe';
  assert.equal(await trust.hold!(exe, 'claude'), null, 'moved between the look at its place and the opening');
  assert.equal(trust.why!(exe), 'unreadable');
  assert.equal(r.open, 0);
  r.path = (f) => f;
  assert.equal((await trust.hold!(CLAUDE, 'claude'))!.file, CLAUDE, 'only Windows can change an installed app');
  assert.equal(r.open, 0);
});

test('a provider starts explorer.exe and the checked program of its vendor, and nothing else', async () => {
  const exe = path.join(realTemp('shift-start-'), 'claude.exe');
  fs.writeFileSync(exe, 'v1');
  const r = reader();
  const started: string[] = [];
  const spec = (file: string): LaunchSpec => ({ kind: 'terminal', file, args: ['a'] });
  const inner: Launcher = {
    async launch(s) {
      started.push(`${path.basename(s.file)} ${r.open}`);
      if (s.args[0] === 'break') throw new Error('no start');
      return {} as LaunchHandle;
    },
    async openExternal(url) { started.push(url); },
    terminalOpenOn: (dir) => dir === 'seat',
  };
  const trust = createTrust({ env: {}, openSigned: r.openSigned });
  const launcher = checkedLauncher(inner, trust, 'claude', {});
  await launcher.launch(spec(exe));
  await launcher.launch(spec(explorerExe({})));
  await assert.rejects(launcher.launch({ ...spec(exe), args: ['break'] }), /no start/);
  assert.equal(r.open, 0, 'let go, also when the start failed');
  r.answer = async () => null;
  for (const file of [exe, regExe({}), powershellExe({}), 'claude.exe', 'C:\\Temp\\explorer.exe']) await assert.rejects(launcher.launch(spec(file)), /^Error: program\.refused$/, file);
  assert.deepEqual(started, ['claude.exe 1', 'explorer.exe 0', 'claude.exe 1'], 'the program is held while it is started');
  await launcher.openExternal('codex://x');
  assert.equal(started.at(-1), 'codex://x');
  assert.deepEqual([launcher.terminalOpenOn!('seat'), launcher.terminalOpenOn!('other')], [true, false]);
});

test('is it still wanted? Asked after the check of the program, right before the start; a no starts nothing and lets the file go', async () => {
  const exe = path.join(realTemp('shift-wanted-'), 'claude.exe');
  fs.writeFileSync(exe, 'v1');
  const r = reader();
  const order: string[] = [];
  r.answer = async () => { order.push('checked'); return VENDORS.claude.organisation; };
  const inner: Launcher = { launch: async () => { order.push('started'); return {} as LaunchHandle; }, openExternal: async () => {} };
  const launcher = checkedLauncher(inner, createTrust({ env: {}, openSigned: r.openSigned }), 'claude', {});
  const start = (file: string, wanted: boolean): Promise<LaunchHandle> => launcher.launch({ kind: 'terminal', file, args: [] }, () => { order.push('asked'); return wanted; });
  await start(exe, true);
  await start(explorerExe({}), true);
  assert.deepEqual(order.splice(0), ['checked', 'asked', 'started', 'asked', 'started']);
  for (const file of [exe, explorerExe({})]) await assert.rejects(start(file, false), { message: NOT_WANTED });
  assert.deepEqual([order, r.open], [['checked', 'asked', 'asked'], 0]);
});

test('Windows tools: full paths, and a strange SystemRoot is ignored', () => {
  assert.equal(regExe({ SystemRoot: 'D:\\Win' }), 'D:\\Win\\System32\\reg.exe');
  assert.equal(explorerExe({ windir: 'D:\\Win' }), 'D:\\Win\\explorer.exe');
  assert.equal(powershellExe({}), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  for (const SystemRoot of ['', '.', 'Windows', '\\\\host\\share', '%SystemRoot%']) assert.equal(windowsDir({ SystemRoot }), 'C:\\Windows', SystemRoot);
  assert.equal(system32({}, 'user32.dll'), 'C:\\Windows\\System32\\user32.dll');
});

test('no source file names a Windows tool or DLL without its folder', () => {
  const src = path.resolve(import.meta.dirname, '../../../src');
  const bare: string[] = [];
  for (const rel of fs.readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(rel)) continue;
    fs.readFileSync(path.join(src, rel), 'utf8').split('\n').forEach((line, i) => {
      if (/\.load\(\s*['"`]/.test(line)) bare.push(`${rel}:${i + 1}`);
      if (/['"`](reg|explorer|powershell|pwsh|cmd|where|tasklist|taskkill|wscript|rundll32)(\.exe)?['"`]/.test(line) && !rel.endsWith('systemTools.ts')) bare.push(`${rel}:${i + 1}`);
    });
  }
  // kernel32.dll is in every process already: its name alone cannot pick up another file
  assert.deepEqual(bare.map((b) => b.replace(/\\/g, '/').replace(/:\d+$/, '')), ['main/knownFolder.ts']);
});
