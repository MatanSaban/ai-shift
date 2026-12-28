// Does the installed Codex app accept `codex://threads/new?prompt=...&path=...[&mode=...]`?
//
// That can change with every version of the app, so it is looked up in the app's own bundle (PROBES), never by
// firing a link. Without a `mode` the app keeps the user's last chat/work choice, and a hand-over sent from
// "chat" becomes a ChatGPT chat instead of a local Codex thread. An unknown `mode` voids the whole link, so it
// is sent only when every marker of it is there.
// Both answers come from ONE streaming pass over the asar (hundreds of MB) and are cached per package
// version in <dataDir>\cache\codex-app.json.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { plainFs } from '../plainFs.ts';

export type NewThreadMode = 'work' | 'codex';

export interface DeepLinkInfo { version: string | null; newThreadPrompt: boolean; newThreadMode: boolean; checkedAt: number; }

export interface DeepLinkScan { prompt: boolean; mode: boolean; }

/** One marker to find: `test` gets the bytes around the anchor and the anchor's offset in them. */
interface Probe {
  anchor: Buffer;
  before: number;
  after: number;
  test: (win: Buffer, at: number) => boolean;
}

const NEW_THREAD = Buffer.from('"newThread"', 'latin1');
const PROMPT = Buffer.from('"prompt"', 'latin1');
const MODE = Buffer.from('"mode"', 'latin1');
const CODEX_APP_MODE = Buffer.from('codexAppMode', 'latin1');
const GET_ALL_MODE = Buffer.from('getAll("mode")', 'latin1');
const MODE_ENUM = Buffer.from('["chat","work","codex"]', 'latin1');
const SAFE_PARSE_STATE = /safeParse\([A-Za-z_$][\w$]*\.state\)/;
const WINDOW = 400;

type ProbeName = 'prompt' | 'routerMode' | 'builderMode' | 'modeEnum' | 'rendererMode';

const PROBES: Record<ProbeName, Probe> = {
  prompt: { anchor: NEW_THREAD, before: WINDOW, after: WINDOW, test: (w) => w.indexOf(PROMPT) >= 0 },
  routerMode: { anchor: NEW_THREAD, before: WINDOW, after: WINDOW, test: (w) => w.indexOf(PROMPT) >= 0 && w.indexOf(MODE) >= 0 },
  builderMode: {
    anchor: NEW_THREAD,
    before: WINDOW,
    after: 0,
    test: (w, at) => w.subarray(Math.max(0, at - 40), at).indexOf(CODEX_APP_MODE) >= 0 && w.subarray(0, at).indexOf(GET_ALL_MODE) >= 0,
  },
  modeEnum: { anchor: MODE_ENUM, before: 0, after: 0, test: () => true },
  rendererMode: {
    anchor: CODEX_APP_MODE,
    before: 120,
    after: 0,
    test: (w, at) => SAFE_PARSE_STATE.test(w.subarray(0, at).toString('latin1')),
  },
};
const NAMES = Object.keys(PROBES) as ProbeName[];
const ANCHORS = [...new Set(NAMES.map((n) => PROBES[n].anchor))];
const TAIL = Math.max(...NAMES.map((n) => PROBES[n].before + PROBES[n].after + PROBES[n].anchor.length));

/**
 * Stream-scan a bundle once for the new-thread route with a prompt and for `mode` support.
 * `chunkSize` only for tests.
 */
export async function scanDeepLinkSupport(asarPath: string, chunkSize = 4 * 1024 * 1024): Promise<DeepLinkScan> {
  const found = new Set<ProbeName>();
  const result = (): DeepLinkScan => ({
    prompt: found.has('prompt'),
    mode: found.has('prompt') && NAMES.every((n) => found.has(n)),
  });
  // Check every anchor occurrence in `buf`; with `final` false an anchor whose right-hand window runs
  // past the buffer is left for the next one (the tail keeps enough bytes before it).
  const check = (buf: Buffer, final: boolean): void => {
    for (const anchor of ANCHORS) {
      const open = NAMES.filter((n) => PROBES[n].anchor === anchor && !found.has(n));
      if (open.length === 0) continue;
      let i = buf.indexOf(anchor);
      while (i >= 0 && open.some((n) => !found.has(n))) {
        let deferred = false;
        for (const n of open) {
          if (found.has(n)) continue;
          const p = PROBES[n];
          if (!final && i + anchor.length + p.after > buf.length) {
            deferred = true;
            continue;
          }
          const from = Math.max(0, i - p.before);
          const win = buf.subarray(from, Math.min(buf.length, i + anchor.length + p.after));
          if (p.test(win, i - from)) found.add(n);
        }
        if (deferred) break; // later hits are deferred too
        i = buf.indexOf(anchor, i + 1);
      }
    }
  };
  return new Promise<DeepLinkScan>((resolve, reject) => {
    const s = plainFs.createReadStream(asarPath, { highWaterMark: chunkSize }); // another app's archive, read as bytes
    let tail: Buffer = Buffer.alloc(0);
    let done = false;
    s.on('error', (e) => {
      if (!done) reject(e);
    });
    s.on('data', (chunk) => {
      if (done) return;
      const buf: Buffer = tail.length ? Buffer.concat([tail, chunk as Buffer]) : (chunk as Buffer);
      check(buf, false);
      if (found.size === NAMES.length) {
        done = true;
        s.destroy();
        resolve(result());
        return;
      }
      tail = Buffer.from(buf.subarray(Math.max(0, buf.length - TAIL)));
    });
    s.on('end', () => {
      if (done) return;
      done = true;
      check(tail, true);
      resolve(result());
    });
  });
}

/** Stream-scan a bundle for the new-thread-with-prompt route. */
export async function scanForNewThreadPrompt(asarPath: string): Promise<boolean> {
  return (await scanDeepLinkSupport(asarPath)).prompt;
}

/** Cached per version. Unknown bundle (no asar path) = not supported. An older cache entry (no `newThreadMode`) is scanned again once. */
export async function detectDeepLinkSupport(
  asarPath: string | null,
  version: string | null,
  cacheFile: string,
  now: () => number,
): Promise<DeepLinkInfo> {
  if (!asarPath) return { version, newThreadPrompt: false, newThreadMode: false, checkedAt: now() };
  try {
    const cached = JSON.parse(await readFile(cacheFile, 'utf8')) as DeepLinkInfo;
    if (
      cached && cached.version === version && version !== null
      && typeof cached.newThreadPrompt === 'boolean' && typeof cached.newThreadMode === 'boolean'
    ) return cached;
  } catch {
    // no cache yet
  }
  const scan = await scanDeepLinkSupport(asarPath);
  const info: DeepLinkInfo = { version, newThreadPrompt: scan.prompt, newThreadMode: scan.mode, checkedAt: now() };
  try {
    await mkdir(dirname(cacheFile), { recursive: true });
    await writeFile(cacheFile, JSON.stringify(info, null, 2));
  } catch {
    // cache is optional
  }
  return info;
}

/**
 * codex://threads/new?prompt=<text>[&path=<abs dir>][&mode=work|codex] (pre-filled, never auto-sent
 * by the app). At most one `mode`, and only one of the two values above.
 */
export function buildNewThreadUrl(prompt: string, path: string | null, mode: NewThreadMode | null = null): string {
  const q = new URLSearchParams();
  q.set('prompt', prompt);
  if (path) q.set('path', path);
  if (mode === 'work' || mode === 'codex') q.set('mode', mode);
  // URLSearchParams encodes spaces as '+'; use %20 so the app's URL parser keeps them as spaces.
  return `codex://threads/new?${q.toString().replace(/\+/g, '%20')}`;
}
