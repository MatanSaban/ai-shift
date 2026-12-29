// Cleanliness check of the public tree and of the release build output.
//
//   node scripts/check-clean.mjs [--list <file>] [--out <folder>] [--package <folder>] [--output-only] [--release]
//
// Layer 1, always, no secrets in it:
//   everywhere       user-folder paths (a drive, "Users" and a name), e-mail addresses outside the
//                    reserved example domains, font files that are not in ALLOWED_FONTS, links
//   everywhere       ids (UUID) that are not in DEMO_IDS, key and token shapes
//   tree             times with seconds in tests and demo data, epochs that could be a real time, phrases
//                    that say a value came from a real event ("Real-data rules" below)
//   release output   source maps and sourceMappingURL, the developer switches, mock / smoke / demo text, the
//                    names the app had before it was called AI-Shift (OLD_NAME)
//   packaged app     the same for its part of AI-Shift, inside app.asar too; and nothing may be in the package
//                    that is neither a file of Electron, byte for byte, nor named in PACKAGED. The old names also
//                    in the installer beside it
// Layer 2, with --list <file> (or env SHIFT_FORBIDDEN_LIST): private strings that must not appear in
//   any file or file name. One string per line, matched case-insensitively; empty lines and lines that
//   start with "# " are skipped. The list itself must live OUTSIDE this tree.
//
// The tree is scanned without node_modules, .git and the root folders that .gitignore names (build output).
// --out: the release output folder (default: env SHIFT_DIST, else dist). --package: a packaged app, the
// folder win-unpacked of scripts/dist.mjs. --output-only: skip the tree.
// --release: the check before publishing: it fails when no list is given or no release output exists, and
// it checks every packaged app in dist-package too.
// A hit prints file:line and the rule, or the LINE NUMBER in the list; never the text that was found.
// Exit code: 0 clean, 1 hits, 2 the check itself could not run.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { buildScenario, FROZEN_NOW, SCENARIOS } from '../src/mock/scenarios.ts';
import { readAsar } from './asar.mjs';

/** Font files that may be in the tree and in the output (file names; see assets/fonts/README.md). */
const ALLOWED_FONTS = ['Saviv-Regular.woff2', 'Saviv-SemiBold.woff2', 'Saviv-ExtraBold.woff2'];

/** Developer switches: none of these names may be left in the release output (src/shared/build.ts). */
const DEV_SWITCHES = [
  'SHIFT_MOCK', 'SHIFT_SMOKE', 'SHIFT_RENDERER_URL', 'SHIFT_DATA_DIR', 'SHIFT_CODEX_EXE',
  'SHIFT_CODEX_APPSERVER_MODE', 'SHIFT_DRY_RUN', 'SHIFT_DEBUG', 'SHIFT_UPDATE_FEED', '__SHIFT_DEV__',
];
/** Texts that exist only in the mock engine, the browser bridge and the smoke runs. */
const DEV_MARKERS = ['[ai-shift mock]', 'tr-mock-', 'electron-smoke', 'smoke step', 'smoke helper', 'Demo mode', 'מצב הדגמה'];

/**
 * The names of before: product, data folder, exe, installer, app id, "start with Windows" value and Claude profiles
 * began with "Shift", the install folder and other files with "shift". They can be another program's. The names of
 * today contain them ("AI-Shift Test.exe", "AIShift.Widget", "ai-shift-test"), hence the looks at what stands
 * around. Two internal names may stay: the font family 'Shift UI', and the "shift" of the page's bridge (preload).
 */
const OLD_NAME = /(?<!AI-)(?<![\w$])Shift(?:Test)?\d*(?![\w$]| UI\b)|(?<![\w-])(?<!exposeInMainWorld\(["'`])shift(?:-|(?=["'`\\/]))/;

/** What a packaged app holds beside Electron's own files; '*' = one name. Paths from the folder of the exe. */
const PACKAGED = [
  '*.exe', 'LICENSE.txt', 'THIRD-PARTY-NOTICES.md', 'LICENSE.electron.txt', 'LICENSES.chromium.html',
  'resources/app.asar',
  'resources/app.asar/package.json',
  'resources/app.asar/dist/main/main.cjs',
  'resources/app.asar/dist/preload/preload.cjs',
  'resources/app.asar/dist/engine/index.mjs',
  'resources/app.asar/dist/renderer/index.html',
  'resources/app.asar/dist/renderer/assets/*',
  'resources/app.asar/node_modules/koffi/package.json',
  'resources/app.asar/node_modules/koffi/LICENSE.txt',
  'resources/app.asar/node_modules/koffi/index.cjs',
  'resources/app.asar/node_modules/koffi/src/koffi/index.cjs',
  'resources/app.asar/node_modules/koffi/src/koffi/src/static.cjs',
  'resources/app.asar.unpacked/node_modules/@koromix/koffi-win32-x64/package.json',
  'resources/app.asar.unpacked/node_modules/@koromix/koffi-win32-x64/index.js',
  'resources/app.asar.unpacked/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node',
];

const FONT_FILE = /\.(woff2?|ttf|otf|ttc|eot)$/i;
const FONT_DATA = /data:(font|application\/(x-)?font)/i;
const USER_PATH = /(?:\b[a-z]:|\/[a-z])[\\/]+Users[\\/]+[^\\/\s"'`<>|*?:%$]/i;
const USER_SLUG = /\b[a-z]--Users-[^\s"'`<>-]/i; // how Claude Code names a project folder
const EMAIL = /[a-z0-9._%+-]+@((?:[a-z0-9-]+\.)+[a-z]{2,})\b/gi;
const RESERVED_DOMAIN = /(^|\.)(example\.(com|net|org)|example|invalid|test|localhost)$/i;

const ROOT = resolve(import.meta.dirname, '..');
/** Electron as it comes: the packaged app is compared with it. */
const ELECTRON = join(ROOT, 'node_modules', 'electron', 'dist');

// ---- Real-data rules (generic, no secret list): begin -------------------------------------------
/** Ids that may be in the tree: invented ones of the tests and the demo data. Add a new demo id here. */
const DEMO_IDS = new Set(`
  00000000-0000-4000-8000-000000000001 00000000-0000-4000-8000-000000000002 00000000-0000-4000-8000-000000000003
  00000000-0000-4000-8000-0000000000aa 0f0f0f0f-bbbb-4bbb-8bbb-000000000099 11111111-2222-4333-8444-555555555555
  11111111-aaaa-4aaa-8aaa-000000000001 22222222-aaaa-4aaa-8aaa-000000000002 33333333-aaaa-4aaa-8aaa-000000000003
  44444444-bbbb-4bbb-8bbb-000000000004 55555555-aaaa-4aaa-8aaa-000000000005 66666666-aaaa-4aaa-8aaa-000000000006
  66666666-cccc-4ccc-8ccc-000000000006 77777777-cccc-4ccc-8ccc-000000000007 77777777-aaaa-4bbb-8ccc-0123456789ab
  99999999-aaaa-4aaa-8aaa-000000000009 99999999-aaaa-4bbb-8ccc-0123456789ab aaaa0000-cccc-4ccc-8ccc-000000000001
  a0a0a0a0-2222-4222-8222-000000000001 aaaaaaaa-1111-4111-8111-000000000001 aaaaaaaa-1111-4222-8333-444455556666
  abcdef12-1111-4111-8111-000000000001 b0b0b0b0-2222-4222-8222-000000000002 bbbbbbbb-1111-4111-8111-000000000002
  bbbbbbbb-1111-4222-8333-444455556666 c0c0c0c0-2222-4222-8222-000000000003 cccc3333-0000-4000-8000-000000000000
  cccccccc-1111-4111-8111-000000000003 d0d0d0d0-0000-4000-8000-000000000000
  11111111-0000-4000-8000-0000000000a1 22222222-0000-4000-8000-0000000000a2 33333333-0000-4000-8000-0000000000a3
  44444444-0000-4000-8000-0000000000a4 55555555-0000-4000-8000-0000000000b1 66666666-0000-4000-8000-0000000000b2
  88888888-0000-4000-8000-0000000000b3 77777777-0000-4000-8000-0000000000d1 019b0000-0000-7000-8000-0000000000e1
  019b0000-0000-7000-8000-0000000000e2
`.trim().split(/\s+/));
/** Published constants of Windows that the code names (nobody's data). */
const PUBLIC_IDS = new Set(['00aac56b-cd44-11d0-8cc2-00c04fc295ee']); // WINTRUST_ACTION_GENERIC_VERIFY_V2
/** Times and epochs a test really needs although the rules below reject them: { file, text, reason }, all three required. */
const ALLOWED_VALUES = [];

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/** 2030-01-07T10:00:05Z, the same in a file name (T10-00-05) and 20300107-100005: only seconds "00" are fine. */
const ODD_TIME = /\b20\d\d-\d\d-\d\dT\d\d([:-])\d\d\1(?!00)\d\d|\b20\d{6}-\d{4}(?!00)\d\d(?!\d)/g;
/**
 * Unix seconds, or milliseconds (also written 1_700_000_000_000). Fine are only round numbers that no clock shows:
 * multiples of 100 seconds that are no whole minute. Usage limits end at whole hours and minutes, so one of
 * those can be somebody's real one: invent a time as text (Date.parse), or put it in ALLOWED_VALUES.
 */
const EPOCH = /(?<![\w.#-])(1(?:_?\d){9})(?:(?:_?\d){3})?(?!\w)/g;
const SECRETS = [
  ['API key', /\bsk-[\w-]{16,}/],
  ['GitHub token', /\bgh[opsur]_[A-Za-z0-9]{16,}|\bgithub_pat_\w{16,}/],
  ['JWT', /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/],
  ['private key', /PRIVATE[ ]KEY/],
];
const REAL_PHRASES = /\breal[ -](?:pc|bundle)\b|\bseen[ ]live\b|\brecorded[ ]with\b/g;

function checkRealData(path, lines, release) {
  const file = relative(ROOT, path).split(sep).join('/');
  const allowed = (text) => ALLOWED_VALUES.some((a) => a.reason && a.file === file && a.text === text);
  const sample = /^(test[^/]*|src\/mock)\//.test(file);
  lines.forEach((l, i) => {
    for (const m of l.matchAll(UUID)) if (!DEMO_IDS.has(m[0].toLowerCase()) && !PUBLIC_IDS.has(m[0].toLowerCase())) hit(path, i + 1, 'id (UUID) that is not in DEMO_IDS');
    for (const [name, re] of SECRETS) if (re.test(l)) hit(path, i + 1, `looks like a secret (${name})`);
    if (release) return;
    if (sample) for (const m of l.matchAll(ODD_TIME)) if (!allowed(m[0])) hit(path, i + 1, 'time with seconds that are not 00 in test or demo data');
    for (const m of l.matchAll(EPOCH)) {
      const s = Number(m[1].replaceAll('_', ''));
      if ((s % 100 !== 0 || s % 60 === 0) && !allowed(m[0])) hit(path, i + 1, 'epoch that could be a real time');
    }
  });
  if (release) return;
  const all = joined(lines); // lower case, line breaks joined
  for (const m of all.text.matchAll(REAL_PHRASES)) hit(path, all.lineAt(m.index), 'phrase that says a value came from a real event');
}
// ---- Real-data rules: end -----------------------------------------------------------------------

function fail(msg) {
  console.error(`check-clean: ${msg}`);
  process.exit(2);
}

function options() {
  const o = { list: process.env.SHIFT_FORBIDDEN_LIST?.trim() || null, out: process.env.SHIFT_DIST?.trim() || null, outGiven: false, apps: new Set(), outputOnly: false, release: false };
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const value = () => (args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : fail(`${args[i]} needs a value`));
    if (args[i] === '--list') o.list = value();
    else if (args[i] === '--out') { o.out = value(); o.outGiven = true; }
    else if (args[i] === '--package') o.apps.add(resolve(ROOT, value()));
    else if (args[i] === '--output-only') o.outputOnly = true;
    else if (args[i] === '--release') o.release = true;
    else fail(`unknown argument ${args[i]}`);
  }
  o.out = resolve(ROOT, o.out ?? 'dist');
  const packages = join(ROOT, 'dist-package');
  if (o.release && existsSync(packages)) {
    for (const channel of readdirSync(packages)) if (existsSync(join(packages, channel, 'win-unpacked'))) o.apps.add(join(packages, channel, 'win-unpacked'));
  }
  return o;
}

/** One spelling for comparing: \uXXXX / \xXX escapes decoded, any run of slashes as one "/", lower case. */
function normal(s) {
  return s
    .replace(/\\u\{?([0-9a-f]{4,6})\}?|\\x([0-9a-f]{2})/gi, (_m, u, x) => String.fromCodePoint(Math.min(0x10ffff, parseInt(u ?? x, 16))))
    .replace(/[\\/]+/g, '/')
    .toLowerCase();
}

/** [{ line, raw, norm }] of the forbidden strings; the check never runs with a list that is missing or empty. */
function readList(file) {
  if (!file) return [];
  const path = resolve(file);
  const rel = relative(ROOT, path);
  if (!existsSync(path)) fail('the list file does not exist');
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) fail('the list is inside the tree; it must live outside');
  const out = [];
  readFileSync(path, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).forEach((l, i) => {
    const s = l.trim();
    if (s && !l.startsWith('# ')) out.push({ line: i + 1, raw: s.toLowerCase(), norm: normal(s) });
  });
  if (!out.length) fail('the list has no strings');
  return out;
}

const opt = options();
const list = readList(opt.list);
const hits = [];

/** A path for printing: a forbidden string in a file name is masked too. */
function shown(path) {
  let s = relative(ROOT, path).split(sep).join('/');
  for (const p of list) {
    for (let at = s.toLowerCase().indexOf(p.raw); at >= 0; at = s.toLowerCase().indexOf(p.raw)) s = `${s.slice(0, at)}***${s.slice(at + p.raw.length)}`;
  }
  return s;
}
const hit = (path, line, what) => hits.push(`${shown(path)}${line ? `:${line}` : ''}  ${what}`);

// The folders directly in the root that .gitignore names (`/dist/`). Git would take everything else.
const ignored = readFileSync(join(ROOT, '.gitignore'), 'utf8').split(/\r?\n/).filter((l) => /^\/[\w.*-]+\/$/.test(l))
  .map((l) => new RegExp(`^${l.slice(1, -1).replaceAll('.', '\\.').replaceAll('*', '.*')}$`));

/** Every file below `dir`; links are reported, not followed. */
function files(dir, skip = () => false) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (skip(p, e)) continue;
    if (e.isSymbolicLink()) hit(p, 0, 'link (its target is not checked)');
    else if (e.isDirectory()) out.push(...files(p, skip));
    else out.push(p);
  }
  return out;
}

/**
 * The text with wrapped lines joined (a comment prefix at the start of a line dropped), so that a string of
 * several words is found across a line break; `lineAt` = the line number of a position.
 */
function joined(lines) {
  let text = '';
  const starts = [];
  for (const l of lines) {
    starts.push(text.length);
    text += `${l.replace(/^\s*(\/\/|\/?\*+|#|<!--)?\s*/, '').trimEnd()} `;
  }
  return { text: normal(text), lineAt: (at) => starts.findLastIndex((s) => s <= at) + 1 };
}

function checkList(path, lines) {
  const inName = normal(relative(ROOT, path));
  for (const p of list) if (inName.includes(p.norm)) hit(path, 0, `forbidden string in the file name (list line ${p.line})`);
  lines.forEach((l, i) => {
    const raw = l.toLowerCase();
    const norm = normal(l);
    for (const p of list) if (raw.includes(p.raw) || norm.includes(p.norm)) hit(path, i + 1, `forbidden string (list line ${p.line})`);
  });
  const words = list.filter((p) => /\s/.test(p.norm));
  if (!words.length || lines.length < 2) return;
  const all = joined(lines);
  for (const p of words) {
    for (let at = all.text.indexOf(p.norm); at >= 0; at = all.text.indexOf(p.norm, at + 1)) {
      const from = all.lineAt(at);
      if (all.lineAt(at + p.norm.length - 1) !== from) hit(path, from, `forbidden string over a line break (list line ${p.line})`);
    }
  }
}

const checkFile = (path, release) => check(path, readFileSync(path), release);

/** `name` = the path from the folder that is published. */
function checkName(path, name) {
  if (OLD_NAME.test(name.split(sep).join('/'))) hit(path, 0, 'old name of the app in the file name');
}

/** How often a program file holds "Shift" as one of the old names; its texts are in both encodings. */
function oldNamesIn(buf) {
  const here = new RegExp(OLD_NAME, 'y');
  let n = 0;
  for (const encoding of ['latin1', 'utf16le']) {
    const word = Buffer.from('Shift', encoding);
    const char = word.length / 5;
    for (let at = buf.indexOf(word); at >= 0; at = buf.indexOf(word, at + 1)) {
      const from = Math.max(at % char, at - 3 * char); // long enough for "AI-"
      here.lastIndex = (at - from) / char;
      if (here.test(buf.toString(encoding, from, at + 24 * char))) n++;
    }
  }
  return n;
}

/** `foreign` = the file of another project (koffi): it may name its author and its folders. */
function check(path, buf, release, foreign = false) {
  if (FONT_FILE.test(path) && !allowedFont(basename(path), release)) hit(path, 0, 'font file that is not in ALLOWED_FONTS');
  if (release && /\.map$/i.test(path)) hit(path, 0, 'source map in the release output');
  const binary = buf.subarray(0, 8192).includes(0);
  // a binary file: one "line" per text encoding, for the strings only
  const lines = binary ? [buf.toString('latin1'), buf.toString('utf8'), buf.toString('utf16le')] : buf.toString('utf8').split(/\r?\n/);
  checkList(path, lines);
  if (binary) return;
  const lock = basename(path) === 'package-lock.json';
  checkRealData(path, lines, release);
  lines.forEach((l, i) => {
    const theirs = foreign || (lock && /^\s*"deprecated": /.test(l)); // the lock file quotes what other projects say
    if (!theirs && (USER_PATH.test(l) || USER_SLUG.test(l))) hit(path, i + 1, 'user-folder path');
    if (!theirs) for (const m of l.matchAll(EMAIL)) if (!RESERVED_DOMAIN.test(m[1])) hit(path, i + 1, 'e-mail address');
    if (!release) return;
    if (/sourceMappingURL/i.test(l)) hit(path, i + 1, 'sourceMappingURL in the release output');
    if (FONT_DATA.test(l)) hit(path, i + 1, 'embedded font data in the release output');
    const norm = normal(l);
    for (const s of DEV_SWITCHES) if (l.includes(s)) hit(path, i + 1, `developer switch ${s} in the release output`);
    for (const s of DEV_MARKERS) if (norm.includes(normal(s))) hit(path, i + 1, `mock / smoke text in the release output (${s})`);
    for (const s of demoStrings) if (norm.includes(normal(s))) hit(path, i + 1, 'demo data in the release output');
    if (OLD_NAME.test(l)) hit(path, i + 1, 'old name of the app in the release output');
  });
}

/** Vite adds a hash to the names in the output: Name-Regular-B1c2D3e4.woff2 */
function allowedFont(name, release) {
  return ALLOWED_FONTS.some((f) => f === name || (release && name.startsWith(`${f.replace(FONT_FILE, '')}-`) && name.slice(name.lastIndexOf('.')) === f.slice(f.lastIndexOf('.'))));
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/**
 * The exe is Electron's with another icon, name, fuses and the checksum of app.asar in it. 250 MB of it are
 * not ours and hold short words by chance, so a private string counts when it is there more often than in
 * the original.
 */
function checkExe(path, original) {
  const text = (buf) => buf.toString('latin1').toLowerCase();
  const count = (hay, needle) => {
    let n = 0;
    for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) n++;
    return n;
  };
  const [exe, electron] = [path, original].map((p) => readFileSync(p));
  if (oldNamesIn(exe) > oldNamesIn(electron)) hit(path, 0, 'old name of the app in the exe');
  const mine = text(exe);
  let theirs = null;
  const names = DEV_SWITCHES.map((s) => ({ raw: s.toLowerCase(), what: `developer switch ${s} in the exe` }));
  for (const { raw, what } of [...names, ...list.map((p) => ({ raw: p.raw, what: `forbidden string (list line ${p.line})` }))]) {
    for (const encoding of ['utf8', 'utf16le']) {
      const needle = text(Buffer.from(raw, encoding));
      const n = count(mine, needle);
      if (n && n > count((theirs ??= text(electron)), needle)) hit(path, 0, what);
    }
  }
}

/** The packaged app: the folder of the exe, what is inside app.asar, and the installer. Returns the number of files. */
function checkPackage(dir) {
  const own = new Set(files(ELECTRON).filter((p) => basename(p) !== 'default_app.asar').map((p) => sha256(readFileSync(p))));
  const named = PACKAGED.map((p) => new RegExp(`^${p.split('*').map((s) => s.replace(/[.+()[\]{}|\\^$]/g, '\\$&')).join('[^/]+')}$`));
  const seen = [];
  const one = (path, buf) => {
    const name = relative(dir, path).split(sep).join('/');
    seen.push(name);
    checkName(path, name);
    if (own.has(sha256(buf))) return;
    if (!named.some((r) => r.test(name))) hit(path, 0, 'file that does not belong in the package (PACKAGED)');
    if (/^[^/]+\.exe$/.test(name)) checkExe(path, join(ELECTRON, 'electron.exe'));
    else if (name !== 'resources/app.asar') check(path, buf, true, name.includes('/node_modules/'));
  };
  for (const p of files(dir)) {
    one(p, readFileSync(p));
    if (relative(dir, p) !== join('resources', 'app.asar')) continue;
    for (const e of readAsar(p).entries) {
      if (e.link) hit(join(p, e.path), 0, 'link in the archive');
      else if (!e.unpacked) one(join(p, e.path), e.read());
    }
  }
  PACKAGED.forEach((p, i) => {
    if (!seen.some((name) => named[i].test(name))) hit(join(dir, p), 0, 'missing in the package');
  });
  if (seen.filter((name) => named[0].test(name)).length > 1) hit(dir, 0, 'more than one exe in the package');
  // scripts/dist.mjs puts the installer beside it. What is packed in there cannot be read, the names in its script can
  const beside = basename(dir) === 'win-unpacked' ? readdirSync(dirname(dir), { withFileTypes: true }).filter((e) => e.isFile()) : [];
  for (const { name } of beside) {
    const p = join(dirname(dir), name);
    checkName(p, name);
    if (/\.exe$/i.test(name) && oldNamesIn(readFileSync(p))) hit(p, 0, 'old name of the app in the installer');
    if (!/\.nsh$/i.test(name)) continue;
    readFileSync(p, 'utf8').split(/\r?\n/).forEach((l, i) => {
      if (OLD_NAME.test(l)) hit(p, i + 1, 'old name of the app in the installer script');
    });
  }
  return seen.length;
}

/** Account ids, conversation ids, titles and folders of every mock scenario. */
const demoStrings = new Set();
for (const name of SCENARIOS) {
  for (const a of buildScenario(name, FROZEN_NOW).accounts) {
    demoStrings.add(a.id);
    for (const t of a.tasks) for (const s of [t.id, t.title, t.cwd]) if (s) demoStrings.add(s);
  }
}

const hasOutput = existsSync(join(opt.out, 'main', 'main.cjs'));
if (!hasOutput && (opt.outGiven || opt.outputOnly)) fail(`no release build in ${shown(opt.out)} (run: npm run build)`);
for (const app of opt.apps) if (!existsSync(join(app, 'resources', 'app.asar'))) fail(`no packaged app in ${shown(app)} (run: npm run dist:test)`);
if (opt.apps.size && !existsSync(join(ELECTRON, 'electron.exe'))) fail('Electron is not downloaded yet (run: node node_modules/electron/install.js)');

// --release: nothing may be left out of the check
if (opt.release && !list.length) fail('--release needs the list of forbidden strings (--list <file> or env SHIFT_FORBIDDEN_LIST)');
if (opt.release && !hasOutput) fail(`--release needs a release build in ${shown(opt.out)} (run: npm run build)`);
if (opt.release && opt.outputOnly) fail('--release checks the tree too: leave out --output-only');

let treeCount = 0;
if (!opt.outputOnly) {
  const tree = files(ROOT, (p, e) => e.name === 'node_modules' || e.name === '.git' || p === opt.out || (e.parentPath === ROOT && e.isDirectory() && ignored.some((r) => r.test(e.name))));
  for (const f of tree) checkFile(f, false);
  treeCount = tree.length;
}
const output = hasOutput ? files(opt.out) : [];
for (const f of output) {
  checkFile(f, true);
  checkName(f, relative(opt.out, f));
}
const packaged = [...opt.apps].map((app) => `packaged app ${shown(app)} ${checkPackage(app)} files`);

const scope = [
  opt.outputOnly ? 'tree not checked' : `tree ${treeCount} files`,
  hasOutput ? `release output ${shown(opt.out)} ${output.length} files` : 'NO release output found, only the tree was checked',
  ...packaged,
  list.length ? `list of ${list.length} strings` : 'no list (generic rules only)',
].join(', ');
if (hits.length) {
  for (const h of hits) console.error(`HIT ${h}`);
  console.error(`check-clean: FAILED, ${hits.length} hit(s); ${scope}`);
  process.exitCode = 1;
} else console.log(`check-clean: OK; ${scope}`);
