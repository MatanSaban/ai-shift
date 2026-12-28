// scripts/check-clean.mjs, run in a small tree of its own: what it has to find and what may stay.
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from '../engine/core/tmp.ts';
import { ROOT } from '../../scripts/build-env.mjs';
import { brandOf } from '../../src/shared/brand.ts';

let tree = '';
const put = (file, text) => {
  fs.mkdirSync(path.dirname(path.join(tree, file)), { recursive: true });
  fs.writeFileSync(path.join(tree, file), text);
};
const check = (...args) => {
  const env = { ...process.env, SHIFT_FORBIDDEN_LIST: '', SHIFT_DIST: '' };
  const r = spawnSync(process.execPath, ['scripts/check-clean.mjs', ...args], { cwd: tree, env, encoding: 'utf8', windowsHide: true });
  return { code: r.status, out: r.stdout + r.stderr, hits: r.stderr.split(/\r?\n/).filter((l) => l.startsWith('HIT ')).map((l) => l.slice(4)) };
};
/** Written as text, so that this file does not hold what the checker looks for. */
const somebody = ['C:', 'Users', 'somebody', 'notes'].join('\\');
const hour = Date.parse('2030-01-07T10:00:00Z') / 1000;

before(() => {
  tree = tempDir('shift-check-');
  for (const p of ['package.json', '.gitignore', 'scripts/check-clean.mjs', 'scripts/asar.mjs', 'src']) fs.cpSync(path.join(ROOT, p), path.join(tree, p), { recursive: true });
});

test('epochs: whole minutes and hours are found too, because usage limits end there', () => {
  const lines = [
    hour,
    `${hour + 300}_000`, // five minutes later, in ms
    String((hour + 600) * 1000).replace(/\B(?=(\d{3})+$)/g, '_'), // ten minutes later, with `_` between all groups
    hour + 7, // any second
    hour + 100, // a round number of seconds, but no whole minute: demo data may hold it
  ];
  put('test/a.test.ts', lines.map((l) => `const at = ${l};`).join('\n'));
  assert.deepEqual(check().hits, [1, 2, 3, 4].map((n) => `test/a.test.ts:${n}  epoch that could be a real time`));
  put('test/a.test.ts', '');
  assert.equal(check().code, 0);
});

test('only the root folders that git ignores are left out', () => {
  for (const dir of ['dist', 'dist-dev', 'shots', 'node_modules/x']) put(`${dir}/a.txt`, somebody);
  assert.equal(check().code, 0);
  put('dist.old/a.txt', somebody);
  put('docs/dist/a.txt', somebody);
  const r = check();
  assert.equal(r.code, 1);
  assert.deepEqual(r.hits, ['dist.old/a.txt:1  user-folder path', 'docs/dist/a.txt:1  user-folder path']);
  for (const dir of ['dist', 'dist.old', 'docs']) fs.rmSync(path.join(tree, dir), { recursive: true });
});

test('--release: the list, a release build and every packaged app that is there', () => {
  const list = path.join(tempDir('shift-list-'), 'list.txt');
  fs.writeFileSync(list, 'a private string of nobody\n');
  assert.match(check('--release').out, /needs the list/);
  assert.match(check('--release', '--list', list).out, /needs a release build/);
  put('dist/main/main.cjs', 'x');
  assert.match(check('--release', '--list', list).out, /check-clean: OK; tree \d+ files, release output dist 1 files, list of 1 strings/);
  fs.mkdirSync(path.join(tree, 'dist-package', 'release', 'win-unpacked'), { recursive: true });
  const r = check('--release', '--list', list);
  assert.deepEqual([r.code, /no packaged app in dist-package\/release\/win-unpacked/.test(r.out)], [2, true], r.out);
  assert.equal(check().code, 0, 'without --release a package is looked at only when it is named');
});

/** What the app was called before, in every place where its name goes. */
const OLD_NAMES = [
  'Shift', 'Shift Test', 'Shift.exe', 'Shift Test.exe', 'Shift-Setup-0.1.0.exe', 'Shift-Test-Setup-0.1.0.exe', 'Shift.Widget', 'Shift.Widget.Test',
  'D:\\Local\\Shift', 'D:\\Local\\Shift-Test\\logs', 'D:\\Local\\Programs\\shift\\x', 'D:/Local/Programs/shift-test',
  'ClaudeProfile-Shift2', 'ClaudeProfile-ShiftTest3', 'shift-continue.mjs', 'settings.json.shift-1.bak',
];
const NEW_NAMES = ['release', 'test'].flatMap((channel) => {
  const b = brandOf(channel);
  return [
    b.productName, `${b.exeName}.exe`, `${b.installerName}-0.1.0.exe`, b.appId, `ClaudeProfile-${b.claudeProfile}2`, `${b.continuePlugin}.mjs`,
    `D:\\Local\\${b.dataFolder}\\logs\\${b.packageName}-2030-01-07.log`, `D:/Local/Programs/${b.packageName}/x`,
  ];
});

test('the old name: found in every form in the release output, and no name of today is taken for it', () => {
  const lines = (names) => names.map((n) => JSON.stringify({ name: n })).join('\n');
  put('dist/main/main.cjs', lines(OLD_NAMES));
  assert.deepEqual(check('--output-only').hits, OLD_NAMES.map((_n, i) => `dist/main/main.cjs:${i + 1}  old name of the app in the release output`));
  const internal = [`--font-ui: 'Shift UI', "Segoe UI"`, 'e.contextBridge.exposeInMainWorld("shift",n)', 'window.shift.info()', 'on("shift:state",f)', 'a.shift(),b.unshift(c)', 'struct("SHIFT_RECT")'];
  put('dist/main/main.cjs', [lines(NEW_NAMES), ...internal].join('\n'));
  assert.deepEqual(check('--output-only').hits, []);
  put('dist/renderer/Shift.html', '');
  put('dist/renderer/AI-Shift.html', '');
  assert.deepEqual(check('--output-only').hits, ['dist/renderer/Shift.html  old name of the app in the file name']);
  fs.rmSync(path.join(tree, 'dist'), { recursive: true });
});

/** A small app.asar: { path: text }. */
function asar(files) {
  const root = { files: {} };
  const bodies = [];
  let offset = 0;
  for (const [file, text] of Object.entries(files)) {
    const names = file.split('/');
    let dir = root;
    for (const n of names.slice(0, -1)) dir = dir.files[n] ??= { files: {} };
    dir.files[names.at(-1)] = { size: Buffer.byteLength(text), offset: String(offset) };
    offset += Buffer.byteLength(text);
    bodies.push(Buffer.from(text));
  }
  const header = Buffer.from(JSON.stringify(root));
  return Buffer.concat([Buffer.from(Uint32Array.of(4, header.length + 8, header.length + 4, header.length).buffer), header, ...bodies]);
}

test('the old name in a packaged app: in the program file more often than in Electron, in app.asar, and in the installer beside it', () => {
  const electron = 'MZ\0 Shift+CmdOrCtrl Shift_JIS '; // the words Electron has anyway
  const program = (b, before = '') => Buffer.concat([Buffer.from(before), Buffer.from(`ProductName\0${b.productName}\0AppId\0${b.appId}\0`, 'utf16le')]);
  const old = { ...brandOf('test'), productName: 'Shift Test', appId: 'Shift.Widget.Test' };
  put('dist/main/main.cjs', 'x');
  put('node_modules/electron/dist/electron.exe', electron);
  const found = (b, exe, setup, define) => {
    const dir = 'dist-package/test';
    fs.rmSync(path.join(tree, 'dist-package'), { recursive: true, force: true });
    put(`${dir}/win-unpacked/${exe}`, program(b, electron));
    put(`${dir}/win-unpacked/resources/app.asar`, asar({ 'package.json': `{ "productName": "${b.productName}" }`, 'dist/main/main.cjs': 'x' }));
    put(`${dir}/${setup}`, program(b));
    put(`${dir}/installer.generated.nsh`, `; made\r\n!define LOGIN_ITEM "${define}"\r\n`);
    return check('--output-only', '--package', `${dir}/win-unpacked`).hits.filter((h) => h.includes('old name')).map((h) => h.replace(`${dir}/`, ''));
  };
  assert.deepEqual(found(brandOf('test'), 'AI-Shift Test.exe', 'AI-Shift-Test-Setup-0.1.0.exe', 'AI-Shift Test'), []);
  assert.deepEqual(found(old, 'Shift Test.exe', 'Shift-Test-Setup-0.1.0.exe', 'Shift Test').sort(), [
    'Shift-Test-Setup-0.1.0.exe  old name of the app in the file name',
    'Shift-Test-Setup-0.1.0.exe  old name of the app in the installer',
    'installer.generated.nsh:2  old name of the app in the installer script',
    'win-unpacked/Shift Test.exe  old name of the app in the exe',
    'win-unpacked/Shift Test.exe  old name of the app in the file name',
    'win-unpacked/resources/app.asar/package.json:1  old name of the app in the release output',
  ].sort());
  for (const dir of ['dist', 'dist-package', 'node_modules']) fs.rmSync(path.join(tree, dir), { recursive: true });
});
