// What a build is told from outside, read in one place for vite.config.ts, build-main.mjs and dist.mjs.
//   SHIFT_CHANNEL  release | test (src/shared/brand.ts). A release build is `release` unless told otherwise;
//                  a development build is always `test`.
//   SHIFT_DIST     name of the output folder (default: dist, dist-dev)
//   SHIFT_FONT     system = the Windows system font even when the files of the interface font are there
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname, '..');

/** A plain folder name inside the repo (no path separators, no `..`). */
export function distName(dev) {
  const fallback = dev ? 'dist-dev' : 'dist';
  const v = (process.env.SHIFT_DIST ?? fallback).trim() || fallback;
  if (!/^[A-Za-z0-9._-]+$/.test(v) || v === '.' || v === '..') throw new Error(`SHIFT_DIST must be a plain folder name, got "${v}"`);
  return v;
}

export function channelName(dev) {
  const fallback = dev ? 'test' : 'release';
  const v = (process.env.SHIFT_CHANNEL ?? fallback).trim() || fallback;
  if (v !== 'release' && v !== 'test') throw new Error(`SHIFT_CHANNEL must be "release" or "test", got "${v}"`);
  if (dev && v === 'release') throw new Error('a development build cannot be on the release channel: it would open the data folder of the public edition');
  return v;
}

/** The files of the interface font. They are not in the repository: assets/fonts/README.md. */
export const FONT_FILES = ['Saviv-Regular.woff2', 'Saviv-SemiBold.woff2', 'Saviv-ExtraBold.woff2'];

/**
 * THE decision which interface font a build gets: Saviv when all three files are there, else the Windows
 * system font. `css` goes in at the swap point (src/renderer/fonts.css), `says` is the line a build prints.
 */
export function interfaceFont(dir = join(ROOT, 'assets', 'fonts')) {
  const v = (process.env.SHIFT_FONT ?? '').trim();
  if (v && v !== 'system') throw new Error(`SHIFT_FONT can only be "system", got "${v}"`);
  const missing = FONT_FILES.filter((f) => !existsSync(join(dir, f)));
  const bundled = !v && missing.length === 0;
  const why = v ? 'as asked' : `not in assets/fonts: ${missing.join(', ')}`;
  return {
    bundled,
    missing,
    css: join(ROOT, 'src', 'renderer', 'fonts', bundled ? 'saviv.css' : 'system.css'),
    says: bundled ? 'interface font: Saviv (assets/fonts)' : `interface font: the Windows system font (${why})`,
  };
}

/**
 * The font check of the installer build: { stop } or { warn } with the reason, or null. A release goes out with
 * the system font only when `--system-font` says so.
 */
export function fontProblem(channel, font, systemFont) {
  if (font.bundled || systemFont) return null;
  if (channel !== 'release') return { warn: font.says };
  return { stop: `${font.says}. A release needs the files of the interface font (assets/fonts/README.md); to release with the Windows system font on purpose, add --system-font.` };
}

/** The constants the bundlers put in (src/shared/build.ts, src/shared/brand.ts). */
export const defines = (dev) => ({
  __SHIFT_DEV__: String(dev),
  __SHIFT_CHANNEL__: JSON.stringify(channelName(dev)),
  __SHIFT_VERSION__: JSON.stringify(JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')).version),
});
