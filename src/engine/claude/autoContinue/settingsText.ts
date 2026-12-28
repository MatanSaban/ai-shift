// Route S: our three hooks in the TEXT of the user's settings.json. Only the bytes of our own entries are put in or
// cut out. Order, spacing, line ends and everything we do not know stay as they are. No file access here (places.ts).
import type { HookEntries, HookGroup } from './entries.ts';

/** A file we do not touch. The code goes to the log. */
export class SettingsProblem extends Error {}

type IsOurs = (hook: unknown) => boolean;
type Settings = { hooks?: Record<string, Array<Partial<HookGroup> | null> | unknown> };

/** A value in the text: [start, end). `members` = what an object or a list holds, null for everything else. */
interface Value {
  start: number;
  end: number;
  members: Member[] | null;
}
/** One `"key": value` of an object, or one entry of a list (no key). */
interface Member extends Omit<Value, 'members'> {
  key: string | null;
  value: Value;
}

/** Where everything is. Only for a text that JSON.parse has accepted, so nothing is checked here. */
function scan(text: string): Value {
  let i = 0;
  const space = (): void => { while (/[ \t\r\n]/.test(text.charAt(i))) i++; };
  const string = (): void => {
    for (i++; text[i] !== '"'; i++) if (text[i] === '\\') i++;
    i++;
  };
  const value = (): Value => {
    const start = i;
    const open = text[i];
    if (open !== '{' && open !== '[') {
      if (open === '"') string();
      else while (/[^\s,\]}]/.test(text.charAt(i))) i++;
      return { start, end: i, members: null };
    }
    const members: Member[] = [];
    i++;
    space();
    while (text[i] !== '}' && text[i] !== ']') {
      if (text[i] === ',') {
        i++;
        space();
      }
      const from = i;
      let key: string | null = null;
      if (open === '{') {
        string();
        key = JSON.parse(text.slice(from, i)) as string;
        space();
        i++; // the colon
        space();
      }
      const v = value();
      members.push({ key, start: from, end: i, value: v });
      space();
    }
    i++;
    return { start, end: i, members };
  };
  space();
  return value();
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The member that counts: of two with the same key, JSON.parse keeps the last. */
const member = (of: Value, key: string): Member | undefined => of.members?.findLast((m) => m.key === key);

const BOM = '\uFEFF';
const withoutBom = (raw: string): string => (raw.startsWith(BOM) ? raw.slice(1) : raw);

function parse(text: string): Settings {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new SettingsProblem(text.trim() ? 'not valid JSON' : 'empty');
  }
  if (!isObject(v)) throw new SettingsProblem('not an object');
  return v as Settings;
}

/** All hooks of the file as [event, group, hook]; whatever is not built like one is left out. */
const hooksIn = (v: Settings): Array<[string, Partial<HookGroup>, unknown]> =>
  Object.entries(isObject(v.hooks) ? v.hooks : {}).flatMap(([event, groups]) =>
    (Array.isArray(groups) ? groups : []).flatMap((g: Partial<HookGroup> | null) => (Array.isArray(g?.hooks) ? g.hooks : []).map((h): [string, Partial<HookGroup>, unknown] => [event, g!, h])),
  );

/** missing = none of our hooks is there; ok = exactly these; changed = anything between. `raw` null = there is no file. */
export function look(raw: string | null, want: HookEntries, ours: IsOurs): 'missing' | 'ok' | 'changed' {
  if (raw === null) return 'missing';
  const spell = (all: Array<[string, Partial<HookGroup>, unknown]>): string =>
    JSON.stringify(all.map(([event, g, h]) => JSON.stringify([event, g.matcher ?? null, Object.entries(h as object).sort(([a], [b]) => (a < b ? -1 : 1))])).sort());
  const found = hooksIn(parse(withoutBom(raw))).filter(([, , h]) => ours(h));
  if (!found.length) return 'missing';
  return spell(found) === spell(hooksIn({ hooks: want })) ? 'ok' : 'changed';
}

/** One member out, with its comma. */
function cut(text: string, from: Value, m: Member): string {
  const all = from.members!;
  const at = all.indexOf(m);
  if (all.length === 1) return text.slice(0, from.start + 1) + text.slice(from.end - 1);
  if (at === all.length - 1) return text.slice(0, all[at - 1].end) + text.slice(m.end);
  return text.slice(0, m.start) + text.slice(all[at + 1].start);
}

/**
 * The text without our hooks. A hook that the user put into one of our groups stays, and so does that group. Every
 * group, event and `hooks` that is empty by then goes with it.
 */
export function without(raw: string, ours: IsOurs): string {
  const bom = raw.startsWith(BOM) ? BOM : '';
  let text = withoutBom(raw);
  // one cut at a time, then everything is looked up again
  const next = (): string | null => {
    const v = parse(text);
    const root = scan(text);
    const hooks = member(root, 'hooks');
    for (const event of hooks?.value.members ?? []) {
      if (event !== member(hooks!.value, event.key!)) continue; // the same key once more further down: that one counts
      const groups = (v.hooks as Record<string, unknown>)[event.key!];
      if (!Array.isArray(groups)) continue;
      for (const [i, group] of groups.entries()) {
        const at = Array.isArray(group?.hooks) ? (group.hooks as unknown[]).findIndex(ours) : -1;
        if (at < 0) continue;
        const inText = event.value.members![i];
        const list = member(inText.value, 'hooks')!.value;
        if (list.members!.length > 1) return cut(text, list, list.members![at]);
        if (groups.length > 1) return cut(text, event.value, inText);
        if (hooks!.value.members!.length > 1) return cut(text, hooks!.value, event);
        return cut(text, root, hooks!);
      }
    }
    return null;
  };
  for (let t = next(); t !== null; t = next()) text = t;
  return bom + text;
}

/** How the file is written, so that our entries look like the rest of it. */
interface Style {
  eol: string;
  indent: string;
  oneLine: boolean;
}
const styleOf = (text: string): Style => ({
  eol: text.includes('\r\n') ? '\r\n' : '\n',
  indent: /\n([ \t]+)"/.exec(text)?.[1] ?? '  ',
  oneLine: !text.includes('\n') && /\S/.test(text.trim().slice(1, -1)),
});

const spell = (v: unknown, s: Style, depth: number): string =>
  s.oneLine ? JSON.stringify(v) : JSON.stringify(v, null, s.indent).split('\n').join(s.eol + s.indent.repeat(depth));

/** `chunk` as the last member of an object or a list whose members stand at `depth`. */
function append(text: string, to: Value, chunk: string, s: Style, depth: number): string {
  const line = (d: number): string => (s.oneLine ? '' : s.eol + s.indent.repeat(d));
  const last = to.members!.at(-1);
  if (last) return `${text.slice(0, last.end)},${line(depth)}${chunk}${text.slice(last.end)}`;
  return `${text.slice(0, to.start + 1)}${line(depth)}${chunk}${line(depth - 1)}${text.slice(to.end - 1)}`;
}

/** The text with exactly our hooks in it, at the end of each list. What was there of them before goes out first. */
export function withHooks(raw: string | null, want: HookEntries, ours: IsOurs): string {
  if (raw === null) return `${JSON.stringify({ hooks: want }, null, 2)}\n`;
  if (look(raw, want, ours) === 'ok') return raw;
  const bom = raw.startsWith(BOM) ? BOM : '';
  let text = withoutBom(without(raw, ours));
  const s = styleOf(text);
  const colon = s.oneLine ? ':' : ': ';
  for (const [event, groups] of Object.entries(want)) {
    for (const g of groups) {
      const root = scan(text);
      const hooks = member(root, 'hooks');
      if (!hooks) {
        text = append(text, root, `"hooks"${colon}${spell({ [event]: [g] }, s, 1)}`, s, 1);
        continue;
      }
      if (text[hooks.value.start] !== '{') throw new SettingsProblem('"hooks" is not an object');
      const list = member(hooks.value, event);
      if (!list) {
        text = append(text, hooks.value, `${JSON.stringify(event)}${colon}${spell([g], s, 2)}`, s, 2);
        continue;
      }
      if (text[list.value.start] !== '[') throw new SettingsProblem(`"hooks" / "${event}" is not a list`);
      text = append(text, list.value, spell(g, s, 3), s, 3);
    }
  }
  return bom + text;
}
