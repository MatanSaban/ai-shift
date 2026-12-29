// The gate of the updater: what counts as a manifest that AI-Shift may act on. The rows are those of the test table in
// the design of the updater; the ones that need a server are in update.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { installerUrl, manifestUrl, RELEASE_KEYS, updateSource } from '../../src/main/update/keys.ts';
import { isNewer, MAX_INSTALLER, MAX_MANIFEST, publicKey, readManifest, UpdateError } from '../../src/main/update/manifest.ts';
import { BRAND, brandOf } from '../../src/shared/brand.ts';
import { contentFor, installerFile, makeSigner, signedManifest } from './updates.ts';

const owner = makeSigner();
const spare = makeSigner();
const stranger = makeSigner();
const keys = [owner.key, spare.key];
const installer = Buffer.from('an installer');
const want = { app: BRAND.appId, installerName: BRAND.installerName, version: '0.9.0' };
const good = contentFor('0.10.0', installer);

const refusal = (raw: Buffer | string, message?: RegExp): void => {
  assert.throws(() => readManifest(Buffer.from(raw), keys, want), (e) => e instanceof UpdateError && e.failure === 'refused' && (!message || message.test(e.message)));
};

test('update, row 1: a manifest that the owner signed says which version there is and what its installer has', () => {
  assert.deepEqual(readManifest(signedManifest(good, owner), keys, want), { version: '0.10.0', file: installerFile('0.10.0'), size: installer.length, sha512: good.sha512 });
});

test('update, row 2: without a valid signature over exactly these bytes nothing in a manifest counts', () => {
  refusal(signedManifest(good, stranger), /signature/);

  const { signed, signature } = JSON.parse(String(signedManifest(good, owner))) as { signed: string; signature: string };
  const box = (o: unknown): string => JSON.stringify(o);
  assert.ok(readManifest(Buffer.from(box({ signed, signature })), keys, want));
  for (let at = 0; at < signed.length; at++) {
    const other = signed[at] === 'x' ? 'y' : 'x';
    refusal(box({ signed: signed.slice(0, at) + other + signed.slice(at + 1), signature }), /signature/);
  }
  refusal(box({ signed: `${signed} `, signature }), /signature/);

  refusal(box({ signed }), /not a manifest/);
  refusal(box({ signed, signature: null }), /not a manifest/);
  refusal(box({ signed, signature: [signature] }), /not a manifest/);
  const bytes = Buffer.from(signature, 'base64');
  for (const [why, text] of Object.entries({
    empty: '',
    short: bytes.subarray(0, 63).toString('base64'),
    long: Buffer.concat([bytes, Buffer.from([0])]).toString('base64'),
    twice: signature + signature,
    'another spelling': signature.replace(/=+$/, ''),
    'something in between': `${signature.slice(0, 10)}\n${signature.slice(10)}`,
    hex: bytes.toString('hex'),
    'not base64': '*'.repeat(88),
  })) {
    assert.notEqual(text, signature, why);
    refusal(box({ signed, signature: text }), /signature/);
  }
  assert.throws(() => readManifest(signedManifest(good, owner), [], want), /signature/, 'no key, no update');
});

test('update, row 2: what stands in a manifest is not looked at before its signature', () => {
  // each of these would be refused for its content; the signature comes first
  for (const content of [{ ...good, format: 'update-9' }, { ...good, app: 'Other' }, { ...good, version: 'x' }, 'text', null, 7]) {
    refusal(signedManifest(content, stranger), /signature/);
  }
  refusal(JSON.stringify({ signed: '{', signature: stranger.sign('{') }), /signature/);
  refusal(JSON.stringify({ signed: '{', signature: owner.sign('{') }), /format/);
});

test('update, row 3: every key of the list counts, and only an Ed25519 key is one', () => {
  assert.equal(readManifest(signedManifest(good, spare), keys, want)?.version, '0.10.0');
  assert.equal(readManifest(signedManifest(good, spare), ['no key at all', spare.key], want)?.version, '0.10.0', 'a damaged entry does not get in the way of the others');

  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const text = rsa.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  assert.equal(publicKey(text), null);
  const signed = JSON.stringify(good);
  assert.throws(() => readManifest(Buffer.from(JSON.stringify({ signed, signature: sign('sha256', Buffer.from(signed), rsa.privateKey).toString('base64') })), [text], want), /signature/);
});

test('update, row 5: a size over the cap is refused, whoever signed it', () => {
  assert.equal(readManifest(signedManifest({ ...good, size: MAX_INSTALLER }, owner), keys, want)?.size, MAX_INSTALLER);
  for (const size of [MAX_INSTALLER + 1, 0, -1, 1.5, null, '100', [100]]) refusal(signedManifest({ ...good, size }, owner), /size/);
});

test('update, row 6: only a version that is really newer counts', () => {
  const offered = (version: string, running: string): unknown => readManifest(signedManifest(contentFor(version, installer), owner), keys, { ...want, version: running })?.version ?? null;
  assert.equal(offered('0.10.0', '0.9.0'), '0.10.0');
  assert.equal(offered('0.9.0', '0.10.0'), null);
  assert.equal(offered('0.1.1', '0.1.0'), '0.1.1');
  assert.equal(offered('1.0.0', '0.99.99'), '1.0.0');
  assert.equal(offered('0.9.0', '0.9.0'), null, 'the same');
  assert.equal(offered('0.8.9', '0.9.0'), null, 'older');
  for (const version of ['1.0', '1.0.0-beta', '01.2.3', 'v1.2.3', '1.2.3.4', '1.2.3 ', '1.2.3\n', '1..3', '1.2.x', '10000.0.0', '٣.0.0', '']) {
    refusal(signedManifest(contentFor(version, installer), owner), /not a version/);
    assert.equal(isNewer(version, '0.0.1'), false, version);
    assert.equal(isNewer('9.9.9', version), false, `nothing is newer than "${version}"`);
  }
  for (const version of [null, 1, ['1.2.3']]) refusal(signedManifest({ ...good, version }, owner), /not a version/);
});

test('update, row 7: another app, another file name, another format, too long', () => {
  const other = brandOf('release');
  assert.notEqual(other.appId, BRAND.appId, 'the tests run as the test edition');
  refusal(signedManifest({ ...good, app: other.appId }, owner), /another app/);
  assert.throws(() => readManifest(signedManifest(good, owner), keys, { app: other.appId, installerName: other.installerName, version: '0.1.0' }), /another app/, 'and the other way round');

  for (const file of [`${other.installerName}-0.10.0.exe`, installerFile('0.10.1'), `..\\${installerFile('0.10.0')}`, `sub/${installerFile('0.10.0')}`, `C:\\${installerFile('0.10.0')}`, `${installerFile('0.10.0')}:stream`, installerFile('0.10.0').toUpperCase(), 'cmd.exe', '', null]) {
    refusal(signedManifest({ ...good, file }, owner), /name of the installer/);
  }
  for (const format of ['update-2', '', null, 1]) refusal(signedManifest({ ...good, format }, owner), /format/);
  for (const sha512 of ['', 'a'.repeat(127), 'A'.repeat(128), `${'a'.repeat(128)}\n`, 'g'.repeat(128), null]) refusal(signedManifest({ ...good, sha512 }, owner), /hash/);
  for (const raw of ['', '[]', 'null', '"text"', 'not json', '{}']) refusal(raw, /not a manifest/);

  const signed = JSON.stringify(good);
  const padded = (length: number): string => {
    const text = JSON.stringify({ signed, signature: owner.sign(signed) });
    return text + ' '.repeat(length - text.length);
  };
  assert.ok(readManifest(Buffer.from(padded(MAX_MANIFEST)), keys, want));
  refusal(padded(MAX_MANIFEST + 1), /longer/);
});

test('update, row 11: the test edition has no address, and the public one only its own', () => {
  assert.equal(updateSource(), null, 'nothing was built here: the test channel without a feed');
  assert.equal(updateSource(brandOf('test'), null), null);

  const release = updateSource(brandOf('release'), null)!;
  assert.deepEqual(release, { url: `${brandOf('release').repositoryUrl}/releases`, keys: RELEASE_KEYS, feed: false });
  assert.equal(manifestUrl(release), `${brandOf('release').repositoryUrl}/releases/latest/download/update.json`);
  assert.equal(installerUrl(release, '0.1.2', 'AI-Shift-Setup-0.1.2.exe'), `${brandOf('release').repositoryUrl}/releases/download/v0.1.2/AI-Shift-Setup-0.1.2.exe`);
  assert.equal(updateSource({ ...brandOf('release'), updateUrl: '' }, null), null, 'without an address nothing is looked for');
  assert.ok(RELEASE_KEYS.length > 0 && RELEASE_KEYS.every((k) => publicKey(k)), 'every key in the list is one');

  const feed = { url: 'http://127.0.0.1:7999', keys: [owner.key] };
  assert.deepEqual(updateSource(brandOf('release'), feed), release, 'a feed means nothing to the public edition');
  assert.deepEqual(updateSource(brandOf('test'), feed), { url: feed.url, keys: feed.keys, feed: true });
  for (const url of ['http://127.0.0.1', 'http://localhost:7999', 'http://127.0.0.2:7999', 'http://127.0.0.1:7999/x', 'http://127.0.0.1:7999@example.com', 'https://example.com', 'http://127.0.0.1:79990000', 'http://127.0.0.1:0']) {
    assert.equal(updateSource(brandOf('test'), { ...feed, url }), null, url);
  }
});
