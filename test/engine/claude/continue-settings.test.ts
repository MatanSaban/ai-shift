// The automatic continue, route S: our hooks in the text of a settings.json, without a file. The rest of the text
// keeps every byte.
import test from 'node:test';
import assert from 'node:assert/strict';
import { brandOf } from '../../../src/shared/brand.ts';
import { hookEntries, isOurHook, type HookEntries } from '../../../src/engine/claude/autoContinue/entries.ts';
import { look, SettingsProblem, withHooks, without } from '../../../src/engine/claude/autoContinue/settingsText.ts';

const release = brandOf('release');
const CMD = 'C:\\Windows\\System32\\cmd.exe';
const want: HookEntries = hookEntries('!USERPROFILE!\\.claude', CMD, release);
const ours = (h: unknown): boolean => isOurHook(h, release);
const json = (text: string): any => JSON.parse(text.replace(/^\uFEFF/, ''));

/** In, in again, out: the same bytes as before. */
function thereAndBack(raw: string): any {
  const added = withHooks(raw, want, ours);
  assert.equal(look(added, want, ours), 'ok');
  assert.equal(withHooks(added, want, ours), added, 'a second time changes nothing');
  assert.equal(without(added, ours), raw, 'the same bytes');
  return json(added);
}

test('a file that is not there, and an empty object', () => {
  const made = withHooks(null, want, ours);
  assert.equal(look(made, want, ours), 'ok');
  assert.deepEqual(json(made), { hooks: want });
  assert.deepEqual(json(without(made, ours)), {});
  assert.equal(look(null, want, ours), 'missing');
  thereAndBack('{}');
});

test('every way to write the file stays: indents, tabs, line ends, byte order mark, one line', () => {
  const v = { model: 'opus', permissions: { allow: ['Read(~/x)'], deny: [] }, env: { A: '1' } };
  for (const indent of [2, 4, '\t']) {
    for (const eol of ['\n', '\r\n']) {
      for (const bom of ['', '\uFEFF']) {
        for (const end of ['', eol]) thereAndBack(bom + JSON.stringify(v, null, indent).split('\n').join(eol) + end);
      }
    }
  }
  thereAndBack(JSON.stringify(v));
  const crlf = withHooks('{\r\n\t"a": 1\r\n}\r\n', want, ours);
  assert.ok(!/[^\r]\n/.test(crlf) && crlf.includes('\r\n\t"hooks": {\r\n\t\t"SessionStart"'), 'our part is written like the rest');
});

test("the user's own hooks for the same events keep their place and their bytes", () => {
  const mine = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }], PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'x' }] }] }, theme: 'dark' };
  const v = thereAndBack(JSON.stringify(mine, null, 2));
  assert.deepEqual(v.hooks.SessionStart[0], mine.hooks.SessionStart[0]);
  assert.equal(v.hooks.SessionStart.length, 3);
  assert.deepEqual(v.hooks.PreToolUse, mine.hooks.PreToolUse);
});

test('odd but valid: escapes, big numbers, odd spacing, the same key twice', () => {
  thereAndBack('{ "a" : 1.50 , "b":"\\u05e9\\ud83d\\ude00 \\"q\\" \\\\",\n\n   "n": 12345678901234567890,\n"c":[ ] ,"a":2 }');
  const twice = '{"hooks":{"FileChanged":[{"hooks":[]}],"FileChanged":[{"hooks":[{"type":"command","command":"mine"}]}]}}';
  thereAndBack(twice); // JSON.parse keeps the last one, and so do we
  const edited = withHooks(twice, want, ours);
  assert.equal(json(edited).hooks.FileChanged.length, 2);
});

test('hooks that were edited, doubled or half gone are seen, and one repair makes them right', () => {
  const v = json(withHooks('{"theme":"dark"}', want, ours));
  const edited = structuredClone(v);
  edited.hooks.FileChanged[0].hooks[0].timeout = 999;
  const half = structuredClone(v);
  delete half.hooks.FileChanged;
  const doubled = structuredClone(v);
  doubled.hooks.FileChanged.push(doubled.hooks.FileChanged[0]);
  const elsewhere = structuredClone(v);
  elsewhere.hooks.FileChanged[0].matcher = 'x';
  for (const broken of [edited, half, doubled, elsewhere]) {
    assert.equal(look(JSON.stringify(broken), want, ours), 'changed');
    const right = withHooks(JSON.stringify(broken), want, ours);
    assert.equal(look(right, want, ours), 'ok');
    assert.deepEqual(json(right), { theme: 'dark', hooks: want });
  }
  // a program that sorts the keys changes nothing that counts
  const sorted = structuredClone(v);
  sorted.hooks.FileChanged[0].hooks[0] = Object.fromEntries(Object.entries(sorted.hooks.FileChanged[0].hooks[0]).sort());
  assert.equal(look(JSON.stringify(sorted), want, ours), 'ok');
});

test('a hook that the user put into one of our groups survives', () => {
  const v = json(withHooks('{}', want, ours));
  v.hooks.FileChanged[0].hooks.push({ type: 'command', command: 'mine' });
  assert.deepEqual(json(without(JSON.stringify(v, null, 2), ours)), { hooks: { FileChanged: [{ hooks: [{ type: 'command', command: 'mine' }] }] } });
});

test('the two channels leave each other alone', () => {
  const other = brandOf('test');
  const theirs = hookEntries('!USERPROFILE!\\.claude', CMD, other);
  const isTheirs = (h: unknown): boolean => isOurHook(h, other);
  const both = withHooks(withHooks('{"a":1}', want, ours), theirs, isTheirs);
  assert.equal(look(both, want, ours), 'ok');
  assert.equal(look(both, theirs, isTheirs), 'ok');
  assert.equal(without(without(both, ours), isTheirs), '{"a":1}');
  assert.equal(look(without(both, ours), theirs, isTheirs), 'ok');
  assert.equal(without(both, isTheirs), withHooks('{"a":1}', want, ours));
});

test('files that are refused', () => {
  const refused: Array<[string, RegExp]> = [
    ['{ "a": 1, }', /not valid JSON/],
    ['// note\n{}', /not valid JSON/],
    ['', /empty/],
    ['  \n', /empty/],
    ['[]', /not an object/],
    ['{"hooks":[]}', /"hooks" is not an object/],
    ['{"hooks":null}', /"hooks" is not an object/],
    ['{"hooks":{"FileChanged":{}}}', /"FileChanged" is not a list/],
  ];
  for (const [raw, why] of refused) assert.throws(() => withHooks(raw, want, ours), (e) => e instanceof SettingsProblem && why.test(e.message), raw);
});

test('3,000 invented files keep their content, and nearly all of them every byte', () => {
  let seed = 7;
  const upTo = (n: number): number => (seed = (seed * 48271) % 0x7fffffff) % n;
  const space = (): string => ['', ' ', '\n', '  ', '\r\n\t'][upTo(5)];
  const words = ['model', 'env', 'a b', 'שלום', '\\\\', '"', 'x\ty', '{ }', 'permissions'];
  const list = (n: number, one: () => string): string => `${space()}${Array.from({ length: n }, one).join(`${space()},${space()}`)}${space()}`;
  const value = (depth: number): string => {
    const kind = upTo(depth > 2 ? 4 : 6);
    if (kind === 0) return String(upTo(1000) / 4);
    if (kind === 1) return ['true', 'false', 'null'][upTo(3)];
    if (kind < 4) return JSON.stringify(words[upTo(words.length)]);
    return kind === 4 ? `[${list(upTo(4), () => value(depth + 1))}]` : object(upTo(4), depth);
  };
  const object = (n: number, depth: number): string => {
    let i = 0;
    return `{${list(n, () => `${JSON.stringify(words[upTo(words.length)] + i++)}${space()}:${space()}${value(depth + 1)}`)}}`;
  };
  for (let i = 0; i < 3000; i++) {
    const raw = space() + object(upTo(5), 0) + space();
    const added = withHooks(raw, want, ours);
    assert.equal(look(added, want, ours), 'ok');
    const back = without(added, ours);
    // white space inside an empty object is the one thing the text alone cannot give back (places.ts has the copy)
    if (back !== raw) assert.match(raw, /^\s*\{\s+\}\s*$/);
    assert.deepEqual(json(back), json(raw));
  }
});
