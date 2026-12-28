// The launcher's `child` kind: a hidden process with pipes (no console window; the `terminal` kind is
// proven in test-console/launcher-terminal.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLauncher } from '../../src/main/launcher.ts';

test('child: no shell, pipes, complete env, kill ends it', { skip: process.platform !== 'win32' }, async () => {
  const launcher = createLauncher({ env: { ...process.env, SHIFT_SHOULD_NOT_LEAK: 'x' }, dryRun: false, log: () => undefined, openExternal: async () => undefined });
  const script = "process.stdin.on('data', d => process.stdout.write('echo:' + d + '|' + (process.env.SHIFT_SHOULD_NOT_LEAK ?? 'none') + '|' + process.argv[1]));";
  const h = await launcher.launch({ kind: 'child', file: process.execPath, args: ['-e', script, 'sandbox_mode="read-only"'], env: { SystemRoot: process.env.SystemRoot ?? 'C:\Windows' } });
  const got = new Promise<string>((ok) => h.onStdout!((c) => ok(c)));
  h.write!('hi');
  assert.equal(await got, 'echo:hi|none|sandbox_mode="read-only"');
  const exit = new Promise<number | null>((ok) => h.onExit(ok));
  h.kill();
  assert.equal(await exit, null);
});
