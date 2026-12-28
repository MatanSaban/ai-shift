// Text of others in a brief or a prompt: titles, folders, branches, file names, commands, quotes. Another program, a
// web page or the model itself may have chosen it, so it must never look like a part of the brief itself: a field is
// always one line, and a quote stays a quote on every line of it.
import { maskSecrets } from './mask.ts';

/** Everything that some program shows as a line break, not only \n and \r. */
const BREAK = /\r\n|[\n\v\f\r\x1c-\x1e\x85\u2028\u2029]/g;
/**
 * Signs that nobody sees: control characters, the ones that turn the direction of writing (they can show a text in
 * another order than it is), zero-width ones, letters that are empty (Korean, Khmer, Braille), and the tag letters and
 * variation signs that can spell out hidden text.
 */
const UNSEEN = /[\x00-\x08\x0e-\x1f\x7f-\x9f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0d\ufeff\uffa0\ufff9-\ufffb]|[\u{e0000}-\u{e0fff}]/gu;

const code = (c: string): string => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`;

/**
 * The first `n` signs of a text without its secrets. They go before the text is cut: half a key has no shape any
 * more. What lies far behind the cut is not looked at.
 */
function clean(s: string, n: number): string {
  const near = s.length > n + 8192 ? s.slice(0, n + 8192).replace(/\S{1,4096}$/, '') : s;
  const text = maskSecrets(near);
  return text.length > n || near.length < s.length ? `${text.slice(0, n)} ...[+${s.length - n} chars]` : text;
}

/** One line of text without secrets, at most `n` signs of it. */
export function oneLine(s: string, n: number): string {
  // (white space is taken together first, so that `n` counts what is shown)
  const near = s.length > 4 * n + 16384 ? s.slice(0, 4 * n + 16384) : s;
  return clean(near.replace(BREAK, ' ').replace(UNSEEN, '').replace(/\s+/g, ' ').trim(), n);
}

/** `oneLine` in quotes, for a place where the reader has to see where the foreign text begins and ends. */
export function field(s: string, n: number): string {
  return `"${oneLine(s, n).replaceAll('"', "'")}"`;
}

/** A path or a branch on one line. It stays exact, because the reader has to use it; a sign that has no place in one is shown by its number. */
export function pathText(p: string, n = 1000): string {
  const s = p.replace(BREAK, (c) => [...c].map(code).join('')).replace(UNSEEN, code).replace(/["\t]/g, code);
  return s.length > n ? `${s.slice(0, n)} ...[+${s.length - n} chars]` : s;
}

export const pathField = (p: string): string => `"${pathText(p)}"`;

/** A block quote: every line of the text starts with ">", so nothing in it can pass for a heading or a rule of the brief. */
export function quote(s: string, n: number): string {
  return clean(s, n).split(BREAK).map((l) => l.replace(UNSEEN, '').trimEnd()).map((l) => (l ? `> ${l}` : '>')).join('\n');
}
