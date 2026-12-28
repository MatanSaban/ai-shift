// The note of the terminal windows that AI-Shift opened on its seats (src/main/terminals.ts), with real processes:
// hidden node children stand for the windows, so nothing appears on the screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { LaunchHandle, LaunchSpec, Launcher } from '../../src/shared/contract.ts';
import { TERMINALS_FILE } from '../../src/engine/dataFolder.ts';
import { openTerminals, rememberTerminals, startOfProcess } from '../../src/main/terminals.ts';
import { tempDir } from '../engine/core/tmp.ts';

/** Starts a silent node process for every spec, whatever it says. */
function processes(t: { after(f: () => void): void }) {
  const children: ReturnType<typeof spawn>[] = [];
  t.after(() => children.forEach((c) => c.kill()));
  const launcher: Launcher = {
    async launch(): Promise<LaunchHandle> {
      const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
      children.push(c);
      return { pid: c.pid ?? null, onExit: (cb) => void c.on('exit', cb), kill: () => void c.kill() };
    },
    async openExternal() {},
  };
  return { launcher, end: (i: number) => new Promise((r) => { children[i].on('exit', () => setTimeout(r, 0)); children[i].kill(); }) };
}

const terminal = (env: Record<string, string>): LaunchSpec => ({ kind: 'terminal', file: 'x.exe', args: [], env });

test('a window on a seat counts as open until its process ends, also for another run of the app', async (t) => {
  const dataDir = path.join(tempDir('shift-term-'), 'AI-Shift-Data');
  const p = processes(t);
  const logs: string[] = [];
  const l = rememberTerminals(p.launcher, dataDir, (_level, msg) => void logs.push(msg));
  const seat = (name: string) => path.join(dataDir, 'seats', name);
  assert.deepEqual(openTerminals(dataDir), [], 'no file');
  await l.launch(terminal({ CLAUDE_CONFIG_DIR: seat('claude-aaaaaaaa') }));
  await l.launch(terminal({ CODEX_HOME: seat('codex-s2') }));
  // not on a seat, or no window
  await l.launch(terminal({ CLAUDE_CONFIG_DIR: path.join(dataDir, 'elsewhere') }));
  await l.launch(terminal({ CODEX_HOME: `${path.join(dataDir, 'seats')}-of-another` }));
  await l.launch(terminal({}));
  await l.launch({ ...terminal({ CODEX_HOME: seat('codex-s3') }), kind: 'child' });
  const open = () => openTerminals(dataDir).map((x) => x.seat);
  assert.deepEqual(open(), ['claude-aaaaaaaa', 'codex-s2']);
  assert.ok(l.terminalOpenOn!(seat('codex-s2')) && l.terminalOpenOn!(seat('claude-aaaaaaaa')));
  assert.ok(!l.terminalOpenOn!(seat('codex-s3')) && !l.terminalOpenOn!(seat('codex')) && !l.terminalOpenOn!(dataDir));
  await p.end(0);
  assert.deepEqual(open(), ['codex-s2']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, TERMINALS_FILE), 'utf8')).terminals.length, 1, 'the ended one is out of the file too');
  await p.end(1);
  assert.deepEqual([open(), logs], [[], []]);
});

test('the id of an ended process that belongs to another one now does not count; damaged files are no windows', { skip: process.platform !== 'win32' }, () => {
  const dataDir = tempDir('shift-term-');
  const own = startOfProcess(process.pid)!;
  assert.match(own, /^\d{17,}$/);
  assert.equal(startOfProcess(0x7ffffff0), null);
  const file = (v: unknown) => fs.writeFileSync(path.join(dataDir, TERMINALS_FILE), typeof v === 'string' ? v : JSON.stringify(v));
  file({ v: 1, terminals: [{ pid: process.pid, started: own, seat: 'codex' }, { pid: process.pid, started: String(BigInt(own) - 1n), seat: 'codex-s2' }] });
  assert.deepEqual(openTerminals(dataDir).map((x) => x.seat), ['codex']);
  for (const bad of ['', '{', '[]', { terminals: {} }, { terminals: [null, 1, {}, { pid: '1', started: own, seat: 'codex' }, { pid: process.pid, seat: 'codex' }] }]) {
    file(bad);
    assert.deepEqual(openTerminals(dataDir), []);
  }
  // Windows cannot be asked: rather one question too many than a deleted conversation
  file({ v: 1, terminals: [{ pid: 4711, started: own, seat: 'codex' }] });
  assert.deepEqual([openTerminals(dataDir, () => '?').length, openTerminals(dataDir, () => null).length], [1, 0]);
});
