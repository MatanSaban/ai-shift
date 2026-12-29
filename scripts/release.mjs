// The two steps after the installer of a release was built (scripts/dist.mjs):
//
//   node scripts/release.mjs sign [--key <file>]
//       Signs the installer in dist-package/release, when it is the one that passed every check of the build
//       (release-gate.mjs). Beside it come update.json, which the installed copies ask for
//       (src/main/update/manifest.ts), and <installer>.sha256.txt, for people who download by hand. A key that is
//       locked asks for its passphrase in the terminal: that is typed by the person whom the key belongs to.
//
//   node scripts/release.mjs publish --commit <id> --notes <file>
//       Puts the three files on GitHub, with the GitHub program `gh` and its sign-in: first as a draft that nobody
//       sees, and after a look at it, at the text about what is new and the typed version for everybody. Then it gets
//       update.json and the installer back in the way an installed copy does, without a sign-in, and checks both.
//
// `sign` needs no network and `publish` no key. Both look at the files as an installed copy would: with the same code
// and the same public keys. There is no way back to a lower version: a bad release is mended by a higher one.
import { spawnSync } from 'node:child_process';
import { createHash, sign as signBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fetchExactly, fetchSmall } from '../src/main/update/fetch.ts';
import { installerUrl, manifestUrl, RELEASE_KEYS, updateSource } from '../src/main/update/keys.ts';
import { FORMAT, isNewer, isVersion, MAX_INSTALLER, MAX_MANIFEST, readManifest } from '../src/main/update/manifest.ts';
import { brandOf } from '../src/shared/brand.ts';
import { readAsar } from './asar.mjs';
import { ROOT } from './build-env.mjs';
import { checkedProblem } from './release-gate.mjs';
import { ask, isStarted, KEY_FILE, openKey, publicHalf, readOptions } from './release-key.mjs';

const BRAND = brandOf('release');
const REPO = new URL(BRAND.repositoryUrl).pathname.slice(1);
const FOLDER = join('dist-package', 'release');
/** GitHub needs a moment until "latest" is the new release: so often it is asked, with this pause. */
const TRIES = 12;
const PAUSE_MS = 5000;

const hash = (name, bytes) => createHash(name).update(bytes).digest('hex');

/** The one installer of the release build and what is in its app. Throws when it is not one that may go out. */
function builtRelease(root) {
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (!isVersion(version)) throw new Error(`the version in package.json is "${version}", not three numbers: no installed copy would take it`);
  const dir = join(root, FOLDER);
  const installers = existsSync(dir) ? readdirSync(dir).filter((f) => /\.exe$/i.test(f)) : [];
  if (!installers.length) throw new Error(`there is no installer in ${FOLDER} (scripts/dist.mjs builds it)`);
  if (installers.some((f) => /inspection/i.test(f))) throw new Error('an INSPECTION build is never published: the checks of a release did not all pass');
  const file = `${BRAND.installerName}-${version}.exe`;
  if (installers.length > 1 || installers[0] !== file) throw new Error(`the version in package.json is ${version}, so ${FOLDER} has to hold ${file} and no other installer; it holds ${installers.join(', ')}`);
  const bytes = readFileSync(join(dir, file));
  if (!bytes.length || bytes.length > MAX_INSTALLER) throw new Error(`${file} has ${bytes.length} bytes: no installed copy would take it`);
  const what = { file, size: bytes.length, sha512: hash('sha512', bytes) };
  const unchecked = checkedProblem(dir, what);
  if (unchecked) throw new Error(unchecked);

  const asar = readAsar(join(dir, 'win-unpacked', 'resources', 'app.asar'));
  const inside = (path) => asar.entries.find((e) => e.path === path)?.read().toString('utf8') ?? '';
  if (JSON.parse(inside('package.json') || '{}').version !== version) throw new Error(`the app in ${FOLDER} is not version ${version}: build the installer again`);
  return {
    version, ...what, sha256: hash('sha256', bytes),
    program: inside('dist/main/main.cjs'),
    installer: join(dir, file), manifest: join(dir, 'update.json'), sums: join(dir, `${file}.sha256.txt`),
  };
}

/** What has to stand in <installer>.sha256.txt: the format of `sha256sum`. */
const sumsOf = (r) => `${r.sha256}  ${r.file}\n`;

/** The three files of a signed release, read from the disk. Throws unless an installed copy would take them. */
function signedRelease(root, keys) {
  const r = builtRelease(root);
  if (!existsSync(r.manifest) || !existsSync(r.sums)) throw new Error('the installer is not signed yet: node scripts/release.mjs sign');
  const raw = readFileSync(r.manifest);
  const m = readManifest(raw, keys, { app: BRAND.appId, installerName: BRAND.installerName, version: '0.0.0' });
  if (m?.version !== r.version || m.file !== r.file || m.size !== r.size || m.sha512 !== r.sha512 || readFileSync(r.sums, 'utf8') !== sumsOf(r)) throw new Error('update.json or the sha256 file belongs to another installer: sign it again');
  return { ...r, raw };
}

const show = (r, say) => {
  say(`${BRAND.productName} ${r.version}`);
  say(`  file     ${r.file}`);
  say(`  size     ${r.size} bytes (${(r.size / 1024 / 1024).toFixed(1)} MB)`);
  say(`  sha256   ${r.sha256}`);
  say(`  sha512   ${r.sha512}`);
};

export async function sign({ root = ROOT, keyFile = KEY_FILE, keys = RELEASE_KEYS, passphraseFrom = (question) => ask(question, { secret: true }), say = console.log } = {}) {
  const r = builtRelease(root);
  for (const old of [r.manifest, r.sums]) rmSync(old, { force: true });
  show(r, say);
  const { key, locked } = await openKey(keyFile, passphraseFrom);
  const half = publicHalf(key);
  if (!keys.includes(half)) throw new Error('installed copies do not know this key: its public half is not in RELEASE_KEYS (src/main/update/keys.ts)');
  // else this version would never take the next one
  if (!r.program.includes(half)) throw new Error('the app in this installer does not know this key: it was built before the key was in src/main/update/keys.ts. Build it again');
  if (!locked) say('Note: this key has no passphrase. Whoever can read its file can sign an update.');

  const signed = JSON.stringify({ format: FORMAT, app: BRAND.appId, version: r.version, file: r.file, size: r.size, sha512: r.sha512 });
  try {
    writeFileSync(r.manifest, `${JSON.stringify({ signed, signature: signBytes(null, Buffer.from(signed), key).toString('base64') }, null, 2)}\n`);
    writeFileSync(r.sums, sumsOf(r));
    signedRelease(root, keys);
  } catch (e) {
    for (const f of [r.manifest, r.sums]) rmSync(f, { force: true });
    throw e;
  }
  say(`Signed and checked. Beside the installer: ${basename(r.manifest)}, ${basename(r.sums)}`);
}

const isFile = (path) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * Where the GitHub program is. Started by its bare name, Windows would look for it in the current folder before it looks
 * in PATH (src/engine/systemTools.ts), and what is started here acts with the owner's sign-in to GitHub. So: the first
 * folder of PATH that has it, of those that mean the same place wherever this is started, and never the current one.
 */
export function ghProgram(env = process.env) {
  const dirs = (env.PATH ?? env.Path ?? '').split(';').map((d) => d.trim().replace(/^"(.*)"$/, '$1'));
  const here = (d) => resolve(d).toLowerCase() === process.cwd().toLowerCase();
  const file = dirs.filter((d) => /^[a-z]:[\\/]/i.test(d) && !here(d)).map((d) => join(d, 'gh.exe')).find(isFile);
  if (!file) throw new Error('the GitHub program gh.exe is in none of the folders of PATH');
  return file;
}

/** Returns a function that starts `gh` with its arguments, and answers with what that printed. */
export const startGh = (program = ghProgram(), start = spawnSync) => (...args) => {
  const r = start(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (r.error) throw new Error(`the GitHub program gh could not be started: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} did not work (${r.status})`);
  return r.stdout;
};

/** The transport of an installed copy (src/main/update/fetch.ts), with the network code of Node. */
async function request(url, signal) {
  const res = await fetch(url, { redirect: 'manual', signal, headers: { 'User-Agent': BRAND.productName, 'Accept-Encoding': 'identity' } });
  const length = res.headers.get('content-length');
  return { status: res.status, location: res.headers.get('location'), length: length === null ? null : Number(length), body: res.body ?? [] };
}

/** Gets the published release as an installed copy does, and compares it with the files that were signed. */
async function cameBack(r, source, pause, say) {
  const o = { request, feed: source.feed ? source.url : null, signal: AbortSignal.timeout(15 * 60_000) };
  const address = manifestUrl(source);
  for (let n = 1, why = ''; ; n++) {
    try {
      if ((await fetchSmall(address, MAX_MANIFEST, o)).equals(r.raw)) break;
      why = 'it is another file, perhaps still the one of the version before';
    } catch (e) {
      why = e.message;
    }
    if (n === TRIES) throw new Error(`${address} does not give the update.json that was signed: ${why}`);
    say('Waiting for GitHub...');
    await pause(PAUSE_MS);
  }
  const sha512 = createHash('sha512');
  await fetchExactly(installerUrl(source, r.version, r.file), r.size, async (piece) => void sha512.update(piece), o);
  if (sha512.digest('hex') !== r.sha512) throw new Error('the installer that comes back is not the one that was signed');
}

/** Returns whether the release is out. `run` = `gh`; `source` = where the installed copies look. */
export async function publish({ root = ROOT, commit, notes, keys = RELEASE_KEYS, source = updateSource(BRAND, null), run = startGh(), answer = (question) => ask(question), pause = sleep, say = console.log }) {
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('--commit needs the whole id of the commit, 40 characters');
  const news = notes && existsSync(notes) ? readFileSync(notes, 'utf8').trim() : '';
  if (!news) throw new Error('--notes needs a file with what is new in this version');
  const r = signedRelease(root, keys);
  const tag = `v${r.version}`;
  show(r, say);

  // the commit is on GitHub, and it is the one of this version
  const there = JSON.parse(run('api', '-H', 'Accept: application/vnd.github.raw+json', `repos/${REPO}/contents/package.json?ref=${commit}`)).version;
  if (there !== r.version) throw new Error(`in commit ${commit} package.json says version ${there}, not ${r.version}`);
  for (const { tagName, isDraft } of JSON.parse(run('release', 'list', '--repo', REPO, '--limit', '100', '--json', 'tagName,isDraft'))) {
    if (tagName === tag) throw new Error(isDraft ? `there is a draft ${tag} on GitHub already, from an earlier try: look at it and delete it there` : `${tag} is out already. What is published is never replaced: a new version needs a higher number`);
    if (!isDraft && isVersion(tagName.slice(1)) && !isNewer(r.version, tagName.slice(1))) throw new Error(`${tagName} is out already: no installed copy would take ${tag} after it`);
  }
  // A tag that is there wins over --target: the release would belong to its commit. (The answer has every tag that begins like this one.)
  if (JSON.parse(run('api', `repos/${REPO}/git/matching-refs/tags/${tag}`)).some(({ ref }) => ref === `refs/tags/${tag}`)) throw new Error(`there is a tag ${tag} on GitHub already, and the release would belong to its commit, whichever that is. Look at it and delete it there, or take a higher number`);

  const files = [r.installer, r.manifest, r.sums];
  run('release', 'create', tag, '--repo', REPO, '--draft', '--target', commit, '--title', `${BRAND.productName} ${r.version}`, '--notes-file', notes, ...files);
  const draft = JSON.parse(run('release', 'view', tag, '--repo', REPO, '--json', 'isDraft,targetCommitish,assets'));
  const arrived = files.every((f) => {
    const bytes = readFileSync(f);
    const a = draft.assets.find((x) => x.name === basename(f));
    return a?.size === bytes.length && (!a.digest || a.digest === `sha256:${hash('sha256', bytes)}`);
  });
  if (draft.isDraft !== true || draft.targetCommitish !== commit || draft.assets.length !== files.length || !arrived) throw new Error(`the draft ${tag} on GitHub is not what was sent. It is not published: delete it there`);

  const bySize = draft.assets.filter((a) => !a.digest).map((a) => a.name);
  say(bySize.length ? `Note: GitHub says no SHA-256 for ${bySize.join(', ')}. Only the size was compared there.` : 'GitHub has the three files with the same SHA-256 as here.');
  say(`\nWhat is new, as everybody will read it:\n\n${news}\n`);
  say(`The draft ${tag} is on GitHub, with its three files. Published, it goes to every installed copy, and cannot be taken back.`);
  const typed = await answer('Type the version to publish it: ').catch(() => '');
  if (typed.trim() !== r.version) {
    say(`Not published. The draft ${tag} stays on GitHub, where only you see it: delete it there before the next try.`);
    return false;
  }
  signedRelease(root, keys); // still the files that were sent
  run('release', 'edit', tag, '--repo', REPO, '--draft=false', '--latest');
  try {
    await cameBack(r, source, pause, say);
  } catch (e) {
    throw new Error(`${tag} IS PUBLISHED, but the check afterwards did not pass: ${e.message}. Installed copies refuse what is not signed for them; look at the release on GitHub`);
  }
  say(`${tag} is out. update.json and the installer came back from GitHub without a sign-in, exactly as they were signed.`);
  return true;
}

if (isStarted(import.meta.filename)) {
  try {
    const [step, ...args] = process.argv.slice(2);
    if (step === 'sign') {
      const o = readOptions(args, { values: ['--key'] });
      await sign({ keyFile: resolve(o['--key'] ?? KEY_FILE) });
    } else if (step === 'publish') {
      const o = readOptions(args, { values: ['--commit', '--notes'] });
      if (!(await publish({ commit: o['--commit'], notes: o['--notes'] && resolve(o['--notes']) }))) process.exitCode = 1;
    } else throw new Error('the first word is "sign" or "publish"');
  } catch (e) {
    console.error(`release: ${e.message}`);
    process.exitCode = 1;
  }
}
