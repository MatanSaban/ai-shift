// Searching conversations by title: what a match is, and which parts of a title it marks. Pure, node-testable.
// The words are compared here, in the page, with the titles it already shows: no action, setting or log line has them.

/**
 * A text as the search compares it: without capitals, accents, vowel points and invisible characters (the marks that
 * turn the direction of a text, for example), and with the signs of a Hebrew title as the keyboard types them.
 */
function fold(s: string): string {
  return s.normalize('NFD').replace(/[\p{M}\p{Cf}]/gu, '').replace(/[\u05F3\u2018\u2019]/g, "'").replace(/[\u05F4\u201C\u201D]/g, '"').replace(/\u05BE/g, '-').toLowerCase();
}

/** The words of what was typed; none = nothing to search for. */
export function searchWords(query: string): string[] {
  return fold(query).split(/\s+/).filter(Boolean);
}

/** Every word is somewhere in the title, in any order. */
export function titleMatches(title: string, words: string[]): boolean {
  const text = fold(title);
  return words.every((w) => text.includes(w));
}

/** What a reader takes for one letter: with its accents and points, an emoji with all of its parts. */
const letters = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * The title in pieces; `hit` = the words were found there. Together the pieces are the title as it is. The compared
 * text can be shorter than the title, so each place in it leads back to its letter, and a letter is marked as a whole.
 */
export function titleParts(title: string, words: string[]): Array<{ text: string; hit: boolean }> {
  const text = words.length > 0 ? fold(title) : '';
  if (text === '') return [{ text: title, hit: false }];
  const places = [...letters.segment(title)].flatMap(({ segment, index }) => Array.from({ length: fold(segment).length }, () => [index, index + segment.length]));
  const hits = new Uint8Array(title.length);
  for (const w of words) for (let at = text.indexOf(w); at !== -1; at = text.indexOf(w, at + 1)) hits.fill(1, places[at][0], places[at + w.length - 1][1]);
  const parts: Array<{ text: string; hit: boolean }> = [];
  for (let from = 0, i = 1; i <= title.length; i++) {
    if (i < title.length && hits[i] === hits[from]) continue;
    parts.push({ text: title.slice(from, i), hit: hits[from] === 1 });
    from = i;
  }
  return parts;
}
