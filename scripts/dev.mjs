// Dev loop: Vite dev server for the renderer (hot reload) + the DEV build of the Electron main
// (dist-dev, built once) pointed at it. Env passes through (e.g. SHIFT_MOCK=countdown).
// Stops Electron and Vite together. Main-process changes need a restart.
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createServer } from 'vite';

const ROOT = resolve(import.meta.dirname, '..');
const PORT = 7480;

await new Promise((ok, fail) => {
  const b = spawn(process.execPath, ['scripts/build-main.mjs', '--dev'], { cwd: ROOT, stdio: 'inherit' });
  b.on('exit', (code) => (code === 0 ? ok() : fail(new Error(`build-main exited ${code}`))));
});

const server = await createServer({ configFile: resolve(ROOT, 'vite.config.ts'), server: { port: PORT, strictPort: true } });
await server.listen();
const url = `http://127.0.0.1:${PORT}/`;
console.log(`renderer: ${url}`);

const electron = resolve(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const main = resolve(ROOT, (process.env.SHIFT_DIST ?? '').trim() || 'dist-dev', 'main', 'main.cjs');
const child = spawn(electron, [main], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, SHIFT_RENDERER_URL: url, SHIFT_DRY_RUN: process.env.SHIFT_DRY_RUN ?? '1' } });
const stop = async () => {
  child.kill();
  await server.close();
  process.exit(0);
};
child.on('exit', () => void stop());
process.on('SIGINT', () => void stop());
