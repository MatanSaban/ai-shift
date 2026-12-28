// Bundles the Electron main process, the preload and the engine.
//   node scripts/build-main.mjs          RELEASE -> dist/      minified, no source maps, __SHIFT_DEV__ = false:
//                                        no mock engine, no smoke runs, no developer switches (src/shared/build.ts)
//   node scripts/build-main.mjs --dev    DEV     -> dist-dev/  readable, linked source maps, everything included
// Output folder and channel: env SHIFT_DIST, SHIFT_CHANNEL (scripts/build-env.mjs); main.cjs finds everything
// relative to itself.
//   <out>/main/main.cjs        Electron main (CommonJS; electron + koffi external)
//   <out>/preload/preload.cjs  sandboxed preload (CommonJS; only `electron` external)
//   <out>/engine/index.mjs     engine entry src/engine/index.ts (ESM), loaded by src/main/engineHost.ts
// Any bundling error fails the build: nothing of an earlier build is left for the parts that failed.
import { build, transform } from 'esbuild';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { channelName, defines, distName, ROOT } from './build-env.mjs';

const dev = process.argv.includes('--dev');
const OUT = distName(dev);
console.log(`build-main (${dev ? 'dev' : 'release'}, ${channelName(dev)} channel) -> ${OUT}/`);
for (const part of ['main', 'preload', 'engine']) rmSync(join(ROOT, OUT, part), { recursive: true, force: true });

const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  charset: 'utf8', // Hebrew stays readable, so the output can be searched
  define: defines(dev),
  minify: !dev,
  sourcemap: dev ? 'linked' : false,
  logLevel: 'info',
  absWorkingDir: ROOT,
};

/**
 * Release: a second pass over the finished bundle. esbuild puts a constant of another file (DEV) in
 * while it prints, after dead code was removed, so `if (DEV)` blocks would stay in the output as
 * `if (!1) { ... }`; reading the bundle again drops them.
 */
async function bundle(options) {
  await build({ ...common, ...options });
  if (dev) return;
  const file = join(ROOT, options.outfile);
  const { code } = await transform(readFileSync(file, 'utf8'), { loader: 'js', target: common.target, charset: 'utf8', minify: true, format: options.format });
  writeFileSync(file, code);
}

const results = await Promise.allSettled([
  // import.meta is only read by src/main/nodeRequire.ts when `require` is missing (never in this bundle)
  bundle({ entryPoints: ['src/main/main.ts'], outfile: `${OUT}/main/main.cjs`, format: 'cjs', external: ['electron', 'koffi'], logOverride: { 'empty-import-meta': 'silent' } }),
  bundle({ entryPoints: ['src/preload/preload.ts'], outfile: `${OUT}/preload/preload.cjs`, format: 'cjs', external: ['electron'] }),
  bundle({
    entryPoints: ['src/engine/index.ts'],
    outfile: `${OUT}/engine/index.mjs`,
    format: 'esm',
    // CommonJS deps inside an ESM bundle need a real `require`.
    banner: { js: "import { createRequire as __shiftCreateRequire } from 'node:module'; const require = __shiftCreateRequire(import.meta.url);" },
  }),
]);

const failed = results.filter((r) => r.status === 'rejected');
if (failed.length) {
  for (const f of failed) console.error(String(f.reason));
  console.error(`build-main FAILED: ${failed.length} of ${results.length} bundles`);
  process.exit(1);
}
