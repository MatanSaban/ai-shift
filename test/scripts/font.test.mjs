// The interface font: which one a build gets, what the release build does without the font files, and what
// ends up in the output. Runs with and without the files in assets/fonts (they are not in the repository).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { build } from 'vite';
import { tempDir } from '../engine/core/tmp.ts';
import { FONT_FILES, fontProblem, interfaceFont, ROOT } from '../../scripts/build-env.mjs';

delete process.env.SHIFT_FONT;

/** A folder with these font files, as assets/fonts would have them. */
function fontDir(names) {
  const dir = tempDir('shift-font-');
  for (const f of names) fs.writeFileSync(path.join(dir, f), 'x');
  return dir;
}
async function withEnv(value, run) {
  process.env.SHIFT_FONT = value;
  try { return await run(); } finally { delete process.env.SHIFT_FONT; }
}

test('Saviv needs all three files; otherwise the system font, and the build says which', () => {
  const all = interfaceFont(fontDir(FONT_FILES));
  assert.deepEqual([all.bundled, all.missing, path.basename(all.css)], [true, [], 'saviv.css']);
  assert.equal(all.says, 'interface font: Saviv (assets/fonts)');
  for (const some of [[], FONT_FILES.slice(1), FONT_FILES.slice(0, 1)]) {
    const font = interfaceFont(fontDir(some));
    assert.deepEqual([font.bundled, font.missing, path.basename(font.css)], [false, FONT_FILES.filter((f) => !some.includes(f)), 'system.css']);
    assert.match(font.says, /^interface font: the Windows system font \(not in assets\/fonts: Saviv-/);
  }
  assert.ok(fs.existsSync(all.css) && fs.existsSync(path.join(path.dirname(all.css), 'system.css')));
});

test('SHIFT_FONT=system wins over the files, and nothing else is accepted', async () => {
  await withEnv('system', () => assert.equal(interfaceFont(fontDir(FONT_FILES)).bundled, false));
  await withEnv('sytem', () => assert.throws(() => interfaceFont(), /SHIFT_FONT/));
});

test('the release channel stops without the font, unless the system font was asked for; the test channel warns', async () => {
  const there = interfaceFont(fontDir(FONT_FILES));
  const missing = interfaceFont(fontDir(FONT_FILES.slice(1)));
  assert.equal(fontProblem('release', there, false), null);
  assert.equal(fontProblem('test', there, false), null);
  assert.match(fontProblem('release', missing, false).stop, /Saviv-Regular\.woff2.*--system-font/);
  assert.equal(fontProblem('release', missing, true), null);
  assert.match(fontProblem('test', missing, false).warn, /system font/);
  assert.equal(fontProblem('test', missing, false).stop, undefined);
  // the files are there but the environment still says "system", without the switch
  await withEnv('system', () => assert.ok(fontProblem('release', interfaceFont(fontDir(FONT_FILES)), false).stop));
});

test('scripts/dist.mjs really stops, before it touches anything', () => {
  // a copy of what the script reads, without assets/fonts; what it would build next is not there either
  const dir = tempDir('shift-font-');
  for (const p of ['scripts', 'src/shared', 'src/main/update', 'src/engine/claude/autoContinue/entries.ts', 'package.json', 'LICENSE', 'THIRD-PARTY-NOTICES.md']) fs.cpSync(path.join(ROOT, p), path.join(dir, p), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist'));
  const modules = path.join(dir, 'node_modules');
  fs.symlinkSync(path.join(ROOT, 'node_modules'), modules, 'junction');
  try {
    const r = spawnSync(process.execPath, [path.join(dir, 'scripts', 'dist.mjs')], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /dist: interface font: the Windows system font \(not in assets\/fonts: Saviv-.*--system-font/);
    assert.ok(fs.existsSync(path.join(dir, 'dist')), 'the old output is still there');
  } finally {
    fs.rmdirSync(modules); // the link only, before the folder is removed
  }
});

/** The release renderer in a temp folder: { fonts, css }. */
async function release() {
  const outDir = path.join(tempDir('shift-font-'), 'renderer');
  await build({ configFile: path.join(ROOT, 'vite.config.ts'), logLevel: 'silent', build: { outDir } });
  const assets = path.join(outDir, 'assets');
  const names = fs.readdirSync(assets);
  return { fonts: names.filter((f) => /\.(woff2?|ttf|otf)$/.test(f)).map((f) => path.join(assets, f)), css: names.filter((f) => f.endsWith('.css')).map((f) => fs.readFileSync(path.join(assets, f), 'utf8')).join('\n') };
}
const faces = (css) => css.match(/@font-face\s*\{[^}]*\}/g) ?? [];

test('a release build with the files has the three of them as files, never inside the style sheet', { skip: interfaceFont().bundled ? false : 'the font files are not in assets/fonts' }, async () => {
  const { fonts, css } = await release();
  assert.equal(fonts.length, 3);
  for (const f of FONT_FILES) {
    const built = fonts.find((p) => path.basename(p).startsWith(`${path.parse(f).name}-`));
    assert.ok(built, f);
    assert.ok(fs.readFileSync(built).equals(fs.readFileSync(path.join(ROOT, 'assets', 'fonts', f))), `${f} is not changed on the way`);
    assert.ok(css.includes(`url(./${path.basename(built)})`), f);
  }
  assert.doesNotMatch(css, /url\(["']?data:/i);
  assert.deepEqual(faces(css).map((f) => f.match(/font-weight:\s*(\d+)/)[1]), ['400', '600', '800']);
  assert.match(css, /--font-ui:\s*"?Shift UI"?,\s*"Segoe UI",\s*Arial,\s*sans-serif/);
});

test('a release build with the system font has no font file and the same three weights', async () => {
  const { fonts, css } = await withEnv('system', release);
  assert.deepEqual(fonts, []);
  assert.doesNotMatch(css, /Saviv|url\(/i);
  assert.deepEqual(faces(css).map((f) => f.match(/font-weight:\s*(\d+)/)[1]), ['400', '600', '800']);
  assert.match(css, /local\("?Segoe UI"?\)/);
});
