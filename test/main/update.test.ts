// The updater from the check to the start of the installer. "row N" = the test table in the design of the updater; what
// only concerns the manifest is in update-manifest.test.ts, the build in test/scripts. The server is one on this PC, the
// keys are made here, and the installer is played: no test starts one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { Net, Session } from 'electron';
import { tempDir } from '../engine/core/tmp.ts';
import { ENGINE_FAILED_NOTICE } from '../../src/main/engineHost.ts';
import { loadHoldFile } from '../../src/main/signature.ts';
import { fetchExactly, fetchSmall, MAX_REDIRECTS, mayAsk, netTransport, type FetchOptions, type Transport } from '../../src/main/update/fetch.ts';
import { checkRoom, INSTALLER_ARGS, ROOM, roomPlaces, startInstaller, sweepInstallers, UPDATE_FOLDER, whyByHand } from '../../src/main/update/install.ts';
import { manifestUrl, updateSource, type Source } from '../../src/main/update/keys.ts';
import { UpdateError } from '../../src/main/update/manifest.ts';
import { CLICK_PAUSE_MS, FIRST_LOOK_MS, HUNG_MS, LOOK_MS, moveInFlight } from '../../src/main/update/updater.ts';
import { BRAND, brandOf } from '../../src/shared/brand.ts';
import type { TransferState } from '../../src/shared/contract.ts';
import { contentFor, fakeClock, fakeSpawn, feedServer, installerFile, installerPath, makeSigner, MANIFEST_PATH, nodeTransport, rest, rig, signedManifest, tableTransport, transfer, until, type FeedServer, type Rig } from './updates.ts';

const windows = { skip: process.platform !== 'win32' };
const HOUR = 3600_000;
const DAY = 24 * HOUR;

const owner = makeSigner();
const spare = makeSigner();
const stranger = makeSigner();
const installer = Buffer.from('MZ, and what else an installer consists of. '.repeat(5000));

const sourceOf = (feed: FeedServer): Source => ({ url: feed.url, keys: [owner.key, spare.key], feed: true });
/** The feed with one release in it. */
function publish(feed: FeedServer, version = '0.1.2', by = owner, bytes: Buffer = installer): void {
  feed.files.set(MANIFEST_PATH, signedManifest(contentFor(version, bytes), by));
  feed.files.set(installerPath(version), bytes);
}
async function checkNow(r: Rig): Promise<string> {
  await r.clock.pass(CLICK_PAUSE_MS); // a second click right after the first one asks nobody
  r.updater.act('check');
  await until('the end of the check', () => r.state().phase !== 'checking');
  return r.state().phase;
}
async function installNow(r: Rig, ...ends: string[]): Promise<void> {
  await r.clock.pass(CLICK_PAUSE_MS); // the same for this click
  r.updater.act('install');
  await until(ends.join(' or '), () => ends.includes(r.state().phase));
}

test('update, row 1: a click downloads, checks and starts the installer, with exactly /S --force-run', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
  assert.equal(await checkNow(r), 'available');
  assert.deepEqual({ ...r.state(), checkedAt: 0 }, { supported: true, byHand: false, phase: 'available', card: true, version: '0.1.2', size: installer.length, percent: 0, waitingFor: null, failure: null, checkedAt: 0, checkPause: true, installPause: false });
  assert.deepEqual(feed.asked, [MANIFEST_PATH], 'nothing is downloaded before the click');
  assert.equal(r.started.length, 0);

  await installNow(r, 'installing');
  await until('the start', () => r.started.length > 0);
  assert.deepEqual(feed.asked, [MANIFEST_PATH, installerPath('0.1.2')], 'by the tag of the version, not by "latest"');
  const [run] = r.started;
  assert.deepEqual(run.args, ['/S', '--force-run']);
  assert.deepEqual([run.options.shell, run.options.detached, run.options.stdio], [false, true, 'ignore']);
  assert.match(String(run.options.cwd), /[\\/]system32$/i);
  const folder = fs.realpathSync.native(path.join(r.dataDir, ...UPDATE_FOLDER));
  assert.equal(path.dirname(path.dirname(run.file)).toLowerCase(), folder.toLowerCase());
  assert.match(path.basename(path.dirname(run.file)), /^[0-9a-f]{16}$/, 'a new folder of its own');
  assert.equal(path.basename(run.file), installerFile('0.1.2'));
  assert.deepEqual(fs.readFileSync(run.file), installer);
  assert.deepEqual(r.files(), [path.basename(path.dirname(run.file)), path.relative(folder, run.file)], 'no half file is left');
  assert.deepEqual(r.held, [run.file], 'held from the check of the content until AI-Shift is gone');

  const phases = r.shown.map((s) => s.phase).filter((p, i, all) => p !== all[i - 1]);
  assert.deepEqual(phases, ['checking', 'available', 'downloading', 'installing']);
  const percents = r.shown.filter((s) => s.phase === 'downloading').map((s) => s.percent);
  assert.equal(percents.at(-1), 100);
  assert.deepEqual(percents, [...percents].sort((a, b) => a - b));
  assert.ok(r.shown.filter((s) => s.phase === 'downloading' || s.phase === 'installing').every((s) => s.card));

  // the installer asks AI-Shift to quit: that must not take the file away from under it
  await r.updater.stop();
  assert.deepEqual(r.held, [run.file]);
  assert.ok(fs.existsSync(run.file));
  assert.ok(!JSON.stringify(r.log).includes(path.basename(r.dataDir)), 'no path in the log');
});

test('update, row 2: without a valid signature nothing is offered, and the installer is never asked for', async (t) => {
  const feed = await feedServer(t);
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
  const good = JSON.parse(String(signedManifest(contentFor('0.1.2', installer), owner))) as { signed: string; signature: string };
  const cases: Record<string, unknown> = {
    'signed by another key': JSON.parse(String(signedManifest(contentFor('0.1.2', installer), stranger))),
    'one changed byte': { ...good, signed: good.signed.replace('0.1.2', '0.1.3') },
    'no signature': { signed: good.signed },
    'a short one': { ...good, signature: good.signature.slice(0, 40) },
    'not base64': { ...good, signature: '%'.repeat(88) },
  };
  for (const [why, box] of Object.entries(cases)) {
    publish(feed);
    feed.files.set(MANIFEST_PATH, Buffer.from(JSON.stringify(box)));
    assert.equal(await checkNow(r), 'failed', why);
    assert.deepEqual([r.state().failure, r.state().version, r.state().card], ['refused', null, true], why);
    r.updater.act('install');
    await rest();
    assert.equal(r.state().phase, 'failed', why);
  }
  assert.deepEqual([...new Set(feed.asked)], [MANIFEST_PATH]);
  assert.equal(r.started.length, 0);
  assert.equal(r.log.filter((l) => l.level === 'warn').length, Object.keys(cases).length, 'each one is in the log');
});

test('update, row 3: a release that the spare key signed is as good', async (t) => {
  const feed = await feedServer(t);
  publish(feed, '0.1.2', spare);
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
  assert.equal(await checkNow(r), 'available');
  await installNow(r, 'installing');
  await until('the start', () => r.started.length > 0);
});

test('update, row 4: an installer with one changed byte is deleted, and nothing starts', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  const other = Buffer.from(installer);
  other[other.length - 1] ^= 1;
  feed.files.set(installerPath('0.1.2'), other);
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
  await checkNow(r);
  await installNow(r, 'failed', 'installing');
  assert.deepEqual([r.state().phase, r.state().failure, r.state().card, r.state().version], ['failed', 'damaged', true, '0.1.2']);
  assert.deepEqual([r.files(), r.held, r.started.length], [[], [], 0]);

  // "Retry": the same offer, a good file this time
  feed.files.set(installerPath('0.1.2'), installer);
  await installNow(r, 'installing');
  await until('the start', () => r.started.length > 0);
});

test('update, row 4: the content is checked after the file is held, so a change right after the download is seen', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  const other = Buffer.from(installer);
  other[0] ^= 1; // the same length: only the hash can tell
  let changed = 0;
  const r = rig(t, {
    source: sourceOf(feed), request: nodeTransport,
    hold(file) {
      assert.deepEqual(fs.readFileSync(file), installer, 'what arrived was right');
      fs.writeFileSync(file, other);
      changed++;
      return { path: fs.realpathSync.native(file), close() {} };
    },
  });
  await checkNow(r);
  await installNow(r, 'failed', 'installing');
  assert.deepEqual([changed, r.state().phase, r.state().failure], [1, 'failed', 'damaged']);
  await rest();
  assert.deepEqual([r.started.length, r.files()], [0, []], 'nothing is started, and nothing is left');
});

test('update, row 4: the file that is held is the one that is checked and started, wherever Windows says it is', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  const elsewhere = path.join(fs.realpathSync.native(tempDir('shift-elsewhere-')), 'held.exe');
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport, hold: () => ({ path: elsewhere, close() {} }) });
  await checkNow(r);

  // the download is right, and what is held is not
  fs.writeFileSync(elsewhere, 'another program');
  await installNow(r, 'failed', 'installing');
  assert.deepEqual([r.state().phase, r.state().failure, r.started.length, r.files()], ['failed', 'damaged', 0, []]);

  // the other way round: what is held is right, and that very path is started, not the one of the download
  fs.writeFileSync(elsewhere, installer);
  await installNow(r, 'failed', 'installing');
  await until('the start', () => r.started.length > 0);
  assert.deepEqual(r.started.map((s) => s.file), [elsewhere]);
  assert.notEqual(r.files().filter((n) => n.endsWith('.exe')).length, 0, 'although the download is there as well');
});

test('update, row 5: too long, too short, another length than stated: stopped, and the file is gone', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  const answers: Record<string, (res: import('node:http').ServerResponse) => void> = {
    'too long, without a stated length': (res) => { res.write(installer); res.end('x'); },
    'too short, without a stated length': (res) => { res.write(installer.subarray(0, 1000)); res.end(); },
    'another stated length': (res) => { res.writeHead(200, { 'content-length': installer.length + 1 }); res.end(Buffer.concat([installer, Buffer.from('x')])); },
    'breaks off': (res) => { res.writeHead(200, { 'content-length': installer.length }); res.write(installer.subarray(0, 1000), () => res.destroy()); },
  };
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
  await checkNow(r);
  for (const [why, answer] of Object.entries(answers)) {
    feed.files.set(installerPath('0.1.2'), answer);
    await installNow(r, 'failed', 'installing');
    assert.deepEqual([r.state().failure, r.files(), r.held, r.started.length], ['damaged', [], [], 0], why);
    await rest();
    r.updater.act('later');
    assert.equal(r.state().card, false);
  }
  feed.files.delete(installerPath('0.1.2'));
  await installNow(r, 'failed', 'installing');
  assert.deepEqual([r.state().failure, r.files()], ['network', []], 'nothing there at all');
});

test('update, row 5: a file that is too long ends at the first piece too many', async () => {
  let given = 0;
  let ended = false;
  const endless: Transport = async (_url, signal) => ({
    status: 200, location: null, length: null,
    body: (async function* () { for (;;) { given++; ended = signal.aborted; yield Buffer.alloc(10); } })(),
  });
  let taken = 0;
  let last: AbortSignal | undefined;
  const o = { request: ((url, signal) => endless(url, (last = signal))) as Transport, feed: null, signal: new AbortController().signal };
  await assert.rejects(fetchExactly('https://github.com/x', 35, async (piece) => void (taken += piece.length), o), (e) => e instanceof UpdateError && e.failure === 'damaged');
  assert.deepEqual([given, taken], [4, 30], 'the piece with the first byte too many is not kept, and no other one is read');
  assert.equal(ended, false);
  assert.equal(last?.aborted, true, 'the connection is given up');

  given = 0;
  await assert.rejects(fetchSmall('https://github.com/x', 25, o), (e) => e instanceof UpdateError && e.failure === 'refused');
  assert.equal(given, 3);
  // stated too long: not even begun
  given = 0;
  const stated = { ...o, request: (async (url, signal) => ({ ...(await endless(url, signal)), length: 26 })) as Transport };
  await assert.rejects(fetchSmall('https://github.com/x', 25, stated), /longer/);
  await assert.rejects(fetchExactly('https://github.com/x', 25, async () => {}, stated), /another length/);
  assert.equal(given, 0);
});

test('update, row 6: an older version, or the same one, is the latest version', async (t) => {
  const feed = await feedServer(t);
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport, version: '0.10.0' });
  for (const version of ['0.9.0', '0.10.0', '0.9.9']) {
    publish(feed, version);
    assert.equal(await checkNow(r), 'current', version);
    assert.deepEqual([r.state().card, r.state().version], [false, null]);
  }
  r.updater.act('install');
  await rest();
  assert.equal(r.state().phase, 'current', 'what is not offered is not installed');
  assert.ok(feed.asked.every((p) => p === MANIFEST_PATH));
});

test('update, row 6: a manifest that is older than one seen before changes nothing: the newer version stays on offer, and is what is installed', async (t) => {
  const feed = await feedServer(t);
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
  publish(feed, '0.1.5');
  assert.equal(await checkNow(r), 'available');
  const { checkedAt } = r.state();
  // each one has a valid signature: one between, the version that runs, one before it
  for (const version of ['0.1.2', '0.1.4', '0.1.1', '0.1.0']) {
    publish(feed, version);
    assert.equal(await checkNow(r), 'available', version);
    assert.deepEqual([r.state().version, r.state().card, r.state().checkedAt], ['0.1.5', true, checkedAt], version);
  }
  assert.ok(r.shown.every((s) => s.phase !== 'current' && (s.version === null || s.version === '0.1.5')), 'never "the latest version", never another offer');

  feed.asked.length = 0;
  await installNow(r, 'installing', 'failed');
  await until('the start', () => r.started.length > 0);
  assert.equal(path.basename(r.started[0].file), installerFile('0.1.5'));
  assert.ok(!feed.asked.some((p) => p.startsWith('/download/') && p !== installerPath('0.1.5')), feed.asked.join());
});

test('update, row 6: the same when AI-Shift looks by itself: the offer stays, and it asks again after an hour, not after a day', async (t) => {
  const source = updateSource(brandOf('test'), { url: 'http://127.0.0.1:7999', keys: [owner.key] })!;
  const answers: Parameters<typeof tableTransport>[0] = {};
  const now = (version: string): void => void (answers[manifestUrl(source)] = { bytes: signedManifest(contentFor(version, installer), owner) });
  const request = tableTransport(answers);
  const r = rig(t, { source, request });
  now('0.1.5');
  await r.clock.pass(FIRST_LOOK_MS);
  assert.deepEqual([request.asked.length, r.state().phase, r.state().version], [1, 'available', '0.1.5']);
  now('0.1.2');
  await r.clock.pass(DAY);
  assert.equal(request.asked.length, 2, 'a day later');
  await r.clock.pass(3 * HOUR);
  assert.equal(request.asked.length, 5);
  assert.deepEqual([r.state().phase, r.state().version, r.state().card], ['available', '0.1.5', true]);
  assert.ok(r.shown.every((s) => ['checking', 'available'].includes(s.phase)));
  now('0.1.5');
  await r.clock.pass(DAY);
  assert.equal(request.asked.length, 6, 'and once a day when the answer is right again');
});

test('update, row 6: the newest version ever seen is known after a restart too', async (t) => {
  const source = updateSource(brandOf('test'), { url: 'http://127.0.0.1:7999', keys: [owner.key] })!;
  const answers: Parameters<typeof tableTransport>[0] = {};
  const now = (version: string): void => void (answers[manifestUrl(source)] = { bytes: signedManifest(contentFor(version, installer), owner) });
  const request = tableTransport(answers);
  const record = (r: Rig): string => path.join(r.dataDir, ...UPDATE_FOLDER, 'state.json');
  const first = rig(t, { source, request });
  now('0.1.5');
  assert.equal(await checkNow(first), 'available');
  assert.equal(JSON.parse(fs.readFileSync(record(first), 'utf8')).newest, '0.1.5');
  await first.updater.stop();

  // the offer is gone with the restart: an older one is no usable answer, not an offer and not "the latest"
  let r = first.restart();
  for (const version of ['0.1.2', '0.1.1', '0.1.0']) {
    now(version);
    assert.equal(await checkNow(r), 'failed', version);
    assert.deepEqual([r.state().failure, r.state().version, r.state().card], ['network', null, true], version);
    r.updater.act('install');
    await rest();
    assert.deepEqual([r.state().phase, r.started.length], ['failed', 0], version);
  }
  // the look of AI-Shift itself says nothing in the widget, and comes again after an hour like every one that failed
  r.updater.act('later');
  const asked = request.asked.length;
  await r.clock.pass(3 * HOUR + FIRST_LOOK_MS);
  assert.deepEqual([request.asked.length - asked, r.state().phase, r.state().card], [3, 'failed', false]);
  assert.equal(JSON.parse(fs.readFileSync(record(r), 'utf8')).newest, '0.1.5', 'and it stays known');

  now('0.1.5');
  assert.equal(await checkNow(r), 'available', 'the same one again is no older one');
  now('0.1.6');
  assert.equal(await checkNow(r), 'available');
  assert.equal(r.state().version, '0.1.6');
  await r.updater.stop();

  // once it runs it is the latest again, whatever is played back
  r = r.restart({ version: '0.1.6' });
  for (const version of ['0.1.6', '0.1.2']) {
    now(version);
    assert.equal(await checkNow(r), 'current', version);
  }
  await r.updater.stop();
  // an older version that was installed by hand still knows about it
  r = r.restart({ version: '0.1.1' });
  now('0.1.4');
  assert.equal(await checkNow(r), 'failed');
  now('0.1.6');
  assert.equal(await checkNow(r), 'available');
  await r.updater.stop();
  // a build that never came out ran here for a while: it is no reason to refuse the next release
  r = r.restart({ version: '0.2.0' });
  assert.equal(await checkNow(r), 'current');
  now('0.1.2');
  assert.equal(await checkNow(r), 'current', 'nothing newer than what runs is known');
  await r.updater.stop();
  r = r.restart({ version: '0.1.1' });
  assert.equal(await checkNow(r), 'failed');
  now('0.1.7');
  assert.equal(await checkNow(r), 'available');
  await r.updater.stop();

  // a release that was never on offer here, because it ran already
  fs.rmSync(record(r));
  r = r.restart({ version: '0.1.5' });
  now('0.1.5');
  assert.equal(await checkNow(r), 'current');
  assert.equal(JSON.parse(fs.readFileSync(record(r), 'utf8')).newest, '0.1.5');
  await r.updater.stop();
  r = r.restart({ version: '0.1.1' });
  now('0.1.2');
  assert.equal(await checkNow(r), 'failed');
  await r.updater.stop();

  // what is no version in the file counts as nothing known
  for (const damaged of ['"v0.1.9"', '"0.1.9 "', '"0.1.9-1"', '"9"', '9', 'null', '["0.1.9"]', '{}']) {
    fs.writeFileSync(record(r), `{"newest":${damaged}}`);
    r = r.restart({ version: '0.1.1' });
    now('0.1.2');
    assert.equal(await checkNow(r), 'available', damaged);
    await r.updater.stop();
  }
});

test('update, row 7: a manifest over 16 KB, or for the public edition, is refused', async (t) => {
  const feed = await feedServer(t);
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
  const release = brandOf('release');
  const bad: Record<string, Buffer | ((res: import('node:http').ServerResponse) => void)> = {
    'over 16 KB': Buffer.concat([signedManifest(contentFor('0.1.2', installer), owner), Buffer.alloc(16 * 1024, ' ')]),
    'over 16 KB, not stated': (res) => { res.write(signedManifest(contentFor('0.1.2', installer), owner)); res.end(Buffer.alloc(16 * 1024, ' ')); },
    'the other edition': signedManifest({ ...contentFor('0.1.2', installer), app: release.appId, file: `${release.installerName}-0.1.2.exe` }, owner),
  };
  for (const [why, answer] of Object.entries(bad)) {
    feed.files.set(MANIFEST_PATH, answer);
    assert.equal(await checkNow(r), 'failed', why);
    assert.equal(r.state().failure, 'refused', why);
  }
});

test('update, row 8: redirects are followed on GitHub only, over https, and not for ever', async () => {
  const source = updateSource(brandOf('release'), null)!;
  const start = manifestUrl(source);
  const tag = `${source.url}/download/v0.1.2/update.json`;
  const file = 'https://release-assets.githubusercontent.com/x?token=1';
  const signal = new AbortController().signal;
  const get = (request: Transport, feed: string | null = null): Promise<Buffer> => fetchSmall(feed ? `${feed}/a` : start, 100, { request, feed, signal });

  const good = tableTransport({ [start]: { status: 302, location: tag }, [tag]: { status: 302, location: file }, [file]: { bytes: Buffer.from('there') } });
  assert.equal(String(await get(good)), 'there');
  assert.deepEqual(good.asked, [start, tag, file]);
  const relative = tableTransport({ [start]: { status: 301, location: '/other' }, 'https://github.com/other': { bytes: Buffer.from('there') } });
  assert.equal(String(await get(relative)), 'there');

  for (const location of [
    'https://example.com/update.json', 'http://github.com/update.json', 'https://github.com.example/update.json', 'https://evilgithubusercontent.com/x', 'https://githubusercontent.com/x',
    'https://x.githubusercontent.com.example/x', 'https://github.com:8443/x', `https://user@${'github.com'}/x`, 'https://github.com@example.com/x', 'https://api.github.com/x', 'https://127.0.0.1/x',
    'http://127.0.0.1:8080/x', 'file:///C:/Windows/win.ini', 'data:text/plain,x', 'javascript:1', '//example.com/x', 'https://', '',
    ...notGitHub,
  ]) {
    const request = tableTransport({ [start]: { status: 302, location } });
    await assert.rejects(get(request), (e) => e instanceof UpdateError && e.failure === 'network', location);
    assert.deepEqual([...new Set(request.asked)], [start], `${location}: nothing is sent there`);
  }

  const loop = tableTransport({ [start]: { status: 302, location: start } });
  await assert.rejects(get(loop), /too many redirects/);
  assert.equal(loop.asked.length, MAX_REDIRECTS + 1);
  for (const answer of [{ status: 302 }, { status: 404 }, { status: 500 }, { status: 206, bytes: Buffer.from('part') }, { status: 304 }]) await assert.rejects(get(tableTransport({ [start]: answer })), /the server answered/);

  // the feed of a test build is one address: not even GitHub, nor another port of this PC
  const feed = 'http://127.0.0.1:7999';
  assert.equal(String(await get(tableTransport({ [`${feed}/a`]: { status: 302, location: '/b' }, [`${feed}/b`]: { bytes: Buffer.from('there') } }), feed)), 'there');
  for (const location of ['http://127.0.0.1:8000/b', 'http://localhost:7999/b', 'https://127.0.0.1:7999/b', 'https://github.com/x']) {
    const request = tableTransport({ [`${feed}/a`]: { status: 302, location } });
    await assert.rejects(get(request, feed), /not asked/, location);
    assert.equal(request.asked.length, 1);
  }
});

/** Close to GitHub's hosts, and none of them. */
const notGitHub = [
  // the dot at the end is the same place for the name service, and another name for a certificate and for a list of hosts
  'https://github.com./x', 'https://release-assets.githubusercontent.com./x', 'https://github.com../x',
  'https://GITHUB.COM.EXAMPLE/x', 'https://EVILGITHUBUSERCONTENT.COM/x', 'https://GITHUBUSERCONTENT.COM/x', 'https://evilgithub.com/x', 'https://www.github.com/x', 'https://github.com-x.example/x',
  'https://github.com:80/x', 'https://github.com:444/x', 'https://x.githubusercontent.com:8443/x',
  `https://user:word@${'github.com'}/x`, `https://:word@${'github.com'}/x`, `https://user@${'x.githubusercontent.com'}/x`, 'https://github.com:443@example.com/x',
  'https://evilgithubusercontent.com/x', 'https://x.evilgithubusercontent.com/x', 'https://x_githubusercontent.com/x', 'https://x.githubusercontent.com%2eexample/x', 'http://github.com:443/x', 'ftp://github.com/x',
];

test('update, row 8: which addresses are asked at all', () => {
  const asked = [
    'https://github.com/x', 'https://GitHub.com/x', 'https://GITHUB.COM/x', 'https://github.com:443/x', // upper case and the usual port are the same address
    'https://release-assets.githubusercontent.com/x?a=1', 'https://objects.GitHubUserContent.com/x', 'https://a.b.githubusercontent.com/x',
  ];
  for (const url of asked) assert.equal(mayAsk(new URL(url), null), true, url);
  for (const url of notGitHub) {
    const parsed = URL.parse(url);
    assert.ok(parsed === null || !mayAsk(parsed, null), url);
  }
  // the feed of a test build is asked at its own address only
  const feed = 'http://127.0.0.1:7999';
  assert.equal(mayAsk(new URL(`${feed}/latest`), feed), true);
  for (const url of [...asked, ...notGitHub, 'http://127.0.0.1/x', 'http://127.0.0.1.:8000/x', 'http://127.0.0.2:7999/x', `http://user@${'127.0.0.1:7999'}/x`]) {
    const parsed = URL.parse(url);
    assert.ok(parsed === null || !mayAsk(parsed, feed), url);
  }
});

test('update, row 8: an address that was refused does not get into the log, only that it was one', async (t) => {
  const source = updateSource(brandOf('release'), null)!;
  const secret = 'text-of-the-other-side';
  const said: string[] = [];
  for (const [location, kind] of [
    [`https://${secret}.example/${secret}`, 'https'], [`https://${Array(5).fill(secret.repeat(2)).join('.')}.example/`, 'https'], [`http://${secret}.example/?${secret}`, 'http'],
    [`${secret}://x/${secret}`, 'another protocol'], [`${secret}:${secret}`, 'another protocol'], [`https://${secret}:99999/`, 'it is none'],
  ] as const) {
    const r = rig(t, { source, request: tableTransport({ [manifestUrl(source)]: { status: 302, location } }) });
    assert.equal(await checkNow(r), 'failed', location);
    assert.equal(r.state().failure, 'network');
    assert.ok(!JSON.stringify([r.log, r.shown]).includes(secret), location);
    const [entry] = r.log.filter((l) => l.level === 'warn');
    assert.equal(entry.data.error, `a redirect leads to an address that is not asked (${kind})`);
    said.push(String(entry.data.error));
  }
  assert.equal(new Set(said).size, 4);
  // the address the build brings along is looked at in the same way
  await assert.rejects(fetchSmall(`https://${secret}.example/`, 10, { request: tableTransport({}), feed: null, signal: new AbortController().signal }), /^Error: the first address is one that is not asked \(https\)$/);
});

test('update, row 9: with the switch off nothing is ever asked, except after a click', async (t) => {
  const request = tableTransport({});
  const r = rig(t, { source: updateSource(brandOf('release'), null)!, request });
  r.app.settings.updates.check = false;
  await r.clock.pass(7 * DAY);
  assert.deepEqual([request.asked.length, r.state().phase, r.shown.length], [0, 'idle', 0]);
  r.updater.act('check');
  await rest();
  assert.equal(request.asked.length, 1, '"Check now" is one request');
  await r.clock.pass(7 * DAY);
  assert.equal(request.asked.length, 1, 'and it does not start anything');
});

test('update, row 9: switched off while AI-Shift looks by itself: not one more request', async (t) => {
  const source = updateSource(brandOf('release'), null)!;
  let r: Rig;
  const asked: string[] = [];
  const request: Transport = async (url) => {
    asked.push(url);
    if (asked.length === 1) {
      r.app.settings.updates.check = false;
      r.updater.look(); // main calls it with every new state of the app
    }
    return { status: 302, location: `${source.url}/next`, length: null, body: (async function* () {})() };
  };
  r = rig(t, { source, request });
  await r.clock.pass(FIRST_LOOK_MS);
  assert.deepEqual([asked.length, r.state().phase, r.state().failure], [1, 'idle', null]);

  // the same with a click: that is a request of the user, and goes on
  asked.length = 0;
  r.app.settings.updates.check = true;
  r.updater.act('check');
  await rest();
  assert.equal(asked.length, MAX_REDIRECTS + 1);
});

test('update, row 10: one look a day, and one an hour after a try that failed; restarts change nothing', async (t) => {
  const source = { ...updateSource(brandOf('test'), { url: 'http://127.0.0.1:7999', keys: [owner.key] })! };
  const answers: Parameters<typeof tableTransport>[0] = { [manifestUrl(source)]: { bytes: signedManifest(contentFor('0.1.1', installer), owner) } };
  const request = tableTransport(answers);
  let r = rig(t, { source, request });
  await r.clock.pass(FIRST_LOOK_MS - 1);
  assert.equal(request.asked.length, 0, 'not right at the start');
  await r.clock.pass(1);
  assert.deepEqual([request.asked.length, r.state().phase, r.state().card], [1, 'current', false]);

  await r.clock.pass(7 * DAY);
  assert.ok(request.asked.length >= 7 && request.asked.length <= 8, `${request.asked.length} in a week and five minutes`);

  // restarts within the day do not ask again
  const before = request.asked.length;
  for (let i = 0; i < 5; i++) {
    await r.updater.stop();
    r = r.restart();
    await r.clock.pass(2 * HOUR);
  }
  assert.ok(request.asked.length <= before + 1);
  assert.equal(typeof r.state().checkedAt, 'number', 'About still knows when it was');

  // no answer: once an hour, also over restarts, and nothing in the widget
  await r.clock.pass(DAY);
  delete answers[manifestUrl(source)];
  await r.clock.pass(DAY);
  const failed = request.asked.length;
  await r.clock.pass(DAY);
  assert.equal(request.asked.length, failed + 24);
  assert.deepEqual([r.state().phase, r.state().failure, r.state().card], ['failed', 'network', false]);
  await r.updater.stop();
  r = r.restart();
  await r.clock.pass(FIRST_LOOK_MS);
  assert.ok(request.asked.length <= failed + 25);
  assert.ok(r.log.length <= 1);
});

test('update, row 10: no look while a fullscreen app or the first-run card is there', async (t) => {
  const request = tableTransport({});
  const r = rig(t, { source: updateSource(brandOf('release'), null)!, request });
  r.screen.fullscreen = true;
  await r.clock.pass(3 * DAY);
  assert.equal(request.asked.length, 0);
  r.screen.fullscreen = undefined; // not known: that is no fullscreen app
  await r.clock.pass(FIRST_LOOK_MS);
  assert.equal(request.asked.length, 1);

  const first = rig(t, { source: updateSource(brandOf('release'), null)!, request });
  first.screen.welcome = true;
  await first.clock.pass(HOUR);
  assert.equal(request.asked.length, 1);
  first.screen.welcome = false;
  await first.clock.pass(FIRST_LOOK_MS);
  assert.equal(request.asked.length, 2);
});

/** The notices that say: what the switch shows is the default, and nobody chose it. */
const UNREAD_NOTICES = [{ id: ENGINE_FAILED_NOTICE, text: 'engine.failed' }, { id: 'a', text: 'notice.settings_unread' }, { id: 'b', text: 'notice.settings_reset' }].map((n) => ({ ...n, kind: 'error' as const, taskId: null, at: 0 }));

test('update, row 9: settings that could not be read say nothing about the switch: no look by itself in this run, also after the notice is closed', async (t) => {
  for (const notice of UNREAD_NOTICES) for (const from of ['the start', 'later'] as const) for (const days of [2, 0]) {
    const request = tableTransport({});
    const app = { ...rig(t, { source: updateSource(brandOf('release'), null)!, request }).app };
    assert.equal(app.settings.updates.check, true, 'the default');
    if (from === 'the start') app.notices = [notice];
    const r = rig(t, { source: updateSource(brandOf('release'), null)!, request, state: () => app });
    /** what main does with every new state of the app */
    const change = (how: () => void): void => { how(); r.updater.look(); };
    if (from === 'later') change(() => (app.notices = [notice]));
    await r.clock.pass(days * DAY);
    assert.equal(request.asked.length, 0, `${notice.text}, there since ${from}`);

    change(() => (app.notices = [])); // also when it was there for a moment only
    await r.clock.pass(DAY + HOUR);
    assert.equal(request.asked.length, 0, `${notice.text}: closing the notice is no word about the switch`);
    change(() => (app.settings.language = 'en'));
    await r.clock.pass(DAY);
    assert.equal(request.asked.length, 0, 'nor is another setting');

    await checkNow(r);
    assert.equal(request.asked.length, 1, '"Check now" works');
    await r.clock.pass(DAY);
    assert.equal(request.asked.length, 1, 'and starts nothing');

    // the user moves the switch: from here on it is his
    change(() => (app.settings.updates.check = false));
    await r.clock.pass(DAY);
    assert.equal(request.asked.length, 1, 'off');
    change(() => (app.settings.updates.check = true));
    await r.clock.pass(HOUR);
    assert.equal(request.asked.length, 2, 'on: one request');
  }
});

test('update, row 9: what the user chose with the switch holds although the notice is still there; a new notice asks again', async (t) => {
  const request = tableTransport({});
  const r = rig(t, { source: updateSource(brandOf('release'), null)!, request });
  const change = (how: () => void): void => { how(); r.updater.look(); };
  const [failed, unread] = UNREAD_NOTICES;
  change(() => (r.app.notices = [unread]));
  change(() => (r.app.settings.updates.check = false));
  change(() => (r.app.settings.updates.check = true));
  await r.clock.pass(HOUR);
  assert.equal(request.asked.length, 1);

  // the engine did not start, and "Retry" brings back the settings as they are stored: off
  change(() => { r.app.notices = [failed]; });
  await r.clock.pass(DAY);
  assert.equal(request.asked.length, 1, 'the default again, and nobody chose it');
  change(() => { r.app.notices = []; r.app.settings.updates.check = false; });
  await r.clock.pass(2 * DAY);
  assert.equal(request.asked.length, 1);

  // any other notice says nothing about the settings
  const other = rig(t, { source: updateSource(brandOf('release'), null)!, request });
  other.app.notices = [{ id: 'c', text: 'notice.limit', kind: 'limit', taskId: null, at: 0 }];
  await other.clock.pass(HOUR);
  assert.equal(request.asked.length, 2);
});

test('update, row 9: a notice about the settings that comes up during a look of AI-Shift itself ends that look', async (t) => {
  const source = updateSource(brandOf('release'), null)!;
  let r: Rig;
  let asked = 0;
  const request: Transport = async () => {
    if (++asked === 1) {
      r.app.notices = [UNREAD_NOTICES[0]];
      r.updater.look();
    }
    return { status: 302, location: `${source.url}/next`, length: null, body: (async function* () {})() };
  };
  r = rig(t, { source, request });
  await r.clock.pass(FIRST_LOOK_MS);
  assert.deepEqual([asked, r.state().phase], [1, 'idle']);
});

test('update, row 9: "Check now" asks at most once in ten seconds; its button is off in between, and a click changes nothing', async (t) => {
  const source = updateSource(brandOf('test'), { url: 'http://127.0.0.1:7999', keys: [owner.key] })!;
  const request = tableTransport({ [manifestUrl(source)]: { bytes: signedManifest(contentFor('0.1.2', installer), owner) } });
  const r = rig(t, { source, request });
  assert.equal(CLICK_PAUSE_MS, 10_000);
  r.updater.act('check');
  await rest();
  assert.deepEqual([request.asked.length, r.state().phase], [1, 'available']);
  const shown = r.shown.length;
  for (let ms = 0; ms < CLICK_PAUSE_MS; ms += 1000) {
    const s = r.updater.act('check');
    assert.deepEqual([s.phase, s.version, s.card, s.checkPause, s.installPause], ['available', '0.1.2', true, true, false]);
    await rest();
    await r.clock.pass(ms === 9000 ? 999 : 1000);
  }
  r.updater.act('check');
  await rest();
  assert.deepEqual([request.asked.length, r.shown.length], [1, shown], 'one request, and nothing flickers');
  await r.clock.pass(1);
  assert.deepEqual([r.shown.length, r.shown.at(-1)!.checkPause], [shown + 1, false], 'the page is told that the button works again');
  r.updater.act('check');
  await rest();
  assert.equal(request.asked.length, 2);

  // the pause is for clicks only: it does not hold back a look of AI-Shift itself, and that one no click
  const clock = fakeClock();
  let wrong = 0;
  const look = rig(t, { source, request, clock, now: () => clock.now() + wrong });
  await clock.pass(FIRST_LOOK_MS);
  assert.deepEqual([request.asked.length, look.state().checkPause], [3, false]);
  look.updater.act('check');
  await rest();
  assert.equal(request.asked.length, 4);
  // the clock of Windows is set back by an hour: nobody waits for that hour
  wrong = -HOUR;
  await clock.pass(CLICK_PAUSE_MS);
  look.updater.act('check');
  await rest();
  assert.equal(request.asked.length, 5);
});

test('update, row 9: "Update and restart" and "Cancel" by turns ask for the installer once in ten seconds', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  // the server sends only the beginning, so that every try can be cancelled
  feed.files.set(installerPath('0.1.2'), (res) => { res.writeHead(200, { 'content-length': installer.length }); res.write(installer.subarray(0, 100_000)); });
  const asked = (): number => feed.asked.filter((p) => p === installerPath('0.1.2')).length;
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
  const cancel = async (): Promise<void> => {
    r.updater.act('cancel');
    await until('the end', () => r.state().phase === 'available');
  };
  r.updater.act('install'); // there is nothing on offer yet: this one does not count
  r.updater.act('check');
  await until('the offer', () => r.state().phase === 'available');
  r.updater.act('install');
  await until('some of it', () => r.state().percent > 0);
  assert.equal(asked(), 1, 'a click on "Check now" right before does not hold it back');
  await cancel();
  const shown = r.shown.length;
  for (let ms = 0; ms < CLICK_PAUSE_MS; ms += 1000) {
    const s = r.updater.act('install');
    assert.deepEqual([s.phase, s.version, s.card, s.installPause], ['available', '0.1.2', false, true]);
    await r.clock.pass(ms === 9000 ? 999 : 1000);
  }
  r.updater.act('install');
  await rest();
  assert.deepEqual([asked(), r.shown.length, r.files()], [1, shown, []], 'one request, nothing flickers, and nothing is written');
  await r.clock.pass(1);
  assert.equal(r.shown.at(-1)!.installPause, false);
  r.updater.act('install');
  await until('some of it', () => r.state().percent > 0);
  assert.equal(asked(), 2);
  await cancel();
  assert.equal(r.started.length, 0);
});

test('update, row 9: the pauses of "Check now" and of "Update and restart" end each for itself', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  feed.files.set(installerPath('0.1.2'), (res) => { res.writeHead(200, { 'content-length': installer.length }); res.write(installer.subarray(0, 100_000)); });
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
  const pauses = (): boolean[] => [r.state().checkPause, r.state().installPause];
  const asked = (): number => feed.asked.length;
  const check = async (): Promise<void> => {
    r.updater.act('check');
    await until('the offer', () => r.state().phase === 'available');
  };
  await check();
  await r.clock.pass(CLICK_PAUSE_MS / 2);
  r.updater.act('install');
  await until('some of it', () => r.state().percent > 0);
  r.updater.act('cancel');
  await until('the end', () => r.state().phase === 'available');
  assert.deepEqual(pauses(), [true, true]);
  await r.clock.pass(CLICK_PAUSE_MS / 2);
  assert.deepEqual(pauses(), [false, true], 'the one of the check is over, the one of the installer is not');
  let before = asked();
  r.updater.act('install');
  await rest();
  assert.deepEqual([asked(), r.state().phase], [before, 'available']);
  await check();
  assert.ok(asked() > before);
  await r.clock.pass(CLICK_PAUSE_MS / 2);
  assert.deepEqual(pauses(), [true, false], 'and the other way round');
  before = asked();
  r.updater.act('check');
  await rest();
  assert.deepEqual([asked(), r.state().phase], [before, 'available']);
});

test('update, row 12: the installer waits for a move that runs or counts down, not for one that waits for the user', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  assert.deepEqual((['countdown', 'running', 'awaiting_user', 'done', 'failed', 'cancelled', 'pending'] as TransferState[]).filter((s) => moveInFlight({ transfers: [transfer(s)] } as never)), ['countdown', 'running']);

  for (const state of ['running', 'countdown'] as const) {
    const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
    await checkNow(r);
    r.app.transfers = [transfer('done'), transfer(state)];
    await installNow(r, 'waiting', 'installing', 'failed');
    assert.deepEqual([r.state().phase, r.state().waitingFor, r.state().card, r.state().version], ['waiting', 'move', true, '0.1.2'], state);
    await r.clock.pass(HOUR);
    assert.deepEqual([r.started.length, r.held.length], [0, 1], 'ready, held, not started');
    r.app.transfers = [transfer('done')];
    r.updater.look();
    await until('the start', () => r.started.length > 0);
    assert.equal(r.state().phase, 'installing');
  }
  for (const state of ['pending', 'awaiting_user'] as const) {
    const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
    await checkNow(r);
    r.app.transfers = [transfer(state)];
    await installNow(r, 'waiting', 'installing', 'failed');
    await until('the start', () => r.started.length > 0);
    assert.ok(r.shown.every((s) => s.phase !== 'waiting'), state);
  }
});

test('update: nothing begins while a fullscreen app is in front, and it goes on afterwards', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
  await checkNow(r);
  r.screen.fullscreen = true;
  await installNow(r, 'waiting', 'downloading', 'installing');
  assert.deepEqual([r.state().phase, r.state().waitingFor, r.state().card], ['waiting', 'fullscreen', true]);
  await r.clock.pass(HOUR);
  assert.deepEqual(feed.asked, [MANIFEST_PATH], 'not even the download');

  // a move takes over from the fullscreen app: the card says so
  r.app.transfers = [transfer('running')];
  r.screen.fullscreen = false;
  await r.clock.pass(LOOK_MS);
  await until('the download', () => r.state().waitingFor === 'move');
  r.screen.fullscreen = true;
  r.app.transfers = [];
  await r.clock.pass(LOOK_MS);
  assert.deepEqual([r.state().phase, r.state().waitingFor, r.started.length], ['waiting', 'fullscreen', 0]);
  r.screen.fullscreen = false;
  await r.clock.pass(LOOK_MS);
  await until('the start', () => r.started.length > 0);
});

test('update: no card comes up over a fullscreen app; it is there when that ends', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
  r.screen.fullscreen = true;
  await checkNow(r);
  assert.deepEqual([r.state().phase, r.state().card], ['available', false]);
  await r.clock.pass(10 * LOOK_MS);
  assert.equal(r.state().card, false);
  r.screen.fullscreen = false;
  await r.clock.pass(LOOK_MS);
  assert.equal(r.state().card, true);
  const shown = r.shown.length;
  await r.clock.pass(10 * LOOK_MS);
  assert.equal(r.shown.length, shown, 'and then nobody looks any more');
});

test('update, row 13: while it waits, the checked installer cannot be changed, replaced, renamed or deleted', windows, async (t) => {
  const feed = await feedServer(t);
  // a real program, so that starting it can be tried as well
  const program = fs.readFileSync(path.join(process.env.SystemRoot!, 'System32', 'whoami.exe'));
  publish(feed, '0.1.2', owner, program);
  const hold = loadHoldFile(() => {})!;
  assert.ok(hold);
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport, hold });
  await checkNow(r);
  r.app.transfers = [transfer('running')];
  await installNow(r, 'waiting', 'installing', 'failed');
  assert.equal(r.state().phase, 'waiting');

  const root = fs.realpathSync.native(path.join(r.dataDir, ...UPDATE_FOLDER));
  const exe = path.join(root, r.files().find((n) => n.endsWith('.exe'))!);
  const other = path.join(root, 'other.exe');
  fs.writeFileSync(other, 'another program');
  const attempts: Record<string, () => void> = {
    write: () => fs.closeSync(fs.openSync(exe, 'r+')),
    append: () => fs.appendFileSync(exe, 'x'),
    truncate: () => fs.writeFileSync(exe, 'x'),
    replace: () => fs.renameSync(other, exe),
    'copy over it': () => fs.copyFileSync(other, exe),
    rename: () => fs.renameSync(exe, `${exe}.old`),
    delete: () => fs.unlinkSync(exe),
    'rename its folder': () => fs.renameSync(path.dirname(exe), path.join(root, 'moved')),
  };
  for (const [name, attempt] of Object.entries(attempts)) assert.throws(attempt, /EBUSY|EPERM|EACCES/, name);
  assert.deepEqual(fs.readFileSync(exe), program);
  assert.match(execFileSync(exe, { encoding: 'utf8', windowsHide: true }), /\S/, 'and it can be started');

  r.updater.act('cancel');
  await until('the end', () => r.state().phase === 'available');
  assert.ok(!fs.existsSync(path.dirname(exe)), 'let go of, and deleted');
});

test('update, row 14: Windows does not start the installer: said so, nothing is left, and it can be tried again', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  for (const how of ['throw', 'event'] as const) {
    let broken = true;
    const r = rig(t, { source: sourceOf(feed), request: nodeTransport, spawn: (started) => fakeSpawn(started, () => (broken ? how : null)) });
    await checkNow(r);
    await installNow(r, 'failed');
    assert.deepEqual([r.state().failure, r.state().card, r.state().version, r.held, r.files()], ['start', true, '0.1.2', [], []], how);
    assert.equal((await rigAfterRestart(r)).state().phase, 'idle', 'no installer ran, so there is nothing to tell after a restart');
    broken = false;
    await installNow(r, 'installing');
    await until('the start', () => r.started.length > 0);
  }
});

/** What the next start of the app would show, without a click. */
async function rigAfterRestart(r: Rig, version = '0.1.1'): Promise<Rig> {
  const next = r.restart({ version });
  await rest();
  return next;
}

test('update, row 14: the installer ends while AI-Shift still runs: said so, let go of, and AI-Shift goes on', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  for (const code of [2, 0, null]) {
    const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
    await checkNow(r);
    await installNow(r, 'installing');
    await until('the start', () => r.started.length > 0);
    r.updater.act('cancel'); // too late, and there is no button for it
    assert.equal(r.state().phase, 'installing');
    r.started[0].end(code);
    await until('the failure', () => r.state().phase === 'failed');
    assert.deepEqual([r.state().failure, r.state().card, r.held, r.files()], ['installer', true, [], []], `exit code ${code}`);
    assert.ok(r.log.some((l) => l.level === 'warn' && String(l.data.error).includes(String(code))), 'the exit code is in the log');
    assert.equal(await checkNow(r), 'available', 'the app works on');
  }
});

test('update, row 14: an installer that neither asks AI-Shift to quit nor ends is ended after ten minutes, and AI-Shift goes on', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
  await checkNow(r);
  await installNow(r, 'installing');
  await until('the start', () => r.started.length > 0);
  await rest();
  assert.equal(HUNG_MS, 10 * 60_000);
  await r.clock.pass(HUNG_MS - 1);
  assert.deepEqual([r.state().phase, r.started[0].killed], ['installing', false]);
  await r.clock.pass(1);
  assert.deepEqual([r.state().phase, r.state().failure, r.state().card, r.state().version], ['failed', 'installer', true, '0.1.2']);
  assert.equal(r.started[0].killed, true, 'it cannot close AI-Shift later, nor be in the way of the next try');
  const [file] = r.held;
  assert.ok(fs.existsSync(file), 'until Windows says that it is gone nobody can change the file it was started from');
  assert.equal(file, r.started[0].file);
  const { from, to } = JSON.parse(fs.readFileSync(path.join(r.dataDir, ...UPDATE_FOLDER, 'state.json'), 'utf8'));
  assert.deepEqual([from, to], [undefined, undefined], 'said once, not again at the next start');

  // everything works again, and the hourly tidying leaves the file alone
  publish(feed, '0.1.3');
  assert.equal(await checkNow(r), 'available');
  assert.equal(r.state().version, '0.1.3');
  await r.clock.pass(3 * HOUR);
  await rest();
  assert.deepEqual([r.held, fs.existsSync(file)], [[file], true]);

  // a second installer before the first one is gone
  await installNow(r, 'installing');
  await until('the start', () => r.started.length > 1);
  assert.equal(r.held.length, 2);
  r.started[1].end(2);
  await until('the failure', () => r.state().phase === 'failed');
  assert.deepEqual(r.held, [file], 'each one lets go of its own file');

  // the first one is gone: let go of and deleted, and there is nothing more to say about it
  const said = [r.log.length, r.shown.length];
  r.started[0].end(null);
  await rest();
  assert.deepEqual([r.held, r.files()], [[], []]);
  assert.deepEqual([r.log.length, r.shown.length], said);

  // from here on the hourly tidying takes everything again
  const left = path.join(r.dataDir, ...UPDATE_FOLDER, '0123456789abcdef');
  fs.mkdirSync(left);
  fs.writeFileSync(path.join(left, installerFile('0.1.2')), installer);
  await r.clock.pass(HOUR);
  assert.deepEqual(r.files(), []);
});

test('update, row 14: an installer that ended is not given up a second time', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
  r.app.settings.updates.check = false;
  await checkNow(r);
  await installNow(r, 'installing');
  await until('the start', () => r.started.length > 0);
  r.started[0].end(2);
  await until('the failure', () => r.state().phase === 'failed');
  await r.clock.pass(CLICK_PAUSE_MS); // its button works again: the last that there is to say
  const said = [r.log.length, r.shown.length];
  await r.clock.pass(2 * HUNG_MS);
  assert.deepEqual([r.log.length, r.shown.length], said);

  // nor one that did ask AI-Shift to quit: what it says at the next start stays on the disk
  await installNow(r, 'installing');
  await until('the start', () => r.started.length > 1);
  await rest();
  await r.updater.stop();
  await r.clock.pass(2 * HUNG_MS);
  assert.deepEqual(r.started.map((s) => s.killed), [false, false]);
  assert.equal(r.restart({ version: '0.1.2' }).state().phase, 'updated');
});

test('update, row 15: the next start says what became of it, once', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
  await checkNow(r);
  await installNow(r, 'installing');
  await until('the start', () => r.started.length > 0);
  const record = path.join(r.dataDir, ...UPDATE_FOLDER, 'state.json');
  const saved = fs.readFileSync(record, 'utf8');
  assert.deepEqual([JSON.parse(saved).from, JSON.parse(saved).to], ['0.1.1', '0.1.2']);
  assert.ok(!/[\\/]|\.exe/.test(saved), 'versions and times, never a path');
  await r.updater.stop();
  assert.equal(r.files().length, 2, 'the installer lies there until it has run');

  const updated = r.restart({ version: '0.1.2' });
  assert.deepEqual([updated.state().phase, updated.state().version, updated.state().card], ['updated', '0.1.2', true]);
  assert.deepEqual(updated.files(), [], 'and is deleted then');
  await updated.updater.stop();
  assert.deepEqual([updated.restart({ version: '0.1.2' }).state().phase], ['idle'], 'only once');

  fs.writeFileSync(record, saved);
  const old = r.restart({ version: '0.1.1' });
  assert.deepEqual([old.state().phase, old.state().failure, old.state().card], ['failed', 'installer', true]);
  assert.equal(r.restart({ version: '0.1.1' }).state().phase, 'idle');
  fs.writeFileSync(record, saved);
  assert.equal(r.restart({ version: '0.1.9' }).state().phase, 'idle', 'somebody installed another one meanwhile');

  for (const damaged of ['', '{', 'null', '7', '"x"', '[]', '{"from":1,"to":["0.1.1"]}', '{"from":"0.1.1"}', '{"from":"..\\\\x","to":"0.1.1"}', '{"triedAt":"x","okAt":null}']) {
    fs.writeFileSync(record, damaged);
    const next = r.restart({ version: '0.1.1' });
    assert.deepEqual([next.state().phase, next.shown.length], ['idle', 0], damaged);
  }
});

test('update, row 16: whatever the page sends besides the five words does nothing', async (t) => {
  const request = tableTransport({});
  const r = rig(t, { source: updateSource(brandOf('release'), null)!, request });
  const before = r.state();
  for (const sent of [
    'https://example.com/update.json', 'C:\\Windows\\System32\\cmd.exe', '..\\..\\x.exe', 'Check', 'check ', 'install 0.1.2', 'start', '', 'constructor', '__proto__', 'toString', 'hasOwnProperty',
    null, undefined, 0, 1, true, ['check'], ['install'], { verb: 'check' }, { toString: () => 'check' }, new String('check'), Symbol('check'),
  ]) {
    assert.equal(r.updater.act(sent), before, String(sent));
  }
  // and a word whose time it is not
  for (const word of ['install', 'cancel', 'get']) assert.equal(r.updater.act(word), before, word);
  await rest();
  assert.deepEqual([request.asked.length, r.started.length, r.shown.length], [0, 0, 0]);
});

test('update, row 17: not enough room on one of the three drives: said so, and nothing is downloaded', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  const places = roomPlaces({ TMP: 'T:\\tmp', TEMP: 'U:\\tmp' }, 'D:\\data', 'E:\\app');
  assert.deepEqual(places, ['T:\\tmp', 'D:\\data', 'E:\\app'], 'the temp folder is the one the installer gets from Windows');
  assert.equal(ROOM, 1.5 * 1024 ** 3);
  for (const small of places) {
    await assert.rejects(checkRoom(places, async (dir) => (dir === small ? ROOM - 1 : ROOM)), (e) => e instanceof UpdateError && e.failure === 'space', small);
  }
  await checkRoom(places, async () => ROOM);
  await assert.rejects(checkRoom(places, async () => { throw new Error('ENOENT'); }), (e) => e instanceof UpdateError && e.failure === 'space', 'not known is not enough');
  await checkRoom([process.cwd()], async (dir) => (assert.equal(dir, process.cwd()), Infinity));

  let free = ROOM - 1;
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport, free: async () => free });
  await checkNow(r);
  await installNow(r, 'failed', 'installing');
  assert.deepEqual([r.state().failure, r.state().card], ['space', true]);
  assert.deepEqual([feed.asked, r.files()], [[MANIFEST_PATH], []]);
  free = ROOM; // some room was made
  await installNow(r, 'installing');
  await until('the start', () => r.started.length > 0);
});

test('update, row 17: a copy that no installer can replace offers the download page, and downloads nothing', async (t) => {
  const dir = tempDir('shift-place-');
  const exe = path.join(dir, `${BRAND.exeName}.exe`);
  const at = { packaged: true, exe, name: BRAND.exeName, privateCopy: false };
  assert.equal(whyByHand(at), 'not installed', 'no uninstaller beside it');
  fs.writeFileSync(path.join(dir, `Uninstall ${BRAND.exeName}.exe`), '');
  assert.equal(whyByHand(at), null);
  assert.equal(whyByHand({ ...at, packaged: false }), 'not packaged');
  assert.equal(whyByHand({ ...at, privateCopy: true }), 'started from inside another app');

  const feed = await feedServer(t);
  publish(feed);
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport, hold: null });
  assert.equal(await checkNow(r), 'available');
  assert.deepEqual([r.state().byHand, r.state().card, r.state().version], [true, true, '0.1.2']);
  r.updater.act('install');
  await rest();
  assert.deepEqual([r.state().phase, feed.asked, r.started.length], ['available', [MANIFEST_PATH], 0]);
  assert.ok(!fs.existsSync(path.join(r.dataDir, ...UPDATE_FOLDER)) || r.files().length === 0);
});

test('update: "Not now" and "Cancel" put the card away; About keeps the offer, a newer version or a restart brings it back', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
  await checkNow(r);
  assert.deepEqual([r.updater.act('later').card, r.state().phase, r.state().version], [false, 'available', '0.1.2']);
  await checkNow(r);
  assert.equal(r.state().card, false, 'the same version again');
  publish(feed, '0.1.3');
  await checkNow(r);
  assert.deepEqual([r.state().card, r.state().version], [true, '0.1.3']);

  // "Cancel" in the middle of the download: the server has sent only the beginning
  feed.files.set(installerPath('0.1.3'), (res) => { res.writeHead(200, { 'content-length': installer.length }); res.write(installer.subarray(0, 100_000)); });
  r.updater.act('install');
  await until('some of it', () => r.state().percent > 0);
  assert.equal(r.files().filter((n) => n.endsWith('.part')).length, 1);
  r.updater.act('cancel');
  await until('the end', () => r.state().phase === 'available');
  assert.deepEqual([r.state().card, r.state().version, r.files(), r.started.length], [false, '0.1.3', [], 0]);
  assert.ok(!r.log.some((l) => l.level === 'warn'), 'that is no failure');

  await r.updater.stop();
  const next = r.restart();
  await checkNow(next);
  assert.equal(next.state().card, true);
});

test('update: a daily look that fails, or finds the same, leaves the offer as it is', async (t) => {
  const source = updateSource(brandOf('test'), { url: 'http://127.0.0.1:7999', keys: [owner.key] })!;
  const answers: Parameters<typeof tableTransport>[0] = { [manifestUrl(source)]: { bytes: signedManifest(contentFor('0.1.2', installer), owner) } };
  const request = tableTransport(answers);
  const r = rig(t, { source, request });
  await r.clock.pass(FIRST_LOOK_MS);
  assert.deepEqual([r.state().phase, r.state().card], ['available', true]);
  await r.clock.pass(DAY + HOUR);
  delete answers[manifestUrl(source)];
  await r.clock.pass(2 * DAY);
  assert.ok(request.asked.length > 4);
  assert.deepEqual([r.state().phase, r.state().version], ['available', '0.1.2']);
  assert.ok(r.shown.every((s) => s.phase === 'checking' || s.phase === 'available'));
  assert.equal(r.shown.filter((s) => s.phase === 'checking').length, 1, 'only the first one is seen');
  answers[manifestUrl(source)] = { bytes: signedManifest(contentFor('0.1.2', installer), stranger) };
  await r.clock.pass(HOUR);
  assert.deepEqual([r.state().phase, r.state().version], ['available', '0.1.2'], 'nor does a forged one take it away');
});

test('update: when AI-Shift quits in the middle of a download, nothing is left of it', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  feed.files.set(installerPath('0.1.2'), (res) => { res.writeHead(200, { 'content-length': installer.length }); res.write(installer.subarray(0, 100_000)); });
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport });
  await checkNow(r);
  r.updater.act('install');
  await until('some of it', () => r.state().percent > 0);
  const shown = r.shown.length;
  await r.updater.stop();
  assert.deepEqual([r.files(), r.started.length], [[], 0]);
  assert.equal(r.shown.length, shown, 'the page is gone by then');
  for (const word of ['check', 'install']) r.updater.act(word);
  await r.clock.pass(DAY);
  assert.equal(feed.asked.length, 2, 'and nothing begins any more');

  const waiting = rig(t, { source: sourceOf(feed), request: nodeTransport });
  publish(feed);
  await checkNow(waiting);
  waiting.app.transfers = [transfer('running')];
  await installNow(waiting, 'waiting');
  await waiting.updater.stop();
  assert.deepEqual([waiting.files(), waiting.held, waiting.started.length], [[], [], 0]);
});

test('update: a server that says nothing is given up, before the answer and in the middle of it', async () => {
  const signal = new AbortController().signal;
  const seen: AbortSignal[] = [];
  const silent: Transport = (_url, s) => (seen.push(s), new Promise(() => {}));
  const halfway: Transport = async (_url, s) => (seen.push(s), { status: 200, location: null, length: 10, body: (async function* () { yield Buffer.from('half'); await new Promise(() => {}); })() });
  const o = { feed: null, signal, stallMs: 30 };
  await assert.rejects(fetchSmall('https://github.com/x', 10, { ...o, request: silent }), (e) => e instanceof UpdateError && e.failure === 'network' && /too long/.test(e.message));
  await assert.rejects(fetchSmall('https://github.com/x', 10, { ...o, request: halfway }), (e) => e instanceof UpdateError && e.failure === 'network');
  let got = '';
  await assert.rejects(fetchExactly('https://github.com/x', 10, async (p) => void (got += Buffer.from(p)), { ...o, request: halfway }), (e) => e instanceof UpdateError && e.failure === 'damaged');
  assert.equal(got, 'half');
  assert.ok(seen.every((s) => s.aborted), 'and the connection with it');
});

test('update: a server that only drips is given up as well: the manifest after a minute, the installer after an hour', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signal = new AbortController().signal;
  const EVERY = 20_000; // less than STALL_MS: there is always something new
  const get = { small: (o: FetchOptions) => fetchSmall('https://github.com/x', 1e6, o), installer: (o: FetchOptions) => fetchExactly('https://github.com/x', 1e6, async () => {}, o) };
  for (const [what, total, failure] of [['small', 60_000, 'network'], ['installer', HOUR, 'damaged']] as const) {
    let last: AbortSignal | undefined;
    const drip: Transport = async (_url, s) => {
      last = s;
      return { status: 200, location: null, length: null, body: (async function* () { for (;;) { await new Promise((ok) => setTimeout(ok, EVERY)); yield Buffer.from('x'); } })() };
    };
    let end: unknown = 'none yet';
    void get[what]({ request: drip, feed: null, signal }).catch((e: unknown) => (end = e));
    await rest();
    for (let ms = EVERY; ms < total; ms += EVERY) {
      t.mock.timers.tick(EVERY);
      await rest();
    }
    t.mock.timers.tick(EVERY - 1);
    await rest();
    assert.deepEqual([end, last!.aborted], ['none yet', false], what);
    t.mock.timers.tick(1);
    await rest();
    assert.ok(end instanceof UpdateError && end.failure === failure && /in time/.test(end.message), `${what}: ${String(end)}`);
    assert.equal(last!.aborted, true, 'and the connection with it');
  }

  // a file that is there earlier leaves no clock behind
  let ticking = 0;
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  t.mock.method(globalThis, 'setTimeout', ((f: () => void, ms: number) => (ticking++, set(f, ms))) as typeof setTimeout);
  t.mock.method(globalThis, 'clearTimeout', ((id: NodeJS.Timeout) => (ticking--, clear(id))) as typeof clearTimeout);
  assert.equal(String(await fetchSmall('https://github.com/x', 10, { request: tableTransport({ 'https://github.com/x': { bytes: Buffer.from('there') } }), feed: null, signal })), 'there');
  assert.equal(ticking, 0);
});

test('update: the time for a file is one for all of it, also when it runs out between two redirects', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const asked: string[] = [];
  const slow: Transport = async (url) => {
    asked.push(url);
    await new Promise((ok) => setTimeout(ok, 25_000));
    return { status: 302, location: `/step${asked.length}`, length: null, body: (async function* () {})() };
  };
  let end: unknown = 'none yet';
  void fetchSmall('https://github.com/x', 10, { request: slow, feed: null, signal: new AbortController().signal }).catch((e: unknown) => (end = e));
  for (let i = 0; i < 3; i++) {
    await rest();
    t.mock.timers.tick(25_000);
  }
  await rest();
  assert.ok(end instanceof UpdateError && end.failure === 'network', String(end));
  assert.equal(asked.length, 3, 'and nothing more is sent');
});

test('update: leftovers of earlier downloads go by name; nothing else in the folder is touched', () => {
  const dataDir = tempDir('shift-sweep-');
  const root = path.join(dataDir, ...UPDATE_FOLDER);
  assert.equal(sweepInstallers(dataDir, BRAND.installerName), 0, 'no folder yet');
  const put = (name: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), '');
  };
  const own = [`0123456789abcdef/${installerFile('0.1.2')}`, `fedcba9876543210/${installerFile('0.1.3')}.part`];
  const others = ['state.json', installerFile('0.1.2'), `mine/${installerFile('0.1.2')}`, '00000000000000aa/notes.txt', `00000000000000bb/${brandOf('release').installerName}-0.1.2.exe`, `00000000000000cc/sub/${installerFile('0.1.2')}`];
  [...own, ...others].forEach(put);
  fs.mkdirSync(path.join(root, '00000000000000dd'));
  const elsewhere = tempDir('shift-elsewhere-');
  fs.writeFileSync(path.join(elsewhere, installerFile('0.1.2')), '');
  fs.symlinkSync(elsewhere, path.join(root, 'aaaaaaaaaaaaaaaa'), 'junction');
  assert.equal(sweepInstallers(dataDir, BRAND.installerName), 0);
  for (const name of own) assert.ok(!fs.existsSync(path.dirname(path.join(root, name))), name);
  assert.ok(!fs.existsSync(path.join(root, '00000000000000dd')), 'an empty one goes too');
  for (const name of others) assert.ok(fs.existsSync(path.join(root, name)), name);
  assert.ok(fs.existsSync(path.join(elsewhere, installerFile('0.1.2'))), 'nothing behind a link');
});

test('update: the way to the download folder has to consist of plain folders', async (t) => {
  const feed = await feedServer(t);
  publish(feed);
  const elsewhere = tempDir('shift-elsewhere-');
  const dataDir = tempDir('shift-update-');
  fs.symlinkSync(elsewhere, path.join(dataDir, 'cache'), 'junction');
  const r = rig(t, { source: sourceOf(feed), request: nodeTransport, dataDir });
  await checkNow(r);
  await installNow(r, 'failed', 'installing');
  assert.equal(r.started.length, 0);
  assert.deepEqual(feed.asked, [MANIFEST_PATH]);
});

test('update: what a request of the app carries: no cookie, no sign-in, no id, no version, and no redirect by itself', async () => {
  class Request extends EventEmitter {
    aborted = false;
    options: Record<string, unknown>;
    constructor(options: Record<string, unknown>) { super(); this.options = options; }
    end(): void { this.emit('sent'); }
    abort(): void { this.aborted = true; this.emit('abort'); }
  }
  const made: Request[] = [];
  const net = { request: (o: Record<string, unknown>) => (made.push(new Request(o)), made.at(-1)!) } as unknown as Net;
  const session = { of: 'its own' } as unknown as Session;
  const transport = netTransport(net, session, BRAND.productName);
  const stop = new AbortController();

  const redirected = transport('https://github.com/x', stop.signal);
  const [first] = made;
  assert.deepEqual(first.options, {
    method: 'GET', url: 'https://github.com/x', session, redirect: 'manual', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    headers: { 'User-Agent': BRAND.productName, 'Accept-Language': 'en', 'Accept-Encoding': 'identity' },
  });
  assert.doesNotMatch(JSON.stringify(first.options.headers), /\d|chrome|electron/i);
  first.emit('redirect', 302, 'GET', 'https://github.com/y', {});
  first.emit('error', new Error('Redirect was cancelled')); // Electron says so when nobody goes along
  const to = await redirected;
  assert.deepEqual([to.status, to.location, made.length], [302, 'https://github.com/y', 1]);
  for await (const _ of to.body) assert.fail('a redirect has no body');

  const answered = transport('https://github.com/x', stop.signal);
  const body = Object.assign(new EventEmitter(), { statusCode: 200, headers: { 'content-length': '12', 'set-cookie': ['a=1'] } });
  made[1].emit('response', body);
  const answer = await answered;
  assert.deepEqual([answer.status, answer.length, answer.location, answer.body], [200, 12, null, body]);
  body.emit('error', new Error('net::ERR_CONNECTION_RESET')); // nobody listens any more: that must not end the app
  stop.abort();
  assert.equal(made[1].aborted, true);

  await assert.rejects(transport('https://github.com/x', stop.signal));
  assert.equal(made.length, 2, 'called off before it began: no request');
  const broken = transport('https://github.com/x', new AbortController().signal);
  made[2].emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));
  await assert.rejects(broken, /DISCONNECTED/);
  for (const length of ['12, 12', '-1', 'x', '']) {
    const odd = transport('https://github.com/x', new AbortController().signal);
    made.at(-1)!.emit('response', Object.assign(new EventEmitter(), { statusCode: 200, headers: { 'content-length': length } }));
    assert.equal((await odd).length, null, `"${length}" is no length`);
  }
});

test('update: what the start of a program gives back: its exit code, a way to end it, or that Windows did not start it', windows, async () => {
  assert.deepEqual(INSTALLER_ARGS, ['/S', '--force-run']);
  // a harmless program of Windows that knows neither argument
  const { ended } = await startInstaller(path.join(process.env.SystemRoot!, 'System32', 'whoami.exe'), process.env);
  assert.equal(await ended, 1);
  await assert.rejects(startInstaller(path.join(tempDir('shift-none-'), 'missing.exe'), process.env), /ENOENT/);
  // one that would stay for a minute: `kill` ends it, and does nothing when it is gone already
  const stays = ((_file: string, _args: string[], options: object) => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], options)) as unknown as typeof spawn;
  const running = await startInstaller('setup.exe', process.env, stays);
  running.kill();
  assert.equal(await running.ended, null);
  running.kill();
  const got: unknown[] = [];
  const run = ((...args: unknown[]) => { got.push(...args); throw new Error('enough'); }) as unknown as typeof spawn;
  await assert.rejects(startInstaller('X:\\setup.exe', { SystemRoot: 'C:\\Windows', A: 'b', ELECTRON_RUN_AS_NODE: '1' }, run), /enough/);
  assert.deepEqual(got, ['X:\\setup.exe', ['/S', '--force-run'], { cwd: 'C:\\Windows\\System32', env: { SystemRoot: 'C:\\Windows', A: 'b' }, detached: true, stdio: 'ignore', shell: false }]);
});
