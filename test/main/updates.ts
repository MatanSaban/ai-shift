// What the tests of the updater share: keys that are made in memory in every run, manifests signed with them, a feed on
// this PC, a clock that is moved by hand, and an installer that is none. Nothing here knows a real key, asks a server
// outside this PC or starts a program.
import { EventEmitter } from 'node:events';
import type { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { tempDir } from '../engine/core/tmp.ts';
import { defaultSettings } from '../../src/engine/settings.ts';
import type { Answer, Transport } from '../../src/main/update/fetch.ts';
import { startInstaller, UPDATE_FOLDER } from '../../src/main/update/install.ts';
import type { Source } from '../../src/main/update/keys.ts';
import { createUpdater, type Updater, type UpdaterOptions } from '../../src/main/update/updater.ts';
import { BRAND } from '../../src/shared/brand.ts';
import type { AppState, TransferInfo, TransferState } from '../../src/shared/contract.ts';
import type { UpdateState } from '../../src/shared/ui-bridge.ts';

// ---- keys and manifests ------------------------------------------------------------------------------

export interface Signer {
  /** the public half, as it stands in src/main/update/keys.ts */
  key: string;
  sign(text: string): string;
}

export function makeSigner(): Signer {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    key: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    sign: (text) => sign(null, Buffer.from(text), privateKey).toString('base64'),
  };
}

export const sha512 = (bytes: Uint8Array): string => createHash('sha512').update(bytes).digest('hex');

export const installerFile = (version: string): string => `${BRAND.installerName}-${version}.exe`;

/** The content of a manifest for this app, before it is signed. */
export function contentFor(version: string, installer: Uint8Array): Record<string, unknown> {
  return { format: 'update-1', app: BRAND.appId, version, file: installerFile(version), size: installer.length, sha512: sha512(installer), released: '2027-01-05' };
}

/** `update.json` as it lies in a release. */
export function signedManifest(content: unknown, by: Signer): Buffer {
  const signed = JSON.stringify(content);
  return Buffer.from(JSON.stringify({ signed, signature: by.sign(signed) }));
}

// ---- a feed on this PC -------------------------------------------------------------------------------

export const MANIFEST_PATH = '/latest/download/update.json';
export const installerPath = (version: string): string => `/download/v${version}/${installerFile(version)}`;

export interface FeedServer {
  url: string;
  /** the paths that were asked for, in order */
  asked: string[];
  headers: http.IncomingHttpHeaders[];
  /** what lies where; a function answers by itself */
  files: Map<string, Buffer | ((res: http.ServerResponse) => void)>;
}

export async function feedServer(t: TestContext): Promise<FeedServer> {
  const feed: FeedServer = { url: '', asked: [], headers: [], files: new Map() };
  const server = http.createServer((req, res) => {
    feed.asked.push(req.url!);
    feed.headers.push(req.headers);
    const file = feed.files.get(req.url!);
    if (typeof file === 'function') return file(res);
    if (!file) return void res.writeHead(404).end('Not Found');
    res.writeHead(200, { 'content-length': file.length }).end(file);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  feed.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return feed;
}

/** What Electron's `net` is in the app: one request, and a redirect is only an answer. */
export const nodeTransport: Transport = (url, signal) =>
  new Promise((ok, fail) => {
    const req = http.get(url, { signal, agent: false }, (res) => {
      res.on('error', () => undefined);
      const length = res.headers['content-length'];
      ok({ status: res.statusCode!, location: res.headers.location ?? null, length: length === undefined ? null : Number(length), body: res });
    });
    req.on('error', fail);
  });

/** Answers out of a table instead of a network. What is not in it cannot be reached. */
export function tableTransport(answers: Record<string, Partial<Answer> & { bytes?: Uint8Array }>): Transport & { asked: string[] } {
  const asked: string[] = [];
  const request: Transport = async (url) => {
    asked.push(url);
    const a = Object.hasOwn(answers, url) ? answers[url] : null;
    if (!a) throw new Error('net::ERR_CONNECTION_REFUSED');
    const { bytes, ...given } = a;
    return { status: 200, location: null, length: bytes?.length ?? null, body: (async function* () { if (bytes) yield bytes; })(), ...given };
  };
  return Object.assign(request, { asked });
}

// ---- time, and the rest of the app ---------------------------------------------------------------------

export interface Clock {
  now(): number;
  after(ms: number, f: () => void): () => void;
  /** Lets time pass. What becomes due runs in its order, and everything it starts comes to rest before the next one. */
  pass(ms: number): Promise<void>;
}

export function fakeClock(at = Date.UTC(2027, 0, 5, 9)): Clock {
  let now = at;
  let timers: { at: number; f: () => void }[] = [];
  return {
    now: () => now,
    after(ms, f) {
      const timer = { at: now + ms, f };
      timers.push(timer);
      return () => void (timers = timers.filter((x) => x !== timer));
    },
    async pass(ms) {
      const end = now + ms;
      for (;;) {
        const next = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now = Math.max(now, next.at);
        timers = timers.filter((x) => x !== next);
        next.f();
        await rest();
      }
      now = end;
    },
  };
}

/** Everything that can go on without a server or the disk has gone on. */
export async function rest(): Promise<void> {
  for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
}

/** Waits for something that needs the real server or disk. */
export async function until(what: string, there: () => boolean): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (there()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`never happened: ${what}`);
}

export const transfer = (state: TransferState): TransferInfo => ({ id: `tr_${state}`, taskId: 't', fromAccountId: 'claude:a', toAccountId: 'claude:b', method: 'claude_desktop', state, trigger: 'limit', startsAt: null, updatedAt: 0, detail: null });

/** Plays the installer: what it was started with, and its end. `killed` = AI-Shift ended it; it is gone when `end` says so. */
export interface FakeInstaller { file: string; args: readonly string[]; options: Record<string, unknown>; killed: boolean; end(code: number | null): void }

/** `spawn` for `startInstaller`. `fail` = Windows does not start it. */
export function fakeSpawn(started: FakeInstaller[], fail?: () => 'throw' | 'event' | null): typeof spawn {
  return ((file: string, args: readonly string[], options: Record<string, unknown>) => {
    const how = fail?.() ?? null;
    if (how === 'throw') throw Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' });
    const child = Object.assign(new EventEmitter(), { unref() {}, kill: () => (one.killed = true) });
    const one: FakeInstaller = { file, args, options, killed: false, end: (code) => void child.emit('exit', code, null) };
    if (how === 'event') setImmediate(() => child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' })));
    else {
      started.push(one);
      setImmediate(() => child.emit('spawn'));
    }
    return child;
  }) as unknown as typeof spawn;
}

export interface Rig {
  updater: Updater;
  clock: Clock;
  dataDir: string;
  app: AppState;
  /** every state the page got */
  shown: UpdateState[];
  /** the newest one, asked for */
  state(): UpdateState;
  started: FakeInstaller[];
  /** files that are held right now */
  held: string[];
  log: { level: string; msg: string; data: Record<string, unknown> }[];
  screen: { fullscreen: boolean | undefined; welcome: boolean };
  /** what lies in the download folder: names, below their folder */
  files(): string[];
  /** the same PC after a restart of the app */
  restart(more?: Partial<UpdaterOptions>): Rig;
}

/** An updater with everything around it. Where nothing else is said the installed version is 0.1.1. */
export function rig(t: TestContext, o: { source: Source; request: Transport; spawn?: (started: FakeInstaller[]) => typeof spawn; dataDir?: string; clock?: Clock } & Partial<Omit<UpdaterOptions, 'source' | 'request' | 'start'>>): Rig {
  const { spawn: spawnFor = fakeSpawn, clock = fakeClock(), dataDir = tempDir('shift-update-'), ...given } = o;
  const app: AppState = { now: 0, accounts: [], transfers: [], activity: [], settings: defaultSettings(), notices: [] };
  const started: FakeInstaller[] = [];
  const held: string[] = [];
  const shown: UpdateState[] = [];
  const log: Rig['log'] = [];
  const screen: Rig['screen'] = { fullscreen: false, welcome: false };
  const run = spawnFor(started);
  const options: UpdaterOptions = {
    version: '0.1.1',
    dataDir,
    installDir: dataDir,
    env: { ...process.env },
    // the real one (signature.ts) has its own test
    hold(file) {
      const real = fs.realpathSync.native(file);
      held.push(real);
      return { path: real, close: () => void (held.includes(real) && held.splice(held.indexOf(real), 1)) };
    },
    start: (file) => startInstaller(file, process.env, run),
    state: () => app,
    fullscreen: () => screen.fullscreen,
    welcome: () => screen.welcome,
    show: (s) => void shown.push(s),
    log: (level, msg, data) => void log.push({ level, msg, data: (data ?? {}) as Record<string, unknown> }),
    now: clock.now,
    after: clock.after,
    free: async () => 1e12,
    ...given,
  };
  const updater = createUpdater(options);
  t.after(() => updater.stop());
  const folder = path.join(dataDir, ...UPDATE_FOLDER);
  return {
    updater, clock, dataDir, app, shown, started, held, log, screen,
    state: () => updater.act('get'),
    files: () => fs.readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((n) => n !== 'state.json').sort(),
    restart: (more = {}) => rig(t, { ...o, ...more, dataDir, clock }),
  };
}
