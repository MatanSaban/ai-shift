// Builds the Windows installer of one channel (src/shared/brand.ts) out of a fresh release build.
//   node scripts/dist.mjs                   the public edition: never run or installed on a developer's PC
//   node scripts/dist.mjs --channel test    "AI-Shift Test", the same app beside it, for trying things out
//   --system-font                           use the Windows system font. Without this switch the release channel
//                                           stops when the files of the interface font are missing
//   --update-feed <file>                    test channel only, to try an update on this PC: where the app looks for new
//                                           versions, { "url": "http://127.0.0.1:<port>", "keys": [<public key>] }
//   --list <file>                           private strings for the last check (scripts/check-clean.mjs)
//   --for-inspection                        the release channel stops without that list, and while the publisher or
//                                           the copyright holder is not set. This builds it all the same, only to
//                                           look at the result: "INSPECTION" is in the name of the installer
// Result in dist-package/<channel>/: the installer, the packaged app (win-unpacked) and the generated part
// of the installer script. A release that passed every check gets checked.json beside it: without that,
// scripts/release.mjs does not sign it.
//
// Per user, no administrator rights, not signed. electron-builder would look for a certificate in the
// environment and can only edit an exe with a tool bundle that needs the right to create symbolic links;
// `signExecutable: false` switches off both: icon and version texts are then set in plain JavaScript.
import { getNsisPluginsPath } from 'app-builder-lib/out/toolsets/windows.js';
import builder from 'electron-builder';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { RELEASE_KEYS } from '../src/main/update/keys.ts';
import { brandOf } from '../src/shared/brand.ts';
import { afterPack, contents, FUSES, hasAppId, readFuses } from './after-pack.mjs';
import { readAsar } from './asar.mjs';
import { FONT_FILES, fontProblem, interfaceFont, ROOT, updateFeed } from './build-env.mjs';
import { forgetChecked, releaseProblem, updateProblem, writeChecked } from './release-gate.mjs';

let built = null; // the installer, once it is there: one that fails a check after that is not left behind

function fail(msg) {
  if (built) rmSync(built, { force: true });
  console.error(`dist: ${msg}`);
  process.exit(1);
}

/** NSIS 3.12, in the tool bundle that electron-builder downloads and checks (its default is a build of 2018). */
const NSIS = '1.2.1';

/** What the packaged app holds beside Electron itself. Everything else is left out. */
const FILES = [
  'package.json',
  // koffi is C code with ready-made binaries: these files are all that runs on Windows x64
  '!node_modules/koffi/!(package.json|index.cjs|LICENSE.txt|src)',
  '!node_modules/koffi/!(src)/**',
  '!node_modules/koffi/src/koffi/!(index.cjs|src)',
  '!node_modules/koffi/src/koffi/src/!(static.cjs)',
  '!node_modules/@koromix/koffi-win32-x64/README.md',
  '!node_modules/@koromix/koffi-win32-x64/win32_x64/!(koffi.node)',
];

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? (args[args.indexOf(name) + 1] ?? fail(`${name} needs a value`)) : null);
const channel = option('--channel') ?? 'release';
if (channel !== 'release' && channel !== 'test') fail('the channel is "release" or "test"');
forgetChecked(join(ROOT, 'dist-package', channel)); // before anything can stop this build: then the one before cannot be signed either
const brand = brandOf(channel);
const feedFile = option('--update-feed');
if (feedFile) process.env.SHIFT_UPDATE_FEED = resolve(feedFile); // for the builds below
let feed = null;
try { feed = updateFeed(channel); } catch (e) { fail(e.message); }
const noUpdates = updateProblem(brand, RELEASE_KEYS);
if (noUpdates) fail(noUpdates.stop);
if (args.includes('--system-font')) process.env.SHIFT_FONT = 'system'; // for the Vite build below
const font = interfaceFont();
const problem = fontProblem(channel, font, args.includes('--system-font'));
if (problem?.stop) fail(problem.stop);
if (problem?.warn) console.warn(`dist: WARNING, ${problem.warn}`);
// Started from a junction the current folder is the short way in; import.meta knows only the real path.
const root = realpathSync(process.cwd()) === realpathSync(ROOT) ? process.cwd() : ROOT;
const dist = channel === 'release' ? 'dist' : 'dist-test';
const out = join('dist-package', channel);
const script = join(root, out, 'installer.generated.nsh');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const electronVersion = JSON.parse(readFileSync(join(root, 'node_modules/electron/package.json'), 'utf8')).version;

const list = option('--list') ?? (process.env.SHIFT_FORBIDDEN_LIST?.trim() || null);
const inspection = channel === 'release' && args.includes('--for-inspection');
const open = releaseProblem(channel, { list, publisher: brand.publisher, license: readFileSync(join(root, 'LICENSE'), 'utf8') }, inspection);
if (open?.stop) fail(open.stop);
if (open?.warn) console.warn(`dist: WARNING, ${open.warn}`);
const beLoud = () => console.warn(`\n${'!'.repeat(80)}\n!!  INSPECTION BUILD: the checks of a release did not all pass. NEVER PUBLISH IT.\n${'!'.repeat(80)}\n`);
if (inspection) beLoud();
const installer = `${brand.installerName}-${inspection ? 'INSPECTION-' : ''}${version}.exe`;
if (!readFileSync(join(root, 'THIRD-PARTY-NOTICES.md'), 'utf8').includes(`| ${electronVersion} |`)) fail(`THIRD-PARTY-NOTICES.md does not name Electron ${electronVersion}`);

process.env.SHIFT_CHANNEL = channel;
process.env.SHIFT_DIST = dist;
process.env.ELECTRON_BUILDER_DISABLE_BUILD_CACHE = 'true'; // its key would need the signing tools
for (const name of Object.keys(process.env)) if (/^(WIN_)?CSC_|^AZURE_/i.test(name)) delete process.env[name];

/** Another script of this repo, or a tool of node_modules, in its own process. */
function run(file, ...rest) {
  const r = spawnSync(process.execPath, [join(root, file), ...rest], { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) fail(`${file} failed (${r.status ?? r.error?.message})`);
}

// After `npm ci` Electron itself is not there yet: its package fetches it on first use and compares it with the
// checksums it brings. The check at the end needs these files.
run('node_modules/electron/install.js');
rmSync(join(root, dist), { recursive: true, force: true });
rmSync(join(root, out), { recursive: true, force: true });
run('node_modules/vite/bin/vite.js', 'build');
run('scripts/build-main.mjs');

// electron-builder would start NSIS through the bundle's .cmd file, which loses the quotes inside its arguments.
process.env.ELECTRON_BUILDER_NSIS_DIR = dirname(await getNsisPluginsPath(NSIS));

await builder.build({
  projectDir: root,
  targets: builder.Platform.WINDOWS.createTarget('nsis', builder.Arch.x64),
  publish: 'never',
  config: {
    appId: brand.appId,
    productName: brand.productName,
    copyright: `Copyright (c) 2026 ${brand.publisher}`,
    directories: { output: out, buildResources: 'installer' },
    extraMetadata: { name: brand.packageName, productName: brand.productName, author: { name: brand.publisher }, ...(brand.homepageUrl && { homepage: brand.homepageUrl }) },
    files: [...FILES, { from: dist, to: 'dist' }],
    extraFiles: [{ from: 'LICENSE', to: 'LICENSE.txt' }, 'THIRD-PARTY-NOTICES.md'],
    asar: true,
    asarUnpack: ['**/*.node'],
    npmRebuild: false, // koffi brings its binary
    electronVersion,
    electronDownload: { checksums: JSON.parse(readFileSync(join(root, 'node_modules/electron/checksums.json'), 'utf8')) },
    electronLanguages: ['en-US', 'he'],
    afterPack: (context) => afterPack(context, brand, script),
    publish: null,
    toolsets: { nsis: NSIS },
    win: { icon: 'installer/icon.ico', executableName: brand.exeName, signExecutable: false, requestedExecutionLevel: 'asInvoker' },
    nsis: {
      oneClick: true,
      perMachine: false,
      include: script,
      installerHeaderIcon: 'installer/icon.ico',
      installerLanguages: ['en_US', 'he_IL'],
      artifactName: installer,
      uninstallDisplayName: brand.productName,
      createDesktopShortcut: false,
      createStartMenuShortcut: false, // installer.nsh makes it: this one would write over another program's
      deleteAppDataOnUninstall: false,
      packElevateHelper: false,
      differentialPackage: false, // an update is the whole installer (src/main/update)
    },
  },
});

built = join(root, out, installer);

// The result, looked at from outside.
const app = join(root, out, 'win-unpacked');
const exe = join(app, `${brand.exeName}.exe`);
if (!hasAppId(exe, brand)) fail('the exe does not hold the app id');
const fuses = await readFuses(exe);
const wrong = Object.keys(FUSES).filter((name) => fuses[name] !== FUSES[name]);
if (wrong.length) fail(`fuses are not as set: ${wrong.join(', ')}`);
const asar = readAsar(join(app, 'resources', 'app.asar'));
if (!readFileSync(exe).includes(`"value":"${asar.headerSha256}"`)) fail('the exe does not hold the checksum of app.asar');
const fonts = asar.entries.filter((e) => /\.woff2$/.test(e.path)).map((e) => e.path.slice(e.path.lastIndexOf('/') + 1));
const hasFont = (f) => fonts.some((name) => name.startsWith(`${f.slice(0, f.lastIndexOf('.'))}-`)); // Vite adds a hash
if (font.bundled ? !FONT_FILES.every(hasFont) : fonts.length) fail(`the package does not have the font it was built with: ${fonts.join(', ') || 'no font files'}`);
const listed = new Set([...readFileSync(script, 'utf8').matchAll(/^ {2}(?:Delete|RMDir) "\$INSTDIR\\(.*)"/gm)].map((m) => m[1]));
const { files, dirs } = contents(app);
const missing = [...files, ...dirs].filter((p) => !listed.has(p));
if (missing.length) fail(`the uninstaller does not know: ${missing.join(', ')}`);
// a release: everything the check before publishing looks at, the tree too
run('scripts/check-clean.mjs', channel === 'release' && list ? '--release' : '--output-only', '--package', join(out, 'win-unpacked'), ...(list ? ['--list', resolve(list)] : []));

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
console.log(`\n${brand.productName} ${version} (${channel} channel, Electron ${electronVersion})`);
console.log(`  installer  ${join(out, installer)}  ${mb(statSync(built).size)}`);
console.log(`  sha256     ${createHash('sha256').update(readFileSync(built)).digest('hex')}  (publish it beside the installer: it is not signed)`);
console.log(`  installed  ${files.length} files, ${mb(files.reduce((n, f) => n + statSync(join(app, f)).size, 0))}`);
console.log(`  font       ${font.says}`);
console.log(`  updates    ${feed ? `a try: from ${feed.url}, with a key of its own` : brand.updateUrl || 'looks for none'}`);
console.log(`  fuses      ${Object.entries(fuses).map(([name, on]) => `${name} ${on ? 'on' : 'off'}`).join(', ')}`);
console.log(`  app.asar   checksum in the exe: ${asar.headerSha256}`);
for (const e of asar.entries) console.log(`    ${String(e.size).padStart(9)}  ${e.path}${e.unpacked ? '  (unpacked)' : ''}`);
if (inspection) beLoud();
// The very last step: from here on `release.mjs sign` takes this installer. Never one that is only there to be looked at.
if (channel === 'release' && !inspection) writeChecked(join(root, out), installer);
