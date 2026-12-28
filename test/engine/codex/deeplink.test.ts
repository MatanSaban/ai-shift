import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildNewThreadUrl, detectDeepLinkSupport, scanDeepLinkSupport, scanForNewThreadPrompt,
} from '../../../src/engine/codex/deeplink.ts';
import { tempDir } from './helpers.ts';

// Hand-written stand-ins for a bundle: only the markers the scanner looks for, with neutral filler.
const MARK = '"newThread"';
const ROUTER = 'first part; links(["alpha","mode","beta","prompt"]); second part; route("newThread");';
const BUILDER = 'third part; values = link.getAll("mode"); some filler; result = { codexAppMode: values, to: "newThread" };';
const ENUM = 'fourth part; choices = ["chat","work","codex"]; more filler;';
const RENDERER = 'fifth part; parsed = shape.safeParse(place.state); apply(parsed.codexAppMode);';

const pad = (n: number, c = 'x') => c.repeat(n);

test('detects the new-thread-with-prompt route, also across a 4 MB chunk boundary', async () => {
  const d = tempDir('deeplink');
  const yes = join(d, 'yes.asar');
  writeFileSync(yes, 'a'.repeat(1000) + ROUTER + 'b'.repeat(1000));
  assert.equal(await scanForNewThreadPrompt(yes), true);

  const boundary = join(d, 'boundary.asar');
  const at = 4 * 1024 * 1024 - 5 - ROUTER.indexOf(MARK); // the mark straddles the first read chunk
  writeFileSync(boundary, Buffer.concat([Buffer.alloc(at, 0x61), Buffer.from(ROUTER), Buffer.alloc(5000, 0x62)]));
  assert.equal(await scanForNewThreadPrompt(boundary), true);

  const no = join(d, 'no.asar');
  writeFileSync(no, 'x'.repeat(2000) + '{kind:"newThread"}' + 'y'.repeat(2000) + '"prompt"');
  assert.equal(await scanForNewThreadPrompt(no), false);
});

test('mode support: all three conditions -> true, each one missing -> false', async () => {
  const d = tempDir('deeplink-mode');
  const parts = { ROUTER, BUILDER, ENUM, RENDERER };
  const write = (name: string, omit: string | null): string => {
    const f = join(d, `${name}.asar`);
    const body = Object.entries(parts).filter(([k]) => k !== omit).map(([, v]) => pad(3000) + v).join('') + pad(3000);
    writeFileSync(f, body);
    return f;
  };
  assert.deepEqual(await scanDeepLinkSupport(write('all', null)), { prompt: true, mode: true });
  assert.deepEqual(await scanDeepLinkSupport(write('no-builder', 'BUILDER')), { prompt: true, mode: false });
  assert.deepEqual(await scanDeepLinkSupport(write('no-enum', 'ENUM')), { prompt: true, mode: false });
  assert.deepEqual(await scanDeepLinkSupport(write('no-renderer', 'RENDERER')), { prompt: true, mode: false });
  // router without "mode" in its parameter list
  const oldRouter = join(d, 'old-router.asar');
  writeFileSync(oldRouter, [ROUTER.replace('"mode",', ''), BUILDER, ENUM, RENDERER].map((v) => pad(3000) + v).join(''));
  assert.deepEqual(await scanDeepLinkSupport(oldRouter), { prompt: true, mode: false });
  // no prompt route at all: mode is never reported without it
  assert.deepEqual(await scanDeepLinkSupport(write('no-router', 'ROUTER')), { prompt: false, mode: false });
  // codexAppMode too far from safeParse(<id>.state)
  const far = join(d, 'far.asar');
  writeFileSync(far, [ROUTER, BUILDER, ENUM, RENDERER.replace('.state);', `.state);${pad(200, ' ')}`)].map((v) => pad(3000) + v).join(''));
  assert.deepEqual(await scanDeepLinkSupport(far), { prompt: true, mode: false });
});

test('mode markers split across chunk borders are still found', async () => {
  const d = tempDir('deeplink-split');
  const chunk = 1024;
  for (const [i, marker] of [ROUTER, BUILDER, ENUM, RENDERER].entries()) {
    // put each marker in turn across a chunk border, at several split points
    for (const cut of [1, 7, Math.floor(marker.length / 2), marker.length - 3]) {
      const others = [ROUTER, BUILDER, ENUM, RENDERER].filter((_, j) => j !== i).map((v) => pad(2500) + v).join('');
      const lead = pad(chunk * 3 - cut, 'a');
      const f = join(d, `split-${i}-${cut}.asar`);
      writeFileSync(f, lead + marker + pad(2500) + others + pad(10));
      assert.deepEqual(await scanDeepLinkSupport(f, chunk), { prompt: true, mode: true }, `marker ${i} cut at ${cut}`);
    }
  }
  // file that ends right after the last marker (final check on the tail)
  const end = join(d, 'end.asar');
  writeFileSync(end, pad(5000) + BUILDER + pad(3000) + ENUM + pad(3000) + RENDERER + pad(3000) + ROUTER);
  assert.deepEqual(await scanDeepLinkSupport(end, chunk), { prompt: true, mode: true });
});

test('result is cached per version; an old entry without newThreadMode is re-scanned once', async () => {
  const d = tempDir('deeplink-cache');
  const asar = join(d, 'app.asar');
  writeFileSync(asar, ROUTER);
  const cache = join(d, 'cache', 'codex-app.json');
  const a = await detectDeepLinkSupport(asar, '1.0', cache, () => 1);
  assert.equal(a.newThreadPrompt, true);
  assert.equal(a.newThreadMode, false);
  rmSync(asar);
  const b = await detectDeepLinkSupport(asar, '1.0', cache, () => 2);
  assert.equal(b.checkedAt, 1, 'served from cache');
  await assert.rejects(detectDeepLinkSupport(asar, '2.0', cache, () => 3)); // new version: re-scan
  assert.equal((await detectDeepLinkSupport(null, '2.0', cache, () => 4)).newThreadPrompt, false);

  // an entry of an older version (no newThreadMode) counts as not cached
  const d2 = tempDir('deeplink-cache-old');
  const asar2 = join(d2, 'app.asar');
  writeFileSync(asar2, [ROUTER, BUILDER, ENUM, RENDERER].join(pad(1000)));
  const cache2 = join(d2, 'cache', 'codex-app.json');
  mkdirSync(join(d2, 'cache'));
  writeFileSync(cache2, JSON.stringify({ version: '1.0', newThreadPrompt: true, checkedAt: 5 }));
  const c = await detectDeepLinkSupport(asar2, '1.0', cache2, () => 6);
  assert.deepEqual(c, { version: '1.0', newThreadPrompt: true, newThreadMode: true, checkedAt: 6 });
  rmSync(asar2);
  assert.equal((await detectDeepLinkSupport(asar2, '1.0', cache2, () => 7)).checkedAt, 6, 'the new entry is cached');
});

test('buildNewThreadUrl encodes prompt and path', () => {
  const url = buildNewThreadUrl('שלום עולם + brief: D:\\tmp\\x y.md', 'D:\\Projects\\דמו');
  assert.ok(url.startsWith('codex://threads/new?prompt='));
  assert.ok(!url.includes('+'), 'no + for spaces');
  const u = new URL(url);
  assert.equal(u.host, 'threads');
  assert.equal(u.pathname, '/new');
  assert.equal(u.searchParams.get('prompt'), 'שלום עולם + brief: D:\\tmp\\x y.md');
  assert.equal(u.searchParams.get('path'), 'D:\\Projects\\דמו');
  assert.equal(u.searchParams.has('mode'), false, 'no mode by default');
  assert.equal(new URL(buildNewThreadUrl('p', null)).searchParams.has('path'), false);
});

test('buildNewThreadUrl carries exactly one mode, only work or codex', () => {
  for (const mode of ['work', 'codex'] as const) {
    const url = buildNewThreadUrl('a b', 'D:\\Projects\\דמו', mode);
    const u = new URL(url);
    assert.deepEqual(u.searchParams.getAll('mode'), [mode]);
    assert.equal(u.searchParams.get('path'), 'D:\\Projects\\דמו');
    assert.equal(u.searchParams.get('prompt'), 'a b');
    assert.ok(url.includes('a%20b') && !url.includes('+'));
  }
  assert.equal(new URL(buildNewThreadUrl('p', null, null)).searchParams.has('mode'), false);
  // anything else is dropped (an unknown value would void the whole link in the app)
  assert.equal(new URL(buildNewThreadUrl('p', null, 'chat' as never)).searchParams.has('mode'), false);
});
