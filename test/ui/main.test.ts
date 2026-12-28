import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { contains, pickDisplay, pixelStep, widgetBounds } from '../../src/main/paths.ts';
import { resolveDataDir } from '../../src/engine/util.ts';
import { familyOf } from '../../src/engine/trust.ts';
import { brandOf, CHANNEL } from '../../src/shared/brand.ts';
import { continuePipe } from '../../src/shared/continuePipe.ts';
import { RECORD_FILE } from '../../src/engine/claude/autoContinue/ledger.ts';
import { childEnvironment, createLauncher, describeSpec, quoteArg } from '../../src/main/launcher.ts';
import { linkFamily } from '../../src/main/linkHandler.ts';
import { logFileName } from '../../src/main/log.ts';
import { commandLine, envBlock } from '../../src/main/newConsole.ts';
import { isFullscreenForeground, type ForegroundInfo } from '../../src/main/win32.ts';
import { createMockEngine } from '../../src/mock/mockEngine.ts';
import { ACC_A, ACC_B } from '../../src/mock/scenarios.ts';
import { defaultSettings, mergeSettings } from '../../src/engine/settings.ts';

test('data dir: the folder of the channel in the local app data folder Windows answers; the variables count only without that answer', () => {
  const env = { USERPROFILE: 'D:\\Home\\demo', LOCALAPPDATA: 'D:\\Local' };
  assert.equal(CHANNEL, 'test', 'nothing that was not built for the release channel opens its folder');
  assert.equal(resolveDataDir(env, 'D:\\Real\\Local'), 'D:\\Real\\Local\\AI-Shift-Test');
  assert.equal(resolveDataDir(env), 'D:\\Local\\AI-Shift-Test');
  assert.equal(resolveDataDir({ USERPROFILE: 'D:\\Home\\demo' }), 'D:\\Home\\demo\\AppData\\Local\\AI-Shift-Test');
  assert.equal(resolveDataDir({ ...env, SHIFT_DATA_DIR: 'D:\\b' }, 'D:\\Real\\Local'), 'D:\\b', 'development builds only');
});

/** The names as they were decided. After the first release a change here leaves folders and entries behind on every PC. */
const NAMES = {
  release: {
    productName: 'AI-Shift', shortcut: 'AI-Shift', exeName: 'AI-Shift', installerName: 'AI-Shift-Setup', packageName: 'ai-shift', appId: 'AIShift.Widget',
    dataFolder: 'AI-Shift', loginItem: 'AI-Shift', claudeProfile: 'AIShift', continuePlugin: 'ai-shift-autocontinue',
  },
  test: {
    productName: 'AI-Shift Test', shortcut: 'AI-Shift Test', exeName: 'AI-Shift Test', installerName: 'AI-Shift-Test-Setup', packageName: 'ai-shift-test', appId: 'AIShift.Widget.Test',
    dataFolder: 'AI-Shift-Test', loginItem: 'AI-Shift Test', claudeProfile: 'AIShiftTest', continuePlugin: 'ai-shift-test-autocontinue',
  },
};

test('every name of both channels is the one that was decided', () => {
  for (const c of ['release', 'test'] as const) {
    const { channel, publisher: _publisher, homepageUrl: _home, repositoryUrl: _repository, updateUrl: _update, ...names } = brandOf(c);
    assert.equal(channel, c);
    assert.deepEqual(names, NAMES[c]);
  }
  assert.equal(logFileName(new Date(2030, 0, 7)), 'ai-shift-test-2030-01-07.log');
});

test('the two channels share nothing that identifies an app on the PC', () => {
  const [a, b] = [brandOf('release'), brandOf('test')];
  for (const k of ['productName', 'exeName', 'installerName', 'shortcut', 'appId', 'packageName', 'dataFolder', 'loginItem', 'claudeProfile', 'continuePlugin'] as const) assert.notEqual(a[k].toLowerCase(), b[k].toLowerCase(), k);
  assert.ok(!`${b.claudeProfile}2`.match(new RegExp(`^${a.claudeProfile}\\d+$`)), 'nor does one take a Claude profile that the other added for its own');
  assert.equal(JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).name, a.packageName, 'the name in package.json');
});

test('the names of the automatic continue belong to it alone: none of them holds "shift-continue"', () => {
  const names = [...(['release', 'test'] as const).flatMap((c) => Object.values(brandOf(c))), continuePipe(), RECORD_FILE];
  for (const name of names) assert.ok(!String(name).toLowerCase().includes('shift-continue'), String(name));
  assert.match(continuePipe(), /^\\\\\.\\pipe\\ai-shift-test-autocontinue-[0-9a-f]{24}$/);
});

test('widget bounds: top centre, snapped to device pixels, clamped', () => {
  const area = { x: 0, y: 0, width: 2048, height: 1104 };
  assert.equal(pixelStep(1.25), 4);
  assert.equal(pixelStep(1), 1);
  assert.equal(pixelStep(1.5), 2);
  assert.deepEqual(widgetBounds(area, { width: 180, height: 8 }, 4), { x: 936, y: 0, width: 180, height: 8 });
  assert.deepEqual(widgetBounds(area, { width: 1025, height: 435 }, 4), { x: 512, y: 0, width: 1028, height: 436 });
  assert.equal(widgetBounds({ x: -1920, y: 0, width: 1920, height: 1032 }, { width: 5000, height: 50 }).width, 1920);
  assert.ok(contains({ x: 10, y: 0, width: 5, height: 5 }, { x: 12, y: 2 }));
  assert.ok(!contains({ x: 10, y: 0, width: 5, height: 5 }, { x: 15, y: 2 }));
});

test('monitor choice falls back to primary', () => {
  const r = { x: 0, y: 0, width: 1, height: 1 };
  const d = [{ id: 1, workArea: r, bounds: r }, { id: 2, workArea: r, bounds: r }];
  assert.equal(pickDisplay(d, d[0], 'primary').id, 1);
  assert.equal(pickDisplay(d, d[0], 2).id, 2);
  assert.equal(pickDisplay(d, d[0], 99).id, 1);
});

test('fullscreen detection', () => {
  const mon = { left: 0, top: 0, right: 2560, bottom: 1440 };
  const fg = (o: Partial<ForegroundInfo>): ForegroundInfo => ({ hwnd: 5n, className: 'GameWnd', rect: { ...mon }, monitor: mon, zoomed: false, ...o });
  assert.equal(isFullscreenForeground(fg({}), 9n, 5), true);
  assert.equal(isFullscreenForeground(fg({ zoomed: true, rect: { left: -9, top: -9, right: 2569, bottom: 1389 } }), 9n, 5), false);
  assert.equal(isFullscreenForeground(fg({ className: 'WorkerW' }), 9n, 5), false);
  assert.equal(isFullscreenForeground(fg({ hwnd: 9n }), 9n, 5), false);
  assert.equal(isFullscreenForeground(fg({ rect: { left: 100, top: 100, right: 900, bottom: 900 } }), 9n, 3), true);
  assert.equal(isFullscreenForeground(null, 9n, 3), false);
});

test('Windows argument quoting', () => {
  assert.equal(quoteArg('plain'), 'plain');
  assert.equal(quoteArg('two words'), '"two words"');
  assert.equal(quoteArg('say "hi"'), '"say \\"hi\\""');
  assert.equal(quoteArg('C:\\dir with space\\'), '"C:\\dir with space\\\\"');
  assert.equal(quoteArg(''), '""');
});

test('child environment: spec.env is complete, never merged; the log says kind, program and number of arguments', () => {
  assert.deepEqual(childEnvironment({ PATH: 'p', SECRET: 's' }, { A: '1' }), { A: '1' });
  const own = childEnvironment({ PATH: 'p', ELECTRON_RUN_AS_NODE: '1' }, undefined);
  assert.deepEqual(own, { PATH: 'p' });
  const d = describeSpec({ kind: 'terminal', file: 'C:\\some folder\\x.exe', args: ['--resume', 'a prompt'], cwd: 'C:\\work', title: 'a title', env: { CODEX_HOME: 'C:\\secret-path', B: 'v' } });
  assert.deepEqual(d, { kind: 'terminal', program: 'x.exe', args: 2 });
});

test('new-console command line and env block', () => {
  assert.equal(commandLine('C:\\Program Files\\x.exe', ['a b', 'c']), '"C:\\Program Files\\x.exe" "a b" c');
  assert.equal(envBlock({ b: '2', A: '1' }).toString('utf16le'), 'A=1\0b=2\0\0');
});

test('dry-run launcher only logs', async () => {
  const lines: string[] = [];
  const l = createLauncher({ env: {}, dryRun: true, log: (_lv, msg) => lines.push(msg), openExternal: async () => assert.fail('must not open') });
  const h = await l.launch({ kind: 'terminal', file: 'definitely-not-run.exe', args: [] });
  assert.equal(h.pid, null);
  await l.openExternal('claude://resume?session=x');
  assert.deepEqual(lines, ['launcher dry run', 'launcher dry run: openExternal']);
});

test('openExternal takes the links of the two apps and nothing else', async () => {
  const opened: string[] = [];
  const lines: unknown[] = [];
  const handlers: Record<string, string | null> = { claude: familyOf('claude'), codex: familyOf('codex') };
  const l = createLauncher({ env: {}, dryRun: false, log: (...a) => lines.push(a), openExternal: async (url) => void opened.push(url), linkFamily: (scheme) => handlers[scheme] ?? null });
  const good = ['codex://threads/00000000-0000-4000-8000-0000000000aa', 'codex://threads/new?prompt=a%20b&path=C%3A%5Cwork', 'claude://resume?session=x'];
  for (const url of good) await l.openExternal(url);
  assert.deepEqual(opened, good);
  for (const url of ['https://example.com/?secret=1', 'http://example.com', 'file:///C:/x.exe', 'C:\\x.exe', '\\\\host\\share\\x.exe', 'ms-settings:privacy', 'codexx://a', ' codex://a', 'codex://a b', 'codex://a"b', 'codex:', 'javascript:alert(1)', '']) {
    await assert.rejects(l.openExternal(url), /refused/, url);
  }
  assert.deepEqual(opened, good);
  assert.ok(!JSON.stringify(lines).includes('secret'), 'a refused link is not written to the log');
  // another program, or one that Windows does not name, is registered for the links of Codex
  for (const other of ['SomeOther.App_aaaaaaaaaaaaa', `${familyOf('codex')}x`, familyOf('claude'), null]) {
    handlers.codex = other;
    await assert.rejects(l.openExternal(good[1]), /^Error: link\.other_app$/);
  }
  await l.openExternal(good[2]);
  assert.deepEqual(opened, [...good, good[2]]);
  assert.ok(!JSON.stringify(lines).includes('a%20b'));
});

test('who gets the links of a scheme: Windows answers with an app package or with nothing', { skip: process.platform !== 'win32' }, () => {
  assert.equal(linkFamily('ai-shift-test-nobody'), null);
  assert.equal(linkFamily('http://'), null);
  for (const scheme of ['codex', 'claude']) assert.match(linkFamily(scheme) ?? 'none_aaaaaaaaaaaaa', /^[\w.-]+_[a-z0-9]{13}$/i, 'the programs of this PC');
  // a browser is a program with a command line, or an app package
  assert.doesNotMatch(linkFamily('https') ?? '', /[\\/"!]/);
});

test('settings merge keeps nested fields', () => {
  const s = mergeSettings(defaultSettings(), { transfer: { enabled: false }, language: 'en' });
  assert.equal(s.transfer.enabled, false);
  assert.equal(s.transfer.countdownSec, 20);
  assert.equal(s.language, 'en');
});

test('mock engine: confirm / cancel / request / dismiss', async () => {
  const e = createMockEngine('exhausted', { frozen: true });
  await e.start();
  let pushes = 0;
  e.subscribe(() => pushes++);
  const pending = e.getState().transfers[0];
  assert.equal(pending.state, 'pending');
  assert.equal(e.getState().notices[0].params?.transferId, pending.id);
  await e.dispatch({ type: 'transfer.confirm', transferId: pending.id });
  assert.equal(e.getState().transfers[0].state, 'awaiting_user');
  assert.ok(e.getState().notices.some((n) => n.kind === 'transfer'));
  await e.dispatch({ type: 'transfer.cancel', transferId: pending.id });
  assert.equal(e.getState().transfers[0].state, 'cancelled');
  // an idle task (a running one is refused)
  const task = e.getState().accounts.find((a) => a.id === ACC_A)!.tasks[2];
  assert.equal(task.status, 'idle');
  await e.dispatch({ type: 'transfer.request', taskId: task.id, toAccountId: ACC_B });
  assert.equal(e.getState().accounts.find((a) => a.id === ACC_A)!.tasks[2].transfer?.toAccountId, ACC_B);
  const n = e.getState().notices[0];
  await e.dispatch({ type: 'notice.dismiss', id: n.id });
  assert.ok(!e.getState().notices.some((x) => x.id === n.id));
  assert.ok(pushes >= 4);
  await e.stop();
});

test('fullscreenOnAnyDisplay: any display, D3D / presentation / busy states, helper missing = unknown', async () => {
  const { fullscreenOnAnyDisplay } = await import('../../src/main/win32.ts');
  const mon = { left: 2048, top: 0, right: 3968, bottom: 1080 };
  const fg = (o: Partial<ForegroundInfo> = {}): ForegroundInfo => ({ hwnd: 7n, className: 'GameWnd', rect: mon, monitor: mon, zoomed: false, ...o });
  const w = (f: ForegroundInfo | null, q: number | null) => ({ foreground: () => f, notificationState: () => q });
  assert.equal(fullscreenOnAnyDisplay(null, null), undefined);
  assert.equal(fullscreenOnAnyDisplay(w(fg(), 5), null), true, 'covers its (secondary) monitor');
  assert.equal(fullscreenOnAnyDisplay(w(fg({ rect: { left: 2100, top: 0, right: 3000, bottom: 900 } }), 5), null), false);
  for (const q of [2, 3, 4]) assert.equal(fullscreenOnAnyDisplay(w(fg({ rect: { left: 0, top: 0, right: 10, bottom: 10 } }), q), null), true, `quns ${q}`);
  assert.equal(fullscreenOnAnyDisplay(w(fg(), 5), 7n), false, 'AI-Shift itself never counts');
  assert.equal(fullscreenOnAnyDisplay(w(fg({ className: 'Progman' }), 5), null), false, 'the desktop');
  assert.equal(fullscreenOnAnyDisplay({ foreground: () => { throw new Error('x'); }, notificationState: () => 5 }, null), undefined);
});
