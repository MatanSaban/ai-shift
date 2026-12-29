// Gets the two files of an update from GitHub: the manifest and the installer.
//
// The rules are here, above whatever carries the bytes. A `Transport` asks for exactly one address and never follows
// a redirect by itself, so every address is looked at before anything is sent to it:
// - Https on GitHub's own hosts, the usual port, at most MAX_REDIRECTS steps. Not one exact host: GitHub sends to
//   several, and changes them. This keeps the requests where the app says they go. What protects the user is the
//   signature (manifest.ts): it also holds when one of these hosts is in the wrong hands.
// - The feed of a test build (keys.ts) is the one exception: its own address on this PC, and no other.
// - A server that says nothing is given up after STALL_MS, one that only drips when the time for the whole file is over
//   (SMALL_FILE_MS, INSTALLER_MS), and an answer that is too long at the first byte too many.
// - No text of the other side goes into the log, not even the name of a host.
// A request carries no cookie, no sign-in, no id and no version of anything (`netTransport`). GitHub sees the IP
// address and which file was asked for: that is what the texts of the app say, so nothing may be added here.
import type { Net, Session } from 'electron';
import type { UpdateFailure } from '../../shared/ui-bridge.ts';
import { UpdateError } from './manifest.ts';

export const MAX_REDIRECTS = 5;
export const STALL_MS = 30_000;
/** A manifest is a few hundred bytes: all of it has to be there by then, however slowly it drips. */
const SMALL_FILE_MS = 60_000;
/** The same for an installer, on a slow line. */
const INSTALLER_MS = 60 * 60_000;

/** The beginning of an answer, as soon as its headers are there. */
export interface Answer {
  status: number;
  /** where a redirect leads */
  location: string | null;
  /** Content-Length, when the server stated one */
  length: number | null;
  body: AsyncIterable<Uint8Array>;
}

/** Asks for one address, once. Rejects when nobody answers; `signal` ends all of it, the body included. */
export type Transport = (url: string, signal: AbortSignal) => Promise<Answer>;

export interface FetchOptions {
  request: Transport;
  /** the only address a test build asks (keys.ts); null = GitHub */
  feed: string | null;
  signal: AbortSignal;
  stallMs?: number;
}

/** At least one label and a dot in front of it: `evilgithubusercontent.com` is somebody else's. */
const GITHUB_FILES = /^(?:[a-z0-9-]+\.)+githubusercontent\.com$/;

/** May AI-Shift ask at this address? */
export function mayAsk(url: URL, feed: string | null): boolean {
  if (url.username || url.password) return false;
  if (feed !== null) return url.origin === feed;
  return url.protocol === 'https:' && url.port === '' && (url.hostname === 'github.com' || GITHUB_FILES.test(url.hostname));
}

const REDIRECTS = [301, 302, 303, 307, 308];

/** What the log says about an address that is not asked: at which step, and which protocol. The rest is text of the other side. */
function notAsked(url: URL | null, step: number): UpdateError {
  const kind = !url ? 'it is none' : url.protocol === 'https:' ? 'https' : url.protocol === 'http:' ? 'http' : 'another protocol';
  return new UpdateError('network', `${step ? 'a redirect leads to an address' : 'the first address is one'} that is not asked (${kind})`);
}

/** The answer behind all the redirects. */
async function follow(start: string, feed: string | null, ask: (url: string) => Promise<Answer>): Promise<Answer> {
  let url = URL.parse(start);
  for (let step = 0; step <= MAX_REDIRECTS; step++) {
    if (!url || !mayAsk(url, feed)) throw notAsked(url, step);
    const answer = await ask(url.href);
    if (answer.status === 200) return answer;
    if (!REDIRECTS.includes(answer.status) || answer.location === null) throw new UpdateError('network', `the server answered ${answer.status}`);
    url = URL.parse(answer.location, url.href);
  }
  throw new UpdateError('network', 'too many redirects');
}

/** `work`, or an error as soon as it is called off or nothing has come for `ms`. */
async function inTime<T>(work: Promise<T>, ms: number, signal: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let off = (): void => undefined;
  const givenUp = new Promise<never>((_ok, fail) => {
    timer = setTimeout(() => fail(new Error('nothing came for too long')), ms);
    off = () => fail(signal.reason);
    if (signal.aborted) off();
    else signal.addEventListener('abort', off);
  });
  try {
    return await Promise.race([work, givenUp]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', off);
  }
}

/**
 * The body of a file, piece by piece. `stated` gets the length that the server states before the first piece, and may
 * throw. `broken` = what it is called when the body breaks off, or is not all there after `ms`.
 */
async function* bodyOf(start: string, ms: number, o: FetchOptions, stated: (length: number) => void, broken: UpdateFailure): AsyncGenerator<Uint8Array, void, undefined> {
  const call = new AbortController();
  const signal = AbortSignal.any([o.signal, call.signal]);
  const timer = setTimeout(() => call.abort(new Error('not all of it came in time')), ms);
  const wait = async <T>(work: () => Promise<T>, failure: UpdateFailure): Promise<T> => {
    try {
      signal.throwIfAborted(); // also between two redirects: once it is called off nothing more is sent
      return await inTime(work(), o.stallMs ?? STALL_MS, signal);
    } catch (e) {
      if (o.signal.aborted) throw e; // called off: no failure
      throw new UpdateError(failure, e instanceof Error ? e.message : String(e));
    }
  };
  try {
    const answer = await follow(start, o.feed, (url) => wait(() => o.request(url, signal), 'network'));
    if (answer.length !== null) stated(answer.length);
    const pieces = answer.body[Symbol.asyncIterator]();
    for (;;) {
      const next = await wait(() => pieces.next(), broken);
      if (next.done) return;
      yield next.value;
    }
  } finally {
    clearTimeout(timer);
    call.abort(); // whatever is still open ends with it: an answer that nobody reads, a server that says nothing
  }
}

/** A small file, whole. More than `max` bytes are refused, stated or real. */
export async function fetchSmall(url: string, max: number, o: FetchOptions): Promise<Buffer> {
  const check = (length: number): void => {
    if (length > max) throw new UpdateError('refused', 'longer than such a file may be');
  };
  const pieces: Uint8Array[] = [];
  let got = 0;
  for await (const piece of bodyOf(url, SMALL_FILE_MS, o, check, 'network')) {
    check((got += piece.length));
    pieces.push(piece);
  }
  return Buffer.concat(pieces);
}

/** A file that has to have exactly `size` bytes. `take` gets each piece and how many bytes there are with it. */
export async function fetchExactly(url: string, size: number, take: (piece: Uint8Array, got: number) => Promise<void>, o: FetchOptions): Promise<void> {
  const damaged = (why: string): UpdateError => new UpdateError('damaged', why);
  const stated = (length: number): void => {
    if (length !== size) throw damaged('the server states another length than the signed one');
  };
  let got = 0;
  for await (const piece of bodyOf(url, INSTALLER_MS, o, stated, 'damaged')) {
    got += piece.length;
    if (got > size) throw damaged('longer than signed');
    await take(piece, got);
  }
  if (got < size) throw damaged('shorter than signed');
}

/**
 * Electron's `net` as a transport: the network code of Chromium, with the proxy settings of Windows.
 * `session` = one in memory that nothing else uses. `userAgent` = the same for every copy of the app: Chromium's own
 * would tell the version of AI-Shift and of Electron, and its Accept-Language the language of Windows.
 */
export function netTransport(net: Pick<Net, 'request'>, session: Session, userAgent: string): Transport {
  const headers = { 'User-Agent': userAgent, 'Accept-Language': 'en', 'Accept-Encoding': 'identity' };
  return (url, signal) =>
    new Promise((ok, fail) => {
      signal.throwIfAborted();
      const req = net.request({ method: 'GET', url, session, headers, redirect: 'manual', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
      signal.addEventListener('abort', () => req.abort(), { once: true });
      req.on('abort', () => fail(new Error('called off')));
      req.on('error', fail); // stays: an error that nobody listens to would end the app, and one follows every redirect
      req.on('redirect', (status, _method, location) => ok({ status, location, length: null, body: nothing() }));
      req.on('response', (res) => {
        res.on('error', () => undefined); // whoever reads the body gets it as well
        const one = (name: string): string | null => {
          const v = res.headers[name];
          return (Array.isArray(v) ? v[0] : v) ?? null;
        };
        const length = one('content-length');
        // a stream of Node, whatever the types say about it
        ok({ status: res.statusCode, location: one('location'), length: length !== null && /^\d{1,15}$/.test(length) ? Number(length) : null, body: res as unknown as AsyncIterable<Uint8Array> });
      });
      req.end();
    });
}

async function* nothing(): AsyncGenerator<Uint8Array> {
  /* the body of a redirect */
}
