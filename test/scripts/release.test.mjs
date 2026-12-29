// Making a release: the key (scripts/release-key.mjs), signing and publishing (scripts/release.mjs), and what stops a
// build that could not be updated safely. Every key is made in the run and lies in a temp folder at most, GitHub is a
// function and a server on this PC, and the real key, the real program `gh` and the network are never touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { build } from 'esbuild';
import { tempDir } from '../engine/core/tmp.ts';
import { feedServer } from '../main/updates.ts';
import { asar } from './makeAsar.mjs';
import { defines, ROOT, updateFeed } from '../../scripts/build-env.mjs';
import { updateProblem, writeChecked } from '../../scripts/release-gate.mjs';
import { ask, KEY_FILE, newKey, openKey, publicHalf, readOptions } from '../../scripts/release-key.mjs';
import { ghProgram, publish, sign, startGh } from '../../scripts/release.mjs';
import { RELEASE_KEYS } from '../../src/main/update/keys.ts';
import { publicKey, readManifest } from '../../src/main/update/manifest.ts';
import { brandOf } from '../../src/shared/brand.ts';

const BRAND = brandOf('release');
const WORDS = 'six words out of a password manager';
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const quiet = () => undefined;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pemOf = (kind = 'ed25519', o = {}) => generateKeyPairSync(kind, o).privateKey.export({ type: 'pkcs8', format: 'pem' });

/** Answers one question after the other, and keeps them. */
function person(...answers) {
  const asked = [];
  return Object.assign(async (question) => {
    asked.push(question);
    assert.ok(answers.length, `not expected: ${question}`);
    return answers.shift();
  }, { asked });
}

/** A key file in a folder of its own: { file, half }. */
async function makeKey(locked = false) {
  const file = path.join(tempDir('shift-key-'), 'key.pem');
  return { file, half: await newKey({ file, locked, passphraseFrom: person(WORDS, WORDS), protect: quiet, say: quiet }) };
}

/** What scripts/dist.mjs leaves behind, as far as a release needs it. */
function releaseTree(key, o = {}) {
  const { version = '1.2.3', packed = version, installers = [`${BRAND.installerName}-${version}.exe`], program = `keys=["${key}"]` } = o;
  const root = tempDir('shift-release-');
  const dir = path.join(root, 'dist-package', 'release');
  fs.mkdirSync(path.join(dir, 'win-unpacked', 'resources'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version }));
  for (const f of installers) fs.writeFileSync(path.join(dir, f), 'MZ and the rest of an installer');
  if (installers.length) writeChecked(dir, installers.at(-1)); // the last step of dist.mjs
  fs.writeFileSync(path.join(dir, 'win-unpacked', 'resources', 'app.asar'), asar({ 'package.json': JSON.stringify({ version: packed }), 'dist/main/main.cjs': program }));
  fs.writeFileSync(path.join(dir, 'builder-debug.yml'), 'folders of this PC');
  const notes = path.join(root, 'notes.md');
  fs.writeFileSync(notes, 'What is new.\n');
  const at = (name) => path.join(dir, name);
  return { root, dir, notes, checked: at('checked.json'), installer: at(`${BRAND.installerName}-${version}.exe`), manifest: at('update.json'), sums: at(`${BRAND.installerName}-${version}.exe.sha256.txt`), files: () => fs.readdirSync(dir).filter((f) => f !== 'win-unpacked').sort() };
}

// ---- the key --------------------------------------------------------------------------------------------

test('the key: locked with what was typed twice, readable for this user only, and only the public half is shown', async () => {
  const file = path.join(tempDir('shift-key-'), 'new folder', 'key.pem');
  const said = [];
  const who = person(WORDS, WORDS);
  const half = await newKey({ file, passphraseFrom: who, say: (l) => said.push(l) }); // with the real icacls
  assert.equal(who.asked.length, 2);
  assert.ok(publicKey(half), 'as the app reads it');
  assert.ok(said.join('\n').includes(`'${half}',`), 'a line for keys.ts');
  const pem = fs.readFileSync(file, 'utf8');
  for (const secret of [WORDS, ...pem.split('\n').filter((l) => l.length > 20)]) assert.ok(!said.join('\n').includes(secret), 'nothing of the key or the passphrase is shown');
  assert.ok(!pem.includes(WORDS));

  const { key, locked } = await openKey(file, async () => WORDS);
  assert.deepEqual([locked, publicHalf(key)], [true, half]);
  await assert.rejects(openKey(file, async () => 'another one'), /does not open with this passphrase/);

  const rights = spawnSync(path.join(process.env.SystemRoot, 'System32', 'icacls.exe'), [file], { encoding: 'utf8' }).stdout;
  assert.deepEqual(rights.match(/:\([^\s]+\)/g), [':(F)'], 'one entry, not inherited');
});

test('the key: nothing is written over one that is there, into a repository, or with a passphrase that is short or mistyped', async () => {
  const dir = tempDir('shift-key-');
  const there = path.join(dir, 'there.pem');
  fs.writeFileSync(there, 'a key');
  const refused = (file, why, ...answers) => assert.rejects(newKey({ file, passphraseFrom: person(...answers), protect: quiet, say: quiet }), why);
  await refused(there, /there is a key already/);
  assert.equal(fs.readFileSync(there, 'utf8'), 'a key');

  const repo = tempDir('shift-key-');
  fs.mkdirSync(path.join(repo, '.git'));
  fs.symlinkSync(repo, path.join(dir, 'link'), 'junction');
  const outside = tempDir('shift-key-');
  fs.symlinkSync(outside, path.join(repo, 'link'), 'junction');
  for (const f of [path.join(repo, 'key.pem'), path.join(repo, 'a', 'b', 'key.pem'), path.join(dir, 'link', 'a', 'key.pem'), path.join(repo, 'link', 'key.pem'), path.join(ROOT, 'test', 'key.pem')]) await refused(f, /in a repository/);

  const file = path.join(dir, 'key.pem');
  await refused(file, /too short/, 'short');
  await refused(file, /not the same/, WORDS, `${WORDS}.`);
  await assert.rejects(newKey({ file, passphraseFrom: person(WORDS, WORDS), protect() { throw new Error('icacls did not work'); }, say: quiet }), /icacls/);
  fs.unlinkSync(path.join(dir, 'link'));
  fs.unlinkSync(path.join(repo, 'link'));
  assert.deepEqual([fs.readdirSync(dir), fs.readdirSync(repo), fs.readdirSync(outside)], [['there.pem'], ['.git'], []]);
  assert.equal(path.relative(os.homedir(), KEY_FILE), path.join('.ai-shift-release', 'update-key.pem'));
});

test('the key: without a passphrase only on purpose, with a warning and without a question', async () => {
  const file = path.join(tempDir('shift-key-'), 'key.pem');
  const said = [];
  const half = await newKey({ file, locked: false, passphraseFrom: person(), protect: quiet, say: (l) => said.push(l) });
  assert.match(said[0], /^WARNING: this key has no passphrase/);
  const { key, locked } = await openKey(file, person());
  assert.deepEqual([locked, publicHalf(key)], [false, half]);
});

test('a passphrase is typed by a person in a terminal window, and never shown', async () => {
  const shown = [];
  const output = Object.assign(new PassThrough(), { isTTY: true });
  output.on('data', (d) => shown.push(String(d)));
  const terminal = () => Object.assign(new PassThrough(), { isTTY: true, raw: [], setRawMode(on) { this.raw.push(on); } });
  const input = terminal();
  const answer = ask('Passphrase: ', { secret: true, input, output });
  input.write('hunter');
  input.write('3\b2'); // corrected
  input.write('\r');
  assert.equal(await answer, 'hunter2');
  assert.equal(shown.join(''), 'Passphrase: \n');
  assert.deepEqual(input.raw, [true, false], 'the terminal itself does not show it either, and works as before afterwards');

  const off = terminal();
  const called = ask('Passphrase: ', { secret: true, input: off, output });
  off.write('hun\u0003');
  await assert.rejects(called, /called off/);
  assert.ok(!shown.join('').includes('hun'));
  assert.throws(() => ask('Passphrase: ', { secret: true, input: new PassThrough(), output }), /a person in a terminal window/, 'not through a pipe');
  await assert.rejects(ask('Version: ', { input: new PassThrough().end(), output }), /called off/, 'nobody there');
});

test('the command lines: what is not known is refused', () => {
  const known = { values: ['--key'], switches: ['--no-passphrase'] };
  assert.deepEqual(readOptions(['--no-passphrase', '--key', 'D:\\k.pem'], known), { '--no-passphrase': true, '--key': 'D:\\k.pem' });
  for (const args of [['--key'], ['--key', '--no-passphrase'], ['--no-pasphrase'], ['D:\\k.pem']]) assert.throws(() => readOptions(args, known), /needs a value|unknown argument/);
});

// ---- sign -----------------------------------------------------------------------------------------------

test('sign: update.json and the sha256 beside the installer, and the app takes them; only a locked key asks', async () => {
  for (const locked of [true, false]) {
    const { file, half } = await makeKey(locked);
    const spare = publicHalf(generateKeyPairSync('ed25519').privateKey);
    const r = releaseTree(half);
    const who = locked ? person(WORDS) : person();
    const said = [];
    await sign({ root: r.root, keyFile: file, keys: [spare, half], passphraseFrom: who, say: (l) => said.push(l) });
    assert.equal(who.asked.length, locked ? 1 : 0);
    assert.deepEqual(r.files(), ['AI-Shift-Setup-1.2.3.exe', 'AI-Shift-Setup-1.2.3.exe.sha256.txt', 'builder-debug.yml', 'checked.json', 'update.json']);

    const bytes = fs.readFileSync(r.installer);
    const app = { app: BRAND.appId, installerName: BRAND.installerName, version: '1.2.2' };
    const m = readManifest(fs.readFileSync(r.manifest), [half], app);
    assert.deepEqual(m, { version: '1.2.3', file: 'AI-Shift-Setup-1.2.3.exe', size: bytes.length, sha512: createHash('sha512').update(bytes).digest('hex') });
    assert.throws(() => readManifest(fs.readFileSync(r.manifest), [half], { ...app, app: brandOf('test').appId }), /signed for another app/);
    assert.equal(fs.readFileSync(r.sums, 'utf8'), `${sha256(bytes)}  AI-Shift-Setup-1.2.3.exe\n`);
    for (const part of ['1.2.3', 'AI-Shift-Setup-1.2.3.exe', String(bytes.length), m.sha512, sha256(bytes)]) assert.ok(said.join('\n').includes(part), part);
    assert.equal(said.some((l) => /no passphrase/.test(l)), !locked);
  }
});

test('sign refuses what may not go out, and leaves nothing that publish would take, also when there was an older update.json', async () => {
  const { file, half } = await makeKey();
  const other = await makeKey();
  const locked = await makeKey(true);
  const rsa = path.join(tempDir('shift-key-'), 'rsa.pem');
  fs.writeFileSync(rsa, pemOf('rsa', { modulusLength: 2048 }));
  const broken = path.join(path.dirname(rsa), 'broken.pem');
  fs.writeFileSync(broken, 'nothing');
  const setup = (v) => `${BRAND.installerName}-${v}.exe`;
  const cases = [
    [{ installers: [`${BRAND.installerName}-INSPECTION-1.2.3.exe`] }, {}, /INSPECTION/],
    [{ installers: [setup('1.2.3'), `${BRAND.installerName}-INSPECTION-1.2.3.exe`] }, {}, /INSPECTION/],
    [{ installers: [setup('1.2.2')] }, {}, /package\.json is 1\.2\.3/],
    [{ installers: [setup('1.2.2'), setup('1.2.3')] }, {}, /no other installer/],
    [{ installers: [`${brandOf('test').installerName}-1.2.3.exe`] }, {}, /has to hold AI-Shift-Setup-1\.2\.3\.exe/],
    [{ installers: [] }, {}, /there is no installer/],
    [{ version: '1.2.3-beta' }, {}, /not three numbers/],
    [{ packed: '1.2.2' }, {}, /the app in .* is not version 1\.2\.3/],
    [{ program: 'keys=[]' }, {}, /the app in this installer does not know this key/],
    [{}, { keys: [other.half] }, /installed copies do not know this key/],
    [{}, { keyFile: rsa }, /not an Ed25519/],
    [{}, { keyFile: broken }, /holds no key/],
    [{}, { keyFile: path.join(path.dirname(rsa), 'none.pem') }, /there is no key/],
    [{}, { keyFile: locked.file, passphraseFrom: person('something else') }, /does not open with this passphrase/],
  ];
  for (const [tree, how, why] of cases) {
    const r = releaseTree(half, tree);
    for (const f of [r.manifest, r.sums]) fs.writeFileSync(f, 'of an earlier build');
    const files = r.files();
    await assert.rejects(sign({ root: r.root, keyFile: file, keys: [half], passphraseFrom: person(), say: quiet, ...how }), why);
    // what is wrong with the installer itself stops it before it touches anything: there `publish` stops for the same reason
    const now = r.files();
    if (now.length === files.length) await assert.rejects(publish({ root: r.root, commit: COMMIT, notes: r.notes, keys: [half], run: () => assert.fail('nothing is sent'), say: quiet }), why);
    else assert.deepEqual(now, files.filter((f) => f !== 'update.json' && !f.endsWith('.sha256.txt')));
  }
});

test('sign takes only the installer that passed the checks of a release: without word of it, or with word of other bytes, the build has to run again', async () => {
  const { file, half } = await makeKey();
  const passed = { file: 'AI-Shift-Setup-1.2.3.exe', size: 31, sha512: createHash('sha512').update('MZ and the rest of an installer').digest('hex') };
  assert.deepEqual(JSON.parse(fs.readFileSync(releaseTree(half).checked, 'utf8')), passed, 'what dist.mjs says');
  const say = (word) => (r) => fs.writeFileSync(r.checked, typeof word === 'string' ? word : JSON.stringify(word));
  const cases = {
    'no word of it': [(r) => fs.rmSync(r.checked), /nothing says that AI-Shift-Setup-1\.2\.3\.exe passed/],
    'built again since': [(r) => fs.writeFileSync(r.installer, 'MZ and the rest of another one.'), /made on another file/],
    'one byte more': [(r) => fs.appendFileSync(r.installer, 'x'), /made on another file/],
    'of the version before': [say({ ...passed, file: 'AI-Shift-Setup-1.2.2.exe' }), /made on another file/],
    'another size': [say({ ...passed, size: 32 }), /made on another file/],
    'another hash': [say({ ...passed, sha512: '0'.repeat(128) }), /made on another file/],
    'only a name': [say({ file: passed.file }), /made on another file/],
    'an empty file': [say(''), /nothing says/],
    'half a file': [say(JSON.stringify(passed).slice(0, 40)), /nothing says/],
    'null': [say('null'), /nothing says/],
    'a list': [say([passed]), /made on another file/],
  };
  for (const [what, [change, why]] of Object.entries(cases)) {
    const r = releaseTree(half);
    change(r);
    const before = r.files();
    const refused = (e) => why.test(e.message) && /Run the build again: npm run dist$/.test(e.message);
    await assert.rejects(sign({ root: r.root, keyFile: file, keys: [half], passphraseFrom: person(), say: quiet }), refused, what);
    assert.deepEqual(r.files(), before, `${what}: nothing is signed`);

    // a release that was signed is not published either, once the word is gone or another build has begun
    const later = releaseTree(half);
    await sign({ root: later.root, keyFile: file, keys: [half], say: quiet });
    change(later);
    await assert.rejects(publish({ root: later.root, commit: COMMIT, notes: later.notes, keys: [half], run: () => assert.fail('nothing is sent'), say: quiet }), refused, what);
  }
  const good = releaseTree(half);
  await sign({ root: good.root, keyFile: file, keys: [half], passphraseFrom: person(), say: quiet });
  assert.ok(fs.existsSync(good.manifest));
});

// ---- publish --------------------------------------------------------------------------------------------

test('publish: gh is started from its full path, out of a folder of PATH and never out of the current one', { skip: process.platform !== 'win32' }, (t) => {
  const [here, first, second, third, empty] = Array.from({ length: 5 }, () => fs.realpathSync.native(tempDir('shift-path-')));
  const put = (dir, name) => fs.writeFileSync(path.join(dir, name), ''); // nothing here can be started
  put(here, 'gh.exe');
  fs.mkdirSync(path.join(here, 'sub'));
  put(path.join(here, 'sub'), 'gh.exe');
  const before = process.cwd();
  process.chdir(here);
  t.after(() => process.chdir(before));
  for (const name of ['gh.cmd', 'gh.bat', 'gh.com', 'gh']) put(first, name);
  fs.mkdirSync(path.join(second, 'gh.exe'));
  put(third, 'gh.exe');
  const at = (dirs, name = 'PATH') => ghProgram({ [name]: dirs.join(';') });
  const right = path.join(third, 'gh.exe');
  assert.equal(at([third]), right);
  assert.equal(at([third], 'Path'), right, 'as Windows spells it');
  assert.equal(at([empty, first, second, third]), right, 'another file or a folder of that name is not it');
  assert.equal(at([`"${third}"`, empty]), right);
  assert.equal(at([` ${third}\\ `]), right);
  // the current folder, however PATH says it, and what depends on it
  const alsoHere = [
    '', '.', '.\\', here, `${here}\\`, here.toUpperCase(), here.replaceAll('\\', '/'), `${here}\\x\\..`,
    'sub', '.\\sub', `..\\${path.basename(here)}`, here.slice(0, 2), `${here.slice(0, 2)}sub`, here.slice(2), `${here.slice(2)}\\sub`,
  ];
  for (const dir of alsoHere) {
    assert.ok(fs.existsSync(dir ? `${dir}${dir === here.slice(0, 2) ? '' : '\\'}gh.exe` : 'gh.exe'), `${dir}: there is one`);
    assert.equal(at([dir, third]), right, dir);
  }
  for (const dirs of [[], alsoHere, [empty, first, second], ['%PATH%']]) assert.throws(() => at(dirs), /gh\.exe is in none of the folders of PATH/);
  assert.throws(() => ghProgram({}), /none of the folders/);

  const started = [];
  const answers = [{ status: 0, stdout: 'there' }, { status: 1 }, { error: new Error('EACCES') }];
  const run = startGh(right, (...args) => (started.push(args), answers.shift()));
  assert.equal(run('release', 'list', '--limit', '1'), 'there');
  assert.deepEqual(started[0].slice(0, 2), [right, ['release', 'list', '--limit', '1']]);
  assert.ok(!started[0][2].shell, 'without a shell');
  assert.throws(() => run('api', 'x'), /gh api x did not work \(1\)/);
  assert.throws(() => run('api', 'x'), /could not be started: EACCES/);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'scripts', 'release.mjs'), 'utf8'), /spawn(Sync)?\(\s*['"`]/, 'nothing by its bare name');
});

/** The program `gh` and the releases of the repository. `o` changes what they answer. */
function github(o = {}) {
  const calls = [];
  const draft = { assets: [] };
  const run = (...args) => {
    calls.push(args);
    const what = word(args);
    if (what === 'tags') return JSON.stringify((o.tags ?? []).map((ref) => ({ ref, object: { sha: 'f'.repeat(40), type: 'commit' } })));
    if (what === 'api') return JSON.stringify({ name: 'ai-shift', version: o.there ?? '1.2.3' });
    if (what === 'release list') return JSON.stringify(o.releases ?? []);
    if (what === 'release create') {
      draft.targetCommitish = args[args.indexOf('--target') + 1];
      draft.assets = args.slice(args.indexOf('--notes-file') + 2).map((f) => ({ name: path.basename(f), size: fs.statSync(f).size, digest: `sha256:${sha256(fs.readFileSync(f))}` }));
      return '';
    }
    if (what === 'release view') return JSON.stringify({ isDraft: true, ...draft, ...o.view?.(draft) });
    if (what === 'release edit') return void o.out?.() ?? '';
    return assert.fail(what);
  };
  return { run, calls, did: () => calls.map((c) => word(c).split(' ').at(-1)) };
}
const word = (args) => (args[0] !== 'api' ? args.slice(0, 2).join(' ') : args.at(-1).includes('/matching-refs/tags/') ? 'tags' : 'api');

/** A signed release and everything that `publish` needs. */
async function signed(o) {
  const { file, half } = await makeKey();
  const r = releaseTree(half, o);
  await sign({ root: r.root, keyFile: file, keys: [half], say: quiet });
  return { r, half, options: { root: r.root, commit: COMMIT, notes: r.notes, keys: [half], pause: async () => undefined, say: quiet } };
}

test('publish: a draft with three files, a look at it, the typed version, then public as the latest, and both files back as an installed copy gets them', async (t) => {
  const { r, half, options } = await signed();
  const feed = await feedServer(t);
  const out = () => {
    assert.deepEqual(feed.asked, [], 'nothing is asked for before it is out');
    let first = true; // GitHub needs a moment
    feed.files.set('/latest/download/update.json', (res) => {
      const body = first ? '{ "of": "the version before" }' : fs.readFileSync(r.manifest);
      first = false;
      res.writeHead(200).end(body);
    });
    feed.files.set('/download/v1.2.3/AI-Shift-Setup-1.2.3.exe', (res) => res.writeHead(302, { location: '/files/1' }).end());
    feed.files.set('/files/1', fs.readFileSync(r.installer));
  };
  const hub = github({ out, releases: [{ tagName: 'v1.2.2', isDraft: false }, { tagName: 'v1.3.0', isDraft: true }, { tagName: 'notes', isDraft: false }], tags: ['refs/tags/v1.2.30', 'refs/tags/v1.2.3-old'] });
  const said = [];
  const who = person(' 1.2.3 ');
  const answer = (question) => {
    // what everybody will read is on the screen before the person decides
    assert.ok(said.some((l) => l.includes('What is new, as everybody will read it:\n\nWhat is new.\n')), said.join('\n'));
    assert.ok(said.includes('GitHub has the three files with the same SHA-256 as here.'));
    return who(question);
  };
  assert.equal(await publish({ ...options, source: { url: feed.url, keys: [half], feed: true }, run: hub.run, answer, say: (l) => said.push(l) }), true);

  const repo = ['--repo', 'MatanSaban/ai-shift'];
  assert.deepEqual(hub.calls, [
    ['api', '-H', 'Accept: application/vnd.github.raw+json', `repos/MatanSaban/ai-shift/contents/package.json?ref=${COMMIT}`],
    ['release', 'list', ...repo, '--limit', '100', '--json', 'tagName,isDraft'],
    ['api', 'repos/MatanSaban/ai-shift/git/matching-refs/tags/v1.2.3'],
    ['release', 'create', 'v1.2.3', ...repo, '--draft', '--target', COMMIT, '--title', 'AI-Shift 1.2.3', '--notes-file', r.notes, r.installer, r.manifest, r.sums],
    ['release', 'view', 'v1.2.3', ...repo, '--json', 'isDraft,targetCommitish,assets'],
    ['release', 'edit', 'v1.2.3', ...repo, '--draft=false', '--latest'],
  ]);
  assert.equal(who.asked.length, 1);
  assert.deepEqual(feed.asked, ['/latest/download/update.json', '/latest/download/update.json', '/download/v1.2.3/AI-Shift-Setup-1.2.3.exe', '/files/1']);
  for (const h of feed.headers) assert.deepEqual([h.cookie, h.authorization, h['user-agent']], [undefined, undefined, 'AI-Shift'], 'without a sign-in');
  assert.match(said.at(-1), /v1\.2\.3 is out\..*exactly as they were signed/);
});

test('publish stops before anything is sent: files that are not signed for this version, a commit that is not its source, a version that is out', async () => {
  const stops = async (change, how, why, hub = github()) => {
    const { r, options } = await signed();
    change(r);
    await assert.rejects(publish({ ...options, ...how(r), run: hub.run, answer: person() }), why);
    assert.ok(!hub.did().includes('create') && !hub.did().includes('edit'), hub.did().join());
  };
  const none = () => ({});
  await stops((r) => { fs.appendFileSync(r.installer, 'x'); writeChecked(r.dir, path.basename(r.installer)); }, none, /belongs to another installer/); // built again, and not signed again
  await stops((r) => fs.rmSync(r.manifest), none, /not signed yet/);
  await stops((r) => fs.rmSync(r.sums), none, /not signed yet/);
  await stops((r) => fs.appendFileSync(r.sums, 'x'), none, /belongs to another installer/);
  await stops((r) => fs.writeFileSync(r.manifest, fs.readFileSync(r.manifest, 'utf8').replace('1.2.3', '1.2.4')), none, /no valid signature/);
  await stops(quiet, () => ({ keys: RELEASE_KEYS }), /no valid signature/);
  for (const commit of [undefined, '0123456', `${COMMIT}0`, 'main']) await stops(quiet, () => ({ commit }), /whole id of the commit/);
  await stops((r) => fs.writeFileSync(r.notes, ' \n'), none, /--notes needs a file/);
  await stops(quiet, () => ({ notes: undefined }), /--notes needs a file/);
  await stops(quiet, none, /package\.json says version 1\.2\.2/, github({ there: '1.2.2' }));
  await stops(quiet, none, /a draft v1\.2\.3 on GitHub already/, github({ releases: [{ tagName: 'v1.2.3', isDraft: true }] }));
  await stops(quiet, none, /v1\.2\.3 is out already/, github({ releases: [{ tagName: 'v1.2.3', isDraft: false }] }));
  await stops(quiet, none, /v1\.10\.0 is out already: no installed copy/, github({ releases: [{ tagName: 'v1.10.0', isDraft: false }] }));
  // a tag without a release: the release would belong to the commit of that tag, whichever it is
  await stops(quiet, none, /there is a tag v1\.2\.3 on GitHub already/, github({ tags: ['refs/tags/v1.2.3'] }));
  await stops(quiet, none, /there is a tag v1\.2\.3 on GitHub already/, github({ tags: ['refs/tags/v1.2.3-old', 'refs/tags/v1.2.3', 'refs/tags/v1.2.30'] }));
});

test('publish: where GitHub gives no SHA-256 of a file it says that only the size was compared', async () => {
  const named = (which) => (d) => ({ assets: d.assets.map((a, i) => (which.includes(i) ? { ...a, digest: null } : a)) });
  for (const [view, note] of [
    [named([0, 1, 2]), 'Note: GitHub says no SHA-256 for AI-Shift-Setup-1.2.3.exe, update.json, AI-Shift-Setup-1.2.3.exe.sha256.txt. Only the size was compared there.'],
    [named([1]), 'Note: GitHub says no SHA-256 for update.json. Only the size was compared there.'],
    [(d) => ({ assets: d.assets.map(({ digest: _, ...a }) => a) }), /^Note: .*Only the size/],
  ]) {
    const { options } = await signed();
    const said = [];
    assert.equal(await publish({ ...options, run: github({ view }).run, answer: person('no'), say: (l) => said.push(l) }), false);
    assert.ok(said.some((l) => (typeof note === 'string' ? l === note : note.test(l))), said.join('\n'));
    assert.ok(!said.some((l) => /same SHA-256/.test(l)));
  }
});

test('publish: a draft that is not what was sent, or a version that is not typed, stays a draft', async () => {
  const wrong = [
    (d) => ({ assets: d.assets.slice(1) }),
    (d) => ({ assets: [...d.assets, { name: 'builder-debug.yml', size: 1 }] }),
    (d) => ({ assets: d.assets.map((a, i) => (i ? a : { ...a, size: a.size - 1 })) }),
    (d) => ({ assets: d.assets.map((a, i) => (i ? a : { ...a, digest: `sha256:${'0'.repeat(64)}` })) }),
    () => ({ targetCommitish: 'main' }),
    () => ({ isDraft: false }),
  ];
  for (const view of wrong) {
    const { options } = await signed();
    const hub = github({ view });
    await assert.rejects(publish({ ...options, run: hub.run, answer: person() }), /not what was sent/);
    assert.deepEqual(hub.did(), ['api', 'list', 'tags', 'create', 'view']);
  }
  for (const answer of [person('1.2.4'), person('yes'), person(''), async () => { throw new Error('called off'); }]) {
    const { options } = await signed();
    const hub = github();
    const said = [];
    assert.equal(await publish({ ...options, run: hub.run, answer, say: (l) => said.push(l) }), false);
    assert.deepEqual(hub.did(), ['api', 'list', 'tags', 'create', 'view']);
    assert.match(said.at(-1), /^Not published\. The draft v1\.2\.3 stays/);
  }
});

test('publish: when something else comes back, it says that the release is out and what is wrong', async (t) => {
  const bad = [
    [(feed) => feed.files.delete('/latest/download/update.json'), /IS PUBLISHED, but .*the server answered 404/],
    [(feed) => feed.files.set('/latest/download/update.json', Buffer.from('{}')), /IS PUBLISHED, but .*another file/],
    [(feed, r) => feed.files.set('/download/v1.2.3/AI-Shift-Setup-1.2.3.exe', Buffer.alloc(fs.statSync(r.installer).size)), /IS PUBLISHED, but .*not the one that was signed/],
    [(feed) => feed.files.set('/download/v1.2.3/AI-Shift-Setup-1.2.3.exe', Buffer.from('short')), /IS PUBLISHED, but .*another length/],
  ];
  for (const [spoil, why] of bad) {
    const { r, half, options } = await signed();
    const feed = await feedServer(t);
    feed.files.set('/latest/download/update.json', fs.readFileSync(r.manifest));
    feed.files.set('/download/v1.2.3/AI-Shift-Setup-1.2.3.exe', fs.readFileSync(r.installer));
    spoil(feed, r);
    await assert.rejects(publish({ ...options, source: { url: feed.url, keys: [half], feed: true }, run: github().run, answer: person('1.2.3') }), why);
  }
});

// ---- the build ------------------------------------------------------------------------------------------

const withEnv = async (env, run) => {
  const before = Object.keys(env).map((k) => [k, process.env[k]]);
  Object.assign(process.env, env);
  try {
    return await run();
  } finally {
    for (const [k, v] of before) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
};
const feedFile = (content) => {
  const file = path.join(tempDir('shift-feed-'), 'feed.json');
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
};
const TRY = { url: 'http://127.0.0.1:7999', keys: [publicHalf(generateKeyPairSync('ed25519').privateKey)] };

test('update, row 18: only a test build takes a feed, and only one on this PC with a key', async () => {
  const read = (channel, content) => withEnv({ SHIFT_UPDATE_FEED: content === null ? '' : feedFile(content) }, () => updateFeed(channel));
  assert.equal(await read('test', null), null);
  assert.equal(await read('release', null), null);
  assert.deepEqual(await read('test', { ...TRY, more: 1 }), TRY);
  await assert.rejects(read('release', TRY), /test channel only/);
  for (const url of ['https://127.0.0.1:7999', 'http://localhost:7999', 'http://127.0.0.1', 'http://127.0.0.1:7999/', 'http://127.0.0.1:7999/x', 'http://127.0.0.1:7999@example.com', 'http://192.168.1.5:7999', 'https://github.com/a/b/releases', '', 7, undefined]) await assert.rejects(read('test', { ...TRY, url }), /"url" of the update feed/, String(url));
  for (const keys of [undefined, [], 'x', [''], ['x'], [7], [...TRY.keys, 'x']]) await assert.rejects(read('test', { ...TRY, keys }), /"keys" of the update feed/, String(keys));
  for (const nothing of ['', 'x', 'null']) await assert.rejects(read('test', nothing));
  await assert.rejects(withEnv({ SHIFT_UPDATE_FEED: 'D:\\none.json' }, () => updateFeed('test')), /ENOENT/);
});

test('update, row 18: what a build is told is where its app looks', async () => {
  const source = (env) => withEnv(env, async () => {
    const out = await build({ entryPoints: [path.join(ROOT, 'src/main/update/keys.ts')], bundle: true, write: false, format: 'esm', platform: 'node', define: defines(false), logLevel: 'silent' });
    return (await import(`data:text/javascript,${encodeURIComponent(out.outputFiles[0].text)}`)).updateSource();
  });
  assert.deepEqual(await source({ SHIFT_CHANNEL: 'test', SHIFT_UPDATE_FEED: feedFile(TRY) }), { ...TRY, feed: true });
  assert.equal(await source({ SHIFT_CHANNEL: 'test', SHIFT_UPDATE_FEED: '' }), null);
  assert.deepEqual(await source({ SHIFT_CHANNEL: 'release', SHIFT_UPDATE_FEED: '' }), { url: 'https://github.com/MatanSaban/ai-shift/releases', keys: RELEASE_KEYS, feed: false });
  await assert.rejects(source({ SHIFT_CHANNEL: 'release', SHIFT_UPDATE_FEED: feedFile(TRY) }), /test channel only/);
});

test('update, row 18: an edition that looks for new versions is not built without a key that works', () => {
  assert.equal(updateProblem(brandOf('release'), RELEASE_KEYS), null);
  assert.equal(updateProblem(brandOf('test'), []), null, 'looks for none');
  assert.match(updateProblem(brandOf('release'), []).stop, /has no key/);
  for (const bad of ['', 'x', RELEASE_KEYS[0].slice(0, -4), publicHalf(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey)]) assert.match(updateProblem(brandOf('release'), [...RELEASE_KEYS, bad]).stop, /no Ed25519/, bad);
});

test('update, row 18: scripts/dist.mjs really stops, also when the build is only for looking at it', () => {
  // a copy as in font.test.mjs: there the missing font would stop the build as well, should this not
  const dir = tempDir('shift-feed-');
  for (const p of ['scripts', 'src/shared', 'src/main/update', 'src/engine/claude/autoContinue/entries.ts', 'package.json', 'LICENSE', 'THIRD-PARTY-NOTICES.md']) fs.cpSync(path.join(ROOT, p), path.join(dir, p), { recursive: true });
  const modules = path.join(dir, 'node_modules');
  fs.symlinkSync(path.join(ROOT, 'node_modules'), modules, 'junction');
  const dist = (...args) => {
    const r = spawnSync(process.execPath, [path.join(dir, 'scripts', 'dist.mjs'), ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, SHIFT_UPDATE_FEED: '' } });
    assert.equal(r.status, 1, r.stderr);
    return r.stderr;
  };
  // an earlier release build left an installer that could be signed
  const folder = path.join(dir, 'dist-package', 'release');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'setup.exe'), 'MZ');
  writeChecked(folder, 'setup.exe');
  try {
    assert.match(dist('--channel', 'test', '--update-feed', feedFile({ ...TRY, url: 'http://example.com' })), /dist: the "url" of the update feed/);
    assert.deepEqual(fs.readdirSync(folder).sort(), ['checked.json', 'setup.exe'], 'a test build is none of its business');
    assert.match(dist('--update-feed', feedFile(TRY), '--for-inspection'), /dist: SHIFT_UPDATE_FEED \(--update-feed\) is for the test channel only/);
    assert.deepEqual(fs.readdirSync(folder), ['setup.exe'], 'a release build that stops at once: nothing says any more that the earlier one passed');
    const keys = path.join(dir, 'src', 'main', 'update', 'keys.ts');
    fs.writeFileSync(keys, fs.readFileSync(keys, 'utf8').replace(`['${RELEASE_KEYS[0]}']`, '[]'));
    assert.match(dist('--for-inspection'), /dist: this edition looks for new versions at https:\/\/github\.com\/.*has no key/);
  } finally {
    fs.rmdirSync(modules); // the link only, before the folder is removed
  }
});

test('scripts/dist.mjs gives its word for an installer as the very last step, after every check, and never for an inspection or a test build', () => {
  // the script itself downloads Electron and builds: only its text can be looked at here
  const lines = fs.readFileSync(path.join(ROOT, 'scripts', 'dist.mjs'), 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('//'));
  const at = (part) => {
    const found = lines.flatMap((l, i) => (l.includes(part) && !l.startsWith('import ') ? [i] : []));
    assert.equal(found.length, 1, `${part}: once`);
    return found[0];
  };
  assert.equal(at('writeChecked('), lines.length - 1);
  assert.equal(lines.at(-1), "if (channel === 'release' && !inspection) writeChecked(join(root, out), installer);");
  assert.ok(at("run('scripts/check-clean.mjs', channel === 'release' && list ? '--release'") < lines.length - 1);
  // taken back before the first thing that can stop a build of that channel
  const forget = at('forgetChecked(');
  assert.ok(lines[forget - 1].startsWith("if (channel !== 'release' && channel !== 'test') fail("), lines[forget - 1]);
  assert.ok(lines.findIndex((l) => l.includes("option('--update-feed')")) > forget);
});
