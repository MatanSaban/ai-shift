// What may stand in a log file. People post their log when something does not work, so nothing of theirs is in it: no
// prompt, no name of a conversation, a folder or an account, no address, no text that another program wrote.
//
// - a field that holds such things goes by its name (PRIVATE_KEY), and so does one that holds a secret (SECRET_KEY);
//   an `env` object becomes the list of its names;
// - `error`, `reason` and the like keep the words of the message, without everything in it that is quoted, and
//   without paths, links, addresses and tokens. Node and Windows quote what they name;
// - any other text is kept when it has the shape of an identifier, a version or a key; else only its length is said.
//
// What this cannot know: a name that stands in a message without quotes, or alone in a field with a harmless name. So
// the callers pass ids and codes, never labels and never the words of Claude Code or Codex.
import os from 'node:os';
import path from 'node:path';
import { maskSecrets } from '../engine/handoff/mask.ts';
import { oneLine } from '../engine/handoff/fields.ts';

const SECRET_KEY = /token|secret|password|passwd|cookie|credential|authorization|api[_-]?key/i;
const PRIVATE_KEY = /^(args?|argv|prompt|text|chunk|content|body|title|name|label|nickname|cwd|dir|folder|url|link|query|email|address)$/i;
const TEXT_KEY = /^(error|message|reason|detail|stack|cause)$/i;
const PROGRAM_KEY = /^(file|exe|program)$/i;
/** an id, a version, a key, a name of a window class */
const CODE = /^[\w.:+#$|,;=()[\]-]{0,160}$/;

const MAX_TEXT = 300;
const MAX_ITEMS = 50;
const MAX_DEPTH = 6;
const MAX_FRAMES = 12;

/** `scheme://...` of any kind, and the two apps' own links in the short form (never an account id like `codex:s2`). `file:` is a path. */
const LINK = /\b([a-z][a-z0-9+.-]*):\/\/\S*|\b(claude|codex|mailto):\S*[?/%=&@]\S*/gi;
/** A path ends where nobody can tell (it may hold blanks), so what follows it goes too, except a last word that Node knows as an error code. */
const PATH = /(?:\S*\\|(?<![A-Za-z])[A-Za-z]:\/|(?<!\S)\.{1,2}\/|(?<![\w:/.])\/[\w.~-]+\/).*$/;
const EMAIL = /[^\s@<>()[\]"',;:]+@[^\s@<>()[\]"',;:]+/g;
const WORD = /[\p{L}\p{N}_]/u;

/** Drops what stands in quotes: from the first opening one to the last closing one, for a quoted name can hold a quote itself. */
function withoutQuoted(s: string, q: string): string {
  for (let from = s.indexOf(q); from >= 0; from = s.indexOf(q, from + 1)) {
    if (from > 0 && WORD.test(s[from - 1])) continue; // an apostrophe
    let to = s.lastIndexOf(q);
    while (to > from && to + 1 < s.length && WORD.test(s[to + 1])) to = s.lastIndexOf(q, to - 1);
    return `${s.slice(0, from)}[...]${to > from ? s.slice(to + 1) : ''}`;
  }
  return s;
}

/** The words of a message, on one line, without what it names. */
export function cleanText(s: string): string {
  let t = oneLine(s, 4 * MAX_TEXT).replace(/[\u201c\u201d\u201e]/g, '"').replace(/[\u2018\u2019\u201a]/g, "'");
  t = t.replace(/\bfile:\/\/.*$/i, '[path]').replace(LINK, (_m, any?: string, app?: string) => `${(any ?? app)!.toLowerCase()}:[link]`);
  for (const q of ['"', "'", '`']) t = withoutQuoted(t, q);
  t = t.replace(PATH, (m) => {
    const last = /\s([A-Z][A-Z0-9_]+)$/.exec(m)?.[1];
    return last && Object.hasOwn(os.constants.errno, last) ? `[path] ${last}` : '[path]';
  });
  t = t.replace(EMAIL, '[address]');
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}...` : t;
}

/** `at name (file.ts:1:2)`: the place in the code, without the folder it lies in. */
function frame(line: string): string {
  const m = /^\s*at (?:(?:async )?([\w$.<>[\] ]{1,80}?) \()?(?:.*[\\/])?([\w.:-]+:\d+:\d+)\)?$/.exec(line);
  return m ? (m[1] ? `${m[1]} (${m[2]})` : m[2]) : '?';
}

/** An error text, also one with its stack below it: `{ error, at }` when there is one. */
function errorOf(text: string): string | { error: string; at: string[] } {
  const lines = text.split('\n');
  const first = lines.findIndex((l) => /^\s+at /.test(l));
  if (first < 0) return cleanText(text);
  return { error: cleanText(lines.slice(0, first).join('\n')), at: lines.slice(first).filter((l) => /^\s+at /.test(l)).slice(0, MAX_FRAMES).map(frame) };
}

function clean(v: unknown, key: string, depth: number): unknown {
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'bigint') return String(v);
  if (typeof v === 'string') {
    if (!key || TEXT_KEY.test(key)) return errorOf(v);
    if (PROGRAM_KEY.test(key) && /[\\/]/.test(v)) return clean(path.win32.basename(v), '-', depth);
    if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(v)) return '[path]';
    return CODE.test(v) ? maskSecrets(v) : `[text, ${v.length} chars]`;
  }
  if (typeof v !== 'object') return undefined;
  if (depth >= MAX_DEPTH) return '[more]';
  if (v instanceof Error) {
    const { code } = v as NodeJS.ErrnoException;
    const told = errorOf(v.stack ?? v.message);
    return { ...(typeof told === 'string' ? { error: told } : told), ...(code === undefined ? {} : { code: clean(code, 'code', depth + 1) }) };
  }
  if (Array.isArray(v)) {
    const items = v.slice(0, MAX_ITEMS).map((x) => clean(x, key || '-', depth + 1));
    return v.length > MAX_ITEMS ? [...items, `[+${v.length - MAX_ITEMS}]`] : items;
  }
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (x === undefined) continue;
    const name = CODE.test(k) ? k : '[text]';
    if (x === null || typeof x === 'number' || typeof x === 'boolean') out[name] = x;
    else if (SECRET_KEY.test(k) || PRIVATE_KEY.test(k)) out[name] = '[removed]';
    else if (k === 'env' && typeof x === 'object' && !Array.isArray(x)) out[name] = { keys: Object.keys(x).sort().map((n) => clean(n, '-', depth)) };
    else out[name] = clean(x, k, depth + 1);
  }
  return out;
}

/** The data of a log line, as JSON. */
export function scrub(v: unknown): string {
  try {
    return JSON.stringify(clean(v, '', 0)) ?? '';
  } catch {
    return '[unreadable]';
  }
}
