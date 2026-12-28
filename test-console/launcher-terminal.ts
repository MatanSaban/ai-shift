// Proves the real `terminal` launch: a new console runs the program itself, the
// arguments arrive byte-for-byte, cwd and the COMPLETE env are applied, and
// onExit gets the program's own exit code. A REAL console window opens for ~2 s, so this suite is not
// part of `npm test` and not under test/ (a bare `node --test` runs every file there): run it with
// `npm run test:console`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLauncher } from '../src/main/launcher.ts';
import { newConsoleAvailable } from '../src/main/newConsole.ts';

const tricky = 'המשך מהנקודה "שבה" עצרת: 100% & ^caret %PATH% <x> | y \\"z\\" C:\\dir with space\\';

test('terminal: new console, exact argv, cwd, complete env, real exit code', { skip: process.platform !== 'win32' || !newConsoleAvailable() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shift-term-'));
  try {
    const cwd = join(dir, 'תיקייה עם רווח');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(cwd);
    const out = join(dir, 'out.json');
    const probe = join(dir, 'probe.cjs');
    writeFileSync(
      probe,
      `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), a: process.env.SHIFT_T1, b: process.env.SHIFT_T2, leak: process.env.SHIFT_SHOULD_NOT_LEAK ?? null }));\nsetTimeout(() => process.exit(3), 2000);\n`,
    );
    const lines: string[] = [];
    const launcher = createLauncher({ env: { ...process.env, SHIFT_SHOULD_NOT_LEAK: 'leaked' }, dryRun: false, log: (_l, m) => lines.push(m), openExternal: async () => undefined });
    const env = { SystemRoot: process.env.SystemRoot ?? 'C:\Windows', SHIFT_T1: 'שלום עולם', SHIFT_T2: 'a=b;c&d' };
    const h = await launcher.launch({ kind: 'terminal', file: process.execPath, args: [probe, tricky, '', 'second'], cwd, env, title: 'AI-Shift launcher test' });
    assert.ok(typeof h.pid === 'number' && h.pid > 0);
    const code = await new Promise<number | null>((ok) => h.onExit(ok));
    assert.equal(code, 3);
    assert.ok(existsSync(out));
    const got = JSON.parse(readFileSync(out, 'utf8'));
    assert.deepEqual(got.argv, [tricky, '', 'second']);
    assert.equal(got.cwd, cwd);
    assert.equal(got.a, 'שלום עולם');
    assert.equal(got.b, 'a=b;c&d');
    assert.equal(got.leak, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
