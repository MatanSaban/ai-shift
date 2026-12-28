// `--quit`, `--remove-hook` and `--remove-data` (src/main/commands.ts) on scratch folders, with a stand-in for
// Electron's single-instance lock. What the removal itself may touch is tested in test/engine/core/dataFolder.test.ts,
// and what is taken out of the Claude Code folder in test/engine/claude/continue-places.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from '../engine/core/tmp.ts';
import { RECORD_FILE } from '../../src/engine/claude/autoContinue/ledger.ts';
import { claimDataDir, OWNER_FILE } from '../../src/engine/dataFolder.ts';
import { commandOf, EXIT, runCommand, type CommandHost } from '../../src/main/commands.ts';

const LOCK = path.join('electron', 'lockfile');

/**
 * `running` = how long a running AI-Shift takes to go after the first request (null = none runs, Infinity = it hangs).
 * `open` = the seats with an open terminal window each time it is asked. `stuck` = what the automatic continue
 * leaves behind in the Claude Code folder. The clock only moves in `sleep`.
 */
function host(dataDir: string, running: number | null, open: string[][] = [], stuck: string[] = []) {
  let clock = 0;
  let goneAt = running === null ? 0 : Infinity;
  let mine = false;
  const lock = path.join(dataDir, LOCK);
  const calls: string[] = [];
  const put = () => {
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, '');
  };
  if (running !== null) put();
  const h: CommandHost = {
    dataDir,
    requestLock() {
      calls.push('request');
      if (clock < goneAt) {
        if (goneAt === Infinity) goneAt = clock + running!;
        return false;
      }
      put();
      return (mine = true);
    },
    releaseLock() {
      if (!mine) return;
      calls.push(`release with ${fs.readdirSync(dataDir, { recursive: true }).sort().join(' ')}`);
      fs.rmSync(lock, { force: true });
      mine = false;
    },
    openTerminals: () => open.shift() ?? [],
    leaveClaude() {
      calls.push(fs.existsSync(path.join(dataDir, 'settings.json')) ? 'claude, the data is there' : 'claude');
      return stuck;
    },
    removeLoginItem: () => void calls.push('login item'),
    sleep(ms) {
      clock += ms;
      if (running !== null && clock >= goneAt && !mine) fs.rmSync(lock, { force: true }); // Windows deletes it with the process
    },
    now: () => clock,
  };
  return { h, calls, clock: () => clock };
}

function dataFolder(): { root: string; dataDir: string; outside: string } {
  const root = tempDir('shift-cmd-');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');
  const dataDir = path.join(root, 'AI-Shift-Data');
  claimDataDir(dataDir);
  for (const f of ['settings.json', 'logs/a.log', 'electron/Cache/x', 'seats/claude-aaaaaaaa/.credentials.json']) {
    fs.mkdirSync(path.dirname(path.join(dataDir, f)), { recursive: true });
    fs.writeFileSync(path.join(dataDir, f), f);
  }
  fs.symlinkSync(outside, path.join(dataDir, 'seats', 'claude-aaaaaaaa', 'projects'), 'junction');
  return { root, dataDir, outside };
}

test('the switches', () => {
  assert.equal(commandOf(['AI-Shift.exe']), null);
  assert.equal(commandOf(['AI-Shift.exe', '--quit']), 'quit');
  assert.equal(commandOf(['AI-Shift.exe', '--remove-hook']), 'remove-hook');
  assert.equal(commandOf(['AI-Shift.exe', '--remove-data', '--remove-hook', '--quit']), 'remove-data');
  assert.equal(commandOf(['AI-Shift.exe', '--quit-now', 'remove-data']), null);
});

test('--quit: nothing runs, nothing is asked or created; else it waits until the app is gone', () => {
  const none = host(path.join(tempDir('shift-cmd-'), 'AI-Shift-Data'), null);
  assert.equal(runCommand('quit', none.h).code, EXIT.done);
  assert.deepEqual(none.calls, []);
  assert.equal(fs.existsSync(none.h.dataDir), false);

  const d = dataFolder();
  const slow = host(d.dataDir, 7000);
  assert.equal(runCommand('quit', slow.h).code, EXIT.done);
  assert.ok(slow.clock() >= 7000 && slow.clock() < 8000, `${slow.clock()} ms`);
  assert.ok(slow.calls.filter((c) => c === 'request').length <= 4);
  assert.ok(fs.existsSync(path.join(d.dataDir, 'settings.json')), 'the data stays');
  assert.equal(fs.existsSync(path.join(d.dataDir, LOCK)), false);

  const hangs = host(d.dataDir, Infinity);
  assert.equal(runCommand('quit', hangs.h).code, EXIT.running);
  assert.ok(hangs.clock() <= 21_000);
});

test('--remove-hook: a running app goes first, then only the automatic continue; what is left is named', () => {
  const none = host(path.join(tempDir('shift-cmd-'), 'AI-Shift-Data'), null);
  assert.equal(runCommand('remove-hook', none.h).code, EXIT.done);
  assert.deepEqual(none.calls, ['claude'], 'also without a data folder; no lock is asked for, none is created');
  assert.equal(fs.existsSync(none.h.dataDir), false);

  const d = dataFolder();
  const names = fs.readdirSync(d.dataDir, { recursive: true }).sort();
  const slow = host(d.dataDir, 2000);
  assert.equal(runCommand('remove-hook', slow.h).code, EXIT.done);
  assert.equal(slow.calls.at(-1), 'claude, the data is there');
  assert.ok(!slow.calls.includes('login item'));
  assert.deepEqual(fs.readdirSync(d.dataDir, { recursive: true }).sort(), names, 'the data stays, the lock is free');

  const hangs = host(d.dataDir, Infinity);
  assert.equal(runCommand('remove-hook', hangs.h).code, EXIT.running);
  assert.ok(!hangs.calls.some((c) => c.startsWith('claude')), 'a running app would only put it back');

  const left = ['D:\\Home\\demo\\.claude\\settings.json'];
  const stuck = runCommand('remove-hook', host(path.join(tempDir('shift-cmd-'), 'AI-Shift-Data'), null, [], left).h);
  assert.deepEqual([stuck.code, stuck.claude], [EXIT.inClaude, left]);
});

test('--remove-data: holds the lock until only its file is left, then finishes; what a link points to stays', () => {
  for (const running of [null, 2000]) {
    const d = dataFolder();
    const { h, calls } = host(d.dataDir, running);
    const r = runCommand('remove-data', h);
    assert.deepEqual([r.code, r.reason, r.left, r.links], [EXIT.done, null, [], 1]);
    assert.equal(fs.existsSync(d.dataDir), false);
    assert.equal(fs.readFileSync(path.join(d.outside, 'keep.txt'), 'utf8'), 'keep');
    assert.deepEqual(calls.filter((c) => c !== 'request'), ['claude, the data is there', `release with ${OWNER_FILE} electron ${LOCK}`, 'login item']);
  }
});

test('--remove-data: no data folder = only Claude Code and the login item; a second call finds nothing to do', () => {
  const { h, calls } = host(path.join(tempDir('shift-cmd-'), 'AI-Shift-Data'), null);
  assert.equal(runCommand('remove-data', h).code, EXIT.done);
  assert.deepEqual(calls, ['claude', 'login item']);
  assert.equal(fs.existsSync(h.dataDir), false);
});

test('--remove-data: something of the automatic continue stays in Claude Code: a number of its own on top of what the code says about the data', (t) => {
  const left = ['D:\\Home\\demo\\.claude\\settings.json'];
  const d = dataFolder();
  const { h, calls } = host(d.dataDir, null, [], left);
  const r = runCommand('remove-data', h);
  assert.deepEqual([r.code, r.claude, r.left], [EXIT.done + EXIT.inClaude, left, []]);
  assert.match(r.reason ?? '', /Claude Code folder/);
  assert.equal(fs.existsSync(d.dataDir), false);
  assert.ok(calls.includes('login item'), 'done, as far as the data goes');
  assert.equal(runCommand('remove-data', host(d.dataDir, null, [], left).h).code, EXIT.done + EXIT.inClaude, 'a second call says it again');

  const keeps = dataFolder();
  fs.writeFileSync(path.join(keeps.dataDir, 'their.db'), 'x');
  const kept = runCommand('remove-data', host(keeps.dataDir, null, [], left).h);
  assert.deepEqual([kept.code, kept.foreign, kept.claude], [EXIT.kept + EXIT.inClaude, [path.join(keeps.dataDir, 'their.db')], left]);

  const busy = dataFolder();
  const { unlinkSync } = fs;
  t.mock.method(fs, 'unlinkSync', ((p: string) => {
    if (p.endsWith('settings.json')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    unlinkSync(p);
  }) as typeof unlinkSync);
  const held = host(busy.dataDir, null, [], left);
  assert.equal(runCommand('remove-data', held.h).code, EXIT.left + EXIT.inClaude);
  assert.ok(!held.calls.includes('login item'));
});

test('--remove-data: the record of what was put into Claude Code goes last, so a second try still names what stays there', (t) => {
  const d = dataFolder();
  const record = path.join(d.dataDir, RECORD_FILE);
  fs.writeFileSync(record, '{}');
  const code = (): number => {
    const { h } = host(d.dataDir, null);
    h.leaveClaude = () => (fs.existsSync(record) ? ['D:\\Home\\demo\\.claude\\skills\\x'] : []);
    return runCommand('remove-data', h).code;
  };
  const { unlinkSync } = fs;
  const busy = t.mock.method(fs, 'unlinkSync', ((p: string) => {
    if (p.endsWith('.credentials.json')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    unlinkSync(p);
  }) as typeof unlinkSync);
  assert.equal(code(), EXIT.left + EXIT.inClaude);
  busy.mock.restore();
  assert.equal(code(), EXIT.done + EXIT.inClaude);
  assert.equal(fs.existsSync(d.dataDir), false, 'in the end the record goes too');
});

test('the number of what stays in Claude Code can be told from every code of the data', () => {
  const codes = Object.values(EXIT).filter((c) => c !== EXIT.inClaude);
  assert.ok(codes.every((c) => c < EXIT.inClaude), 'taken off again, the code of the data is left');
});

test('--remove-data: an app that does not quit, or a folder of another program: nothing in it is touched', () => {
  const d = dataFolder();
  const names = fs.readdirSync(d.dataDir, { recursive: true }).sort();
  const hangs = host(d.dataDir, Infinity);
  assert.equal(runCommand('remove-data', hangs.h).code, EXIT.running);
  assert.ok(!hangs.calls.includes('login item') && !hangs.calls.some((c) => c.startsWith('claude')));
  assert.deepEqual(fs.readdirSync(d.dataDir, { recursive: true }).sort(), [...names, LOCK].sort());

  fs.writeFileSync(path.join(d.dataDir, OWNER_FILE), JSON.stringify({ v: 1, app: 'Somebody.Else' }));
  const foreign = host(d.dataDir, null);
  assert.equal(runCommand('remove-data', foreign.h).code, EXIT.refused);
  assert.deepEqual(foreign.calls, [], 'not even the lock is created there, and "start with Windows" stays: AI-Shift is still in use');
  fs.rmSync(path.join(d.dataDir, OWNER_FILE));
  fs.writeFileSync(path.join(d.dataDir, 'their.db'), 'x');
  assert.equal(runCommand('remove-data', host(d.dataDir, null).h).code, EXIT.refused, 'no owner file');
  assert.ok(fs.existsSync(path.join(d.dataDir, 'seats', 'claude-aaaaaaaa', '.credentials.json')));
});

test('--remove-data: a terminal window that AI-Shift opened is still open: nothing is removed; once it is closed, everything', () => {
  const d = dataFolder();
  const names = fs.readdirSync(d.dataDir, { recursive: true }).sort();
  const before = host(d.dataDir, 2000, [['claude-aaaaaaaa']]);
  const r = runCommand('remove-data', before.h);
  assert.deepEqual([r.code, r.open, r.files, r.links], [EXIT.open, ['claude-aaaaaaaa'], 0, 0]);
  assert.deepEqual(before.calls, [], 'the running AI-Shift is not even asked to quit, "start with Windows" stays');
  // opened while AI-Shift was quitting
  const meanwhile = host(d.dataDir, 2000, [[], ['codex-s2']]);
  assert.deepEqual([runCommand('remove-data', meanwhile.h).code, meanwhile.calls.includes('login item')], [EXIT.open, false]);
  assert.deepEqual(fs.readdirSync(d.dataDir, { recursive: true }).sort(), names, 'all of it is still there, the lock is free');
  assert.equal(runCommand('remove-data', host(d.dataDir, null).h).code, EXIT.done);
  assert.equal(fs.existsSync(d.dataDir), false);
});

test('--remove-data: what stays on purpose is named with its full path, and has its own exit code', () => {
  const d = dataFolder();
  const talk = path.join(d.dataDir, 'seats', 'claude-bbbbbbbb', 'projects', 'talk.jsonl');
  fs.mkdirSync(path.dirname(talk), { recursive: true });
  fs.writeFileSync(talk, 'the only copy');
  fs.writeFileSync(path.join(d.dataDir, 'their.db'), 'x');
  const { h, calls } = host(d.dataDir, null);
  const r = runCommand('remove-data', h);
  assert.deepEqual([r.code, r.left, r.conversations, r.foreign], [EXIT.kept, [], [path.dirname(talk)], [path.join(d.dataDir, 'their.db')]]);
  assert.deepEqual(fs.readdirSync(d.dataDir).sort(), ['seats', 'their.db']);
  assert.equal(fs.readFileSync(talk, 'utf8'), 'the only copy');
  assert.ok(calls.includes('login item'), 'done, so nothing is left to start');
});

test('--remove-data: another AI-Shift that starts the moment the lock is free loses nothing', () => {
  const d = dataFolder();
  const { h, calls } = host(d.dataDir, null);
  const release = h.releaseLock;
  h.releaseLock = () => {
    release();
    fs.writeFileSync(path.join(d.dataDir, 'settings.json'), 'of the new one');
  };
  const r = runCommand('remove-data', h);
  assert.deepEqual([r.code, r.left], [EXIT.left, ['settings.json']]);
  assert.equal(fs.readFileSync(path.join(d.dataDir, 'settings.json'), 'utf8'), 'of the new one');
  assert.ok(!calls.includes('login item'));
});

test('--remove-data: refused only when nothing was touched', (t) => {
  const d = dataFolder();
  const native = fs.realpathSync.native;
  const odd = path.join(d.dataDir, 'cache', 'odd');
  fs.mkdirSync(odd, { recursive: true });
  t.mock.method(fs.realpathSync, 'native', ((p: string) => {
    if (p.endsWith('odd')) throw Object.assign(new Error('no answer'), { code: 'ENOENT' });
    return native(p);
  }) as typeof native);
  const r = runCommand('remove-data', host(d.dataDir, null).h);
  assert.deepEqual([r.code, r.links, r.files], [EXIT.refused, 0, 0]);
  assert.match(r.reason ?? '', /does not say where "odd" really is/);
  assert.ok(fs.existsSync(path.join(d.dataDir, 'settings.json')));
});
