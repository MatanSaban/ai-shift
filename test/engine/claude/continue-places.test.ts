// The automatic continue in the user's Claude Code folder: what each route puts there, and that every way out takes
// all of it away again and nothing else. Everything happens in a pretend folder, compared file by file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { brandOf } from '../../../src/shared/brand.ts';
import type { ContinueRoute } from '../../../src/shared/autoContinue.ts';
import { claudeFolder, PlaceProblem, placeIn, removeEverywhere } from '../../../src/engine/claude/autoContinue/places.ts';
import { SettingsProblem } from '../../../src/engine/claude/autoContinue/settingsText.ts';
import { AWKWARD_SETTINGS, claudeHome, listing, type ClaudeHome } from './claudeHome.ts';

const ROUTES: ContinueRoute[] = ['P', 'S'];
const release = brandOf('release');
const X = '11111111-2222-4333-8444-555555555555';
const at = (h: ClaudeHome, route: ContinueRoute, brand = release) => placeIn(h.claude, route, h.env, brand);
const quiet = (): void => {};

/** names that are in `b` and not in `a`, or have other bytes there */
const added = (a: Record<string, string>, b: Record<string, string>): string[] => Object.keys(b).filter((k) => a[k] !== b[k]).sort();

test('route P: one folder in `skills`, with these files in it, and not one byte anywhere else', () => {
  const h = claudeHome();
  const before = listing(h.claude);
  const place = at(h, 'P');
  assert.equal(place.state(), 'missing');
  assert.deepEqual(place.willMake(), []);
  assert.deepEqual(listing(h.claude), before, 'looking changes nothing');

  place.install();
  const after = listing(h.claude);
  assert.equal(place.state(), 'ok');
  const dir = 'skills/ai-shift-autocontinue';
  assert.deepEqual(added(before, after), [
    `${dir}/`, `${dir}/.claude-plugin/`, `${dir}/.claude-plugin/plugin.json`, `${dir}/README.txt`,
    `${dir}/ai-shift hook/`, `${dir}/ai-shift hook/bell/`, `${dir}/ai-shift hook/seed.json`, `${dir}/hooks/`, `${dir}/hooks/hooks.json`,
  ]);
  for (const k of Object.keys(before)) assert.equal(after[k], before[k], k);
  assert.equal(place.shown, path.join(h.claude, 'skills', 'ai-shift-autocontinue'));
  assert.deepEqual(JSON.parse(after[`${dir}/.claude-plugin/plugin.json`]), {
    name: 'ai-shift-autocontinue',
    version: '1.0.0',
    description: 'Lets AI-Shift continue a conversation it moved after a usage limit. Managed by AI-Shift: switch it off in AI-Shift.',
    author: { name: 'AI-Shift' },
  });

  place.install();
  assert.deepEqual(listing(h.claude), after, 'a second time changes nothing');
  assert.deepEqual(place.remove([]), []);
  assert.deepEqual(listing(h.claude), before);
  assert.deepEqual(place.remove([]), [], 'and again');
});

test('route S: our entries, one exact copy of the settings file and one folder; afterwards the same bytes', () => {
  for (const settings of [AWKWARD_SETTINGS, '{}', '{ \n }', '{"hooks":{ }}', '{"hooks":{"FileChanged":[ ]},"a":1}']) {
    const h = claudeHome({ settings });
    const before = listing(h.claude);
    const place = at(h, 'S');
    place.install();
    const after = listing(h.claude);
    assert.equal(place.state(), 'ok');
    assert.deepEqual(added(before, after), ['ai-shift hook/', 'ai-shift hook/README.txt', 'ai-shift hook/bell/', 'ai-shift hook/seed.json', 'settings.json', 'settings.json.before-ai-shift']);
    assert.equal(after['settings.json.before-ai-shift'], before['settings.json'], 'the copy is exact');
    place.install();
    assert.deepEqual(listing(h.claude), after, 'a second time changes nothing');
    assert.deepEqual(place.remove([]), []);
    assert.deepEqual(listing(h.claude), before);
  }
});

test('route S: what the user or Claude Code changed in the meantime stays, byte for byte', () => {
  const h = claudeHome();
  const file = path.join(h.claude, 'settings.json');
  at(h, 'S').install();
  const own = '\r\n\t"theme":   "dark" ,';
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('{', `{${own}`));
  assert.equal(at(h, 'S').state(), 'ok');
  assert.deepEqual(at(h, 'S').remove([]), []);
  assert.equal(fs.readFileSync(file, 'utf8'), AWKWARD_SETTINGS.replace('{', `{${own}`));
  assert.ok(!fs.existsSync(`${file}.before-ai-shift`), 'the copy goes: it is out of date, and settings can hold keys');
});

test('what was not there before goes again, unless something else came into it', () => {
  const p = claudeHome({ skills: false });
  const before = listing(p.claude);
  assert.deepEqual(at(p, 'P').willMake(), ['skills']);
  at(p, 'P').install();
  assert.deepEqual(at(p, 'P').remove(['skills']), []);
  assert.deepEqual(listing(p.claude), before);
  at(p, 'P').install();
  fs.mkdirSync(path.join(p.claude, 'skills', 'new'));
  assert.deepEqual(at(p, 'P').remove(['skills']), []);
  assert.deepEqual(added(before, listing(p.claude)), ['skills/', 'skills/new/']);

  const s = claudeHome({ settings: null });
  const none = listing(s.claude);
  assert.deepEqual(at(s, 'S').willMake(), ['settings']);
  at(s, 'S').install();
  assert.equal(at(s, 'S').state(), 'ok');
  assert.ok(!fs.existsSync(path.join(s.claude, 'settings.json.before-ai-shift')), 'nothing to copy');
  assert.deepEqual(at(s, 'S').remove(['settings']), []);
  assert.deepEqual(listing(s.claude), none);
  at(s, 'S').install();
  const file = path.join(s.claude, 'settings.json');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('{', '{\n  "theme": "dark",'));
  assert.deepEqual(at(s, 'S').remove(['settings']), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { theme: 'dark' });
});

test('route P: the empty folder that Claude Code makes for the data of the plugin goes with it', () => {
  const h = claudeHome();
  const data = path.join(h.claude, 'plugins', 'data');
  const its = path.join(data, 'ai-shift-autocontinue-skills-dir');
  fs.mkdirSync(path.join(data, 'other-skills-dir'), { recursive: true });
  const before = listing(h.claude);
  for (const again of [false, true]) {
    if (!again) at(h, 'P').install();
    fs.mkdirSync(its); // the second time by a conversation that was still open
    assert.deepEqual(at(h, 'P').remove([]), []);
    assert.deepEqual(listing(h.claude), before);
  }
  // not empty, or a link: that was not Claude Code, and not we
  fs.mkdirSync(its);
  fs.writeFileSync(path.join(its, 'notes.txt'), 'mine');
  at(h, 'P').install();
  assert.deepEqual(at(h, 'P').remove([]), []);
  assert.deepEqual(added(before, listing(h.claude)), ['plugins/data/ai-shift-autocontinue-skills-dir/', 'plugins/data/ai-shift-autocontinue-skills-dir/notes.txt']);
  fs.rmSync(its, { recursive: true });
  const elsewhere = path.join(h.root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, its, 'junction');
  assert.deepEqual(at(h, 'P').remove([]), []);
  assert.deepEqual([fs.existsSync(elsewhere), fs.lstatSync(its).isSymbolicLink()], [true, true]);
  // a plugin of somebody else with our name keeps its own
  const f = claudeHome();
  fs.mkdirSync(path.join(f.claude, 'skills', 'ai-shift-autocontinue', 'things'), { recursive: true });
  fs.mkdirSync(path.join(f.claude, 'plugins', 'data', 'ai-shift-autocontinue-skills-dir'), { recursive: true });
  const theirs = listing(f.claude);
  assert.deepEqual(at(f, 'P').remove([]), []);
  assert.deepEqual(listing(f.claude), theirs);
});

test('the hooks name no folder of this user and no %variable%, and each channel names its own program', () => {
  for (const [channel, folder, program] of [['release', 'ai-shift hook', 'ai-shift\\AI-Shift.exe'], ['test', 'ai-shift-test hook', 'ai-shift-test\\AI-Shift Test.exe']] as const) {
    const h = claudeHome();
    const cmd = path.join(h.env.SystemRoot, 'System32', 'cmd.exe');
    const words = (base: string) => {
      const bell = `${base}\\${folder}\\bell\\!CLAUDE_CODE_SESSION_ID!.json`;
      const seed = `${base}\\${folder}\\seed.json`;
      const exe = `!LOCALAPPDATA!\\Programs\\${program}`;
      const first = ['/d', '/v:on', '/c', 'if', 'defined', 'CLAUDE_CODE_ACCOUNT_UUID', 'if', 'exist'];
      const ask = { type: 'command', command: cmd, args: [...first, bell, 'if', 'exist', exe, exe, '--continue-hook'], asyncRewake: true, timeout: 30 };
      return {
        SessionStart: [{ hooks: [{ type: 'command', command: cmd, args: [...first, exe, 'if', 'exist', seed, 'type', seed], timeout: 10 }] }, { matcher: 'resume', hooks: [ask] }],
        FileChanged: [{ hooks: [ask] }],
      };
    };
    const [p, s] = ROUTES.map((r) => at(h, r, brandOf(channel)));
    assert.deepEqual(p.hooks, words('!CLAUDE_PLUGIN_ROOT!'));
    assert.deepEqual(s.hooks, words('!USERPROFILE!\\.claude'));
    p.install();
    s.install();
    const text = fs.readFileSync(path.join(p.shown, 'hooks', 'hooks.json'), 'utf8');
    assert.deepEqual(JSON.parse(text), { hooks: p.hooks });
    for (const t of [text, fs.readFileSync(s.shown, 'utf8').slice(AWKWARD_SETTINGS.indexOf('echo hi') + 10)]) {
      assert.doesNotMatch(t, /%/);
      assert.ok(!t.includes('שם') && !t.includes('Users'));
    }
    for (const place of [p, s]) {
      const seed = fs.readFileSync(path.join(path.dirname(place.bells), 'seed.json'), 'latin1');
      assert.match(seed, /^[\x20-\x7e]+$/, 'cmd.exe hands it on byte for byte: only ASCII');
      assert.deepEqual(JSON.parse(seed), { hookSpecificOutput: { hookEventName: 'SessionStart', watchPaths: [place.bells] } });
    }
  }
});

test('a changed or half missing installation is seen, and only `install` makes it right again', () => {
  for (const route of ROUTES) {
    const h = claudeHome();
    const before = listing(h.claude);
    at(h, route).install();
    const right = listing(h.claude);
    const own = Object.keys(right).filter((k) => right[k] !== before[k] && !k.includes('.before-'));
    for (const name of own.filter((k) => !k.endsWith('/'))) {
      const file = path.join(h.claude, name);
      if (name !== 'settings.json') {
        fs.unlinkSync(file);
        assert.equal(at(h, route).state(), 'changed', `${name} gone`);
        at(h, route).install();
        assert.deepEqual(listing(h.claude), right, name);
      }
      fs.writeFileSync(file, right[name].replace('ai-shift hook', 'other hook').replace('made', 'MADE').replace('"1.0.0"', '"1.0.1"'), 'latin1');
      assert.equal(at(h, route).state(), 'changed', `${name} changed`);
      at(h, route).install();
      assert.equal(at(h, route).state(), 'ok', name);
    }
    assert.equal(listing(h.claude)['settings.json.before-ai-shift'], route === 'S' ? before['settings.json'] : undefined, 'a repair keeps the first copy');
    fs.rmdirSync(at(h, route).bells);
    assert.equal(at(h, route).state(), 'changed', 'no bell folder');
  }
});

test('a folder of somebody else with our name: refused, and never touched', () => {
  for (const route of ROUTES) {
    const h = claudeHome();
    const name = route === 'P' ? path.join('skills', 'ai-shift-autocontinue') : 'ai-shift hook';
    const dir = path.join(h.claude, name);
    fs.mkdirSync(path.join(dir, route === 'P' ? '.claude-plugin' : 'things'), { recursive: true });
    fs.writeFileSync(path.join(dir, route === 'P' ? '.claude-plugin/plugin.json' : 'notes.txt'), JSON.stringify({ name: 'ai-shift-autocontinue', author: { name: 'somebody' } }));
    const before = listing(h.claude);
    assert.equal(at(h, route).state(), 'foreign');
    assert.throws(() => at(h, route).install(), (e) => e instanceof PlaceProblem && e.code === 'foreign');
    assert.deepEqual(at(h, route).remove([]), []);
    assert.deepEqual(listing(h.claude), before);
  }
});

test('links: ours is never one, nothing behind a link is touched, and a link above our folder is followed', () => {
  for (const route of ROUTES) {
    // our folder is a link to somewhere else
    const h = claudeHome();
    const elsewhere = path.join(h.root, 'elsewhere');
    fs.mkdirSync(path.join(elsewhere, 'bell'), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'seed.json'), 'x');
    fs.writeFileSync(path.join(elsewhere, 'bell', `${X}.json`), 'x');
    const theirs = listing(elsewhere);
    const name = route === 'P' ? path.join('skills', 'ai-shift-autocontinue') : 'ai-shift hook';
    fs.symlinkSync(elsewhere, path.join(h.claude, name), 'junction');
    const before = listing(h.claude);
    assert.equal(at(h, route).state(), 'foreign');
    assert.throws(() => at(h, route).install(), (e) => e instanceof PlaceProblem && e.code === 'foreign');
    assert.deepEqual(at(h, route).remove([]), [path.join(h.claude, name)], 'it is named');
    assert.deepEqual(listing(h.claude), before);
    assert.deepEqual(listing(elsewhere), theirs);

    // the bell folder was replaced by a link
    fs.rmdirSync(path.join(h.claude, name));
    at(h, route).install();
    fs.rmdirSync(at(h, route).bells);
    fs.symlinkSync(path.join(elsewhere, 'bell'), at(h, route).bells, 'junction');
    assert.equal(at(h, route).state(), 'changed');
    assert.throws(() => at(h, route).install(), (e) => e instanceof PlaceProblem && e.code === 'foreign');
    assert.deepEqual(at(h, route).remove([]), [path.join(h.claude, name)]);
    assert.deepEqual(listing(elsewhere), theirs);
  }

  // the user keeps the whole skills folder somewhere else
  const h = claudeHome({ skills: false });
  const kept = path.join(h.root, 'my skills');
  fs.mkdirSync(path.join(kept, 'mine'), { recursive: true });
  fs.symlinkSync(kept, path.join(h.claude, 'skills'), 'junction');
  const before = [listing(h.claude), listing(kept)];
  const place = at(h, 'P');
  assert.equal(place.shown, path.join(kept, 'ai-shift-autocontinue'), 'the card shows where it really is');
  assert.deepEqual(place.willMake(), []);
  place.install();
  assert.equal(at(h, 'P').state(), 'ok');
  assert.deepEqual(at(h, 'P').remove(['skills']), []);
  assert.deepEqual([listing(h.claude), listing(kept)], before);
});

test('whatever we do not know stays, with the folder it is in, and is named', () => {
  for (const route of ROUTES) {
    const h = claudeHome();
    const before = listing(h.claude);
    const place = at(h, route);
    place.install();
    fs.writeFileSync(path.join(place.bells, `${X}.json`), '{}');
    fs.writeFileSync(path.join(place.bells, `${X}.json.4711.0123abcd.tmp`), '{}');
    fs.writeFileSync(path.join(place.bells, 'notes.txt'), 'mine');
    const root = route === 'P' ? place.shown : path.dirname(place.bells);
    assert.deepEqual(place.remove([]), [root]);
    const rel = path.relative(h.claude, root).split(path.sep).join('/');
    const own = route === 'P' ? `${rel}/ai-shift hook/` : `${rel}/`;
    assert.deepEqual(added(before, listing(h.claude)), [...new Set([`${rel}/`, own, `${own}bell/`, `${own}bell/notes.txt`])].sort());
    fs.unlinkSync(path.join(place.bells, 'notes.txt'));
    assert.deepEqual(place.remove([]), []);
    assert.deepEqual(listing(h.claude), before);
  }
});

test('route S: a settings file that cannot be read is refused, and on the way out it is named and keeps its copy', () => {
  for (const settings of ['{ "a": 1, }', '', '// note\n{}', '[]']) {
    const h = claudeHome({ settings });
    const before = listing(h.claude);
    assert.equal(at(h, 'S').state(), 'unreadable');
    assert.throws(() => at(h, 'S').install(), SettingsProblem);
    assert.deepEqual(at(h, 'S').remove([]), [], 'nothing of ours is in it');
    assert.deepEqual(listing(h.claude), before);
  }
  const ansi = claudeHome();
  fs.writeFileSync(path.join(ansi.claude, 'settings.json'), Buffer.from([...Buffer.from('{"a":"'), 0xf9, 0xec, ...Buffer.from('"}')]));
  const bytes = listing(ansi.claude)['settings.json'];
  assert.throws(() => at(ansi, 'S').install(), SettingsProblem, 'not UTF-8: writing it back would damage it');
  assert.equal(listing(ansi.claude)['settings.json'], bytes);

  const h = claudeHome();
  at(h, 'S').install();
  const file = path.join(h.claude, 'settings.json');
  fs.appendFileSync(file, ',');
  const broken = fs.readFileSync(file, 'utf8');
  assert.deepEqual(at(h, 'S').remove([]), [file, `${file}.before-ai-shift`]);
  assert.equal(fs.readFileSync(file, 'utf8'), broken);
  assert.ok(!fs.existsSync(path.join(h.claude, 'ai-shift hook')), 'the rest is gone: what is left does nothing');
  fs.writeFileSync(file, broken.slice(0, -1));
  assert.deepEqual(at(h, 'S').remove([]), []);
  assert.equal(listing(h.claude)['settings.json'], Buffer.from(AWKWARD_SETTINGS).toString('latin1'));
  assert.ok(!fs.existsSync(`${file}.before-ai-shift`));
});

test('route S: a settings file that is not UTF-8 is named on the way out only when the name of our folder stands in it', () => {
  const be = (text: string): Buffer => Buffer.from(text, 'utf16le').swap16();
  const encodings: Record<string, (text: string) => Buffer> = { ansi: (s) => Buffer.from(s, 'latin1'), utf16le: (s) => Buffer.from(`\ufeff${s}`, 'utf16le'), utf16be: (s) => be(`\ufeff${s}`) };
  for (const [name, encoded] of Object.entries(encodings)) {
    const h = claudeHome();
    const file = path.join(h.claude, 'settings.json');
    fs.writeFileSync(file, encoded('{"a":"\u00f9\u00ec ai-shift"}'));
    const before = listing(h.claude);
    for (const route of ROUTES) assert.deepEqual(at(h, route).remove([]), [], `${name}: nothing of ours is in it`);
    assert.deepEqual(listing(h.claude), before);

    fs.writeFileSync(file, '{"a":"\u00f9\u00ec"}');
    at(h, 'S').install();
    const saved = encoded(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, saved);
    assert.deepEqual(at(h, 'S').remove([]), [file, `${file}.before-ai-shift`], name);
    fs.unlinkSync(`${file}.before-ai-shift`);
    assert.deepEqual([fs.existsSync(path.join(h.claude, 'ai-shift hook')), at(h, 'S').remove([])], [false, [file]], `${name}: the hooks are still in it`);
    assert.ok(fs.readFileSync(file).equals(saved), 'and it was not written');
  }
  const h = claudeHome({ settings: null });
  fs.mkdirSync(path.join(h.claude, 'settings.json')); // a folder of that name
  assert.deepEqual(at(h, 'S').remove([]), []);
});

test('route S: a settings file that no program may read is named only when something else tells that our hooks are in it', (t) => {
  const { readFileSync } = fs;
  let held = '';
  t.mock.method(Atomics, 'wait', () => 'timed-out'); // it tries for a second
  t.mock.method(fs, 'readFileSync', ((p: string, ...rest: []) => {
    if (p === held) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return readFileSync(p, ...rest);
  }) as typeof readFileSync);
  const h = claudeHome();
  const file = path.join(h.claude, 'settings.json');
  held = file;
  assert.deepEqual(at(h, 'S').remove([]), []);
  assert.deepEqual(at(h, 'S').remove([], true), [file], 'the record');
  held = '';
  at(h, 'S').install();
  held = file;
  assert.deepEqual(at(h, 'S').remove([]), [file, `${file}.before-ai-shift`], 'our folder');
  assert.ok(!fs.existsSync(path.join(h.claude, 'ai-shift hook')));
  assert.deepEqual(at(h, 'S').remove([]), [file, `${file}.before-ai-shift`], 'the copy');
  held = '';
  assert.deepEqual(at(h, 'S').remove([]), [], 'it is free again');
  assert.equal(readFileSync(file, 'utf8'), AWKWARD_SETTINGS);
});

test('a folder that the record says we made is named when it is not to be recognised any more, and stays', () => {
  for (const route of ROUTES) {
    const h = claudeHome();
    const place = at(h, route);
    place.install();
    const root = route === 'P' ? place.shown : path.dirname(place.bells);
    if (route === 'P') fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), '{"name":"ai-shift-autocontinue","author":{"name":"somebody"}}');
    else {
      fs.unlinkSync(path.join(root, 'seed.json'));
      fs.writeFileSync(path.join(root, 'notes.txt'), 'mine');
      fs.writeFileSync(path.join(h.claude, 'settings.json'), '{}');
    }
    const before = listing(root);
    const other: ContinueRoute = route === 'P' ? 'S' : 'P';
    const out = (installed: Parameters<typeof removeEverywhere>[2]) => removeEverywhere(h.env, h.dataDir, installed, quiet, release);
    assert.deepEqual(out({ route, folder: h.claude, made: [] }), [root]);
    assert.deepEqual(out({ route, folder: h.claude, made: [] }), [root], 'and again');
    // without the record it may be anybody's
    assert.deepEqual([out(null), out({ route: other, folder: h.claude, made: [] }), out({ route, folder: path.join(h.root, 'moved'), made: [] })], [[], [], []]);
    assert.deepEqual(listing(root), before);
  }
});

test('route S: somebody else writes the settings at the same moment, and nothing of theirs is lost', (t) => {
  const h = claudeHome();
  const file = path.join(h.claude, 'settings.json');
  const write = fs.writeFileSync;
  const rename = fs.renameSync;
  let theirs = 0;
  // the first two times our new text is ready, Claude Code has saved something; then the file is busy once
  t.mock.method(fs, 'writeFileSync', ((p: string, ...rest: [string]) => {
    write(p, ...rest);
    if (String(p).startsWith(`${file}.ai-shift.`) && ++theirs <= 2) write(file, fs.readFileSync(file, 'utf8').replace('{', `{"theirs${theirs}":true,`));
  }) as typeof fs.writeFileSync);
  let busy = 0;
  t.mock.method(fs, 'renameSync', ((from: string, to: string) => {
    if (to === file && busy++ === 0) throw Object.assign(new Error('busy'), { code: 'EPERM' });
    rename(from, to);
  }) as typeof fs.renameSync);
  at(h, 'S').install();
  const v = JSON.parse(fs.readFileSync(file, 'utf8').slice(1));
  assert.deepEqual([v.theirs1, v.theirs2, theirs, busy], [true, true, 4, 2]);
  assert.equal(at(h, 'S').state(), 'ok');
  assert.deepEqual(Object.keys(listing(h.claude)).filter((k) => k.endsWith('.tmp')), []);
});

test('route S: a settings file behind a link is written where it really is, and the link stays', (t) => {
  const h = claudeHome({ settings: null });
  const kept = path.join(h.root, 'dotfiles');
  const [link, target] = [path.join(h.claude, 'settings.json'), path.join(kept, 'claude.json')];
  fs.mkdirSync(kept);
  fs.writeFileSync(target, AWKWARD_SETTINGS);
  try {
    fs.symlinkSync(target, link, 'file');
  } catch {
    // not every Windows account may make symbolic links: then a file that only Windows' answer makes into one
    fs.writeFileSync(link, 'stands for the link');
    const native = fs.realpathSync.native;
    t.mock.method(fs.realpathSync, 'native', ((p: string) => (p === link ? target : native(p))) as typeof native);
  }
  const before = [listing(h.claude), listing(kept)];
  at(h, 'S').install();
  assert.equal(at(h, 'S').state(), 'ok');
  assert.equal(listing(h.claude)['settings.json'], before[0]['settings.json'], 'still the link');
  assert.deepEqual(Object.keys(listing(kept)), ['claude.json']);
  assert.deepEqual(at(h, 'S').remove([]), []);
  assert.deepEqual([listing(h.claude), listing(kept)], before);
});

test('which folder: CLAUDE_CONFIG_DIR, then the same name in the settings, then ~/.claude; never a seat of ours', () => {
  const h = claudeHome({ settings: '{"env":{"CLAUDE_CONFIG_DIR":"D:\\\\Home\\\\demo\\\\by-settings"}}' });
  assert.equal(claudeFolder({ ...h.env, CLAUDE_CONFIG_DIR: 'D:\\Home\\demo\\by-env' }, h.dataDir), 'D:\\Home\\demo\\by-env');
  assert.equal(claudeFolder(h.env, h.dataDir), 'D:\\Home\\demo\\by-settings');
  assert.equal(claudeFolder(claudeHome().env, h.dataDir).endsWith('\\.claude'), true);
  const seat = { ...h.env, CLAUDE_CONFIG_DIR: path.join(h.dataDir, 'seats', 'claude-aaaaaaaa') };
  assert.equal(claudeFolder(seat, h.dataDir), 'D:\\Home\\demo\\by-settings');
  // a folder that was moved is named by its variable, and so stays right when the user moves it again
  const moved = path.join(h.root, 'moved');
  fs.mkdirSync(moved);
  const s = placeIn(moved, 'S', { ...h.env, CLAUDE_CONFIG_DIR: moved }, release);
  assert.ok(s.hooks.FileChanged[0].hooks[0].args.includes('!CLAUDE_CONFIG_DIR!\\ai-shift hook\\bell\\!CLAUDE_CODE_SESSION_ID!.json'));
  assert.throws(() => placeIn(path.join(h.root, 'nowhere'), 'P', h.env).install(), (e) => e instanceof PlaceProblem && e.code === 'no_folder');
});

test('the way out finds both routes, wherever they were put, and takes only its own channel', () => {
  const h = claudeHome();
  const before = listing(h.claude);
  const moved = path.join(h.root, 'moved');
  fs.mkdirSync(path.join(moved, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(moved, 'settings.json'), '{"a":1}');
  const movedBefore = listing(moved);
  for (const route of ROUTES) {
    at(h, route).install();
    at(h, route, brandOf('test')).install();
    placeIn(moved, route, h.env, release).install();
  }
  const only = claudeHome();
  for (const route of ROUTES) at(only, route, brandOf('test')).install();
  assert.deepEqual(removeEverywhere(h.env, h.dataDir, { route: 'S', folder: moved, made: [] }, quiet, release), []);
  assert.deepEqual(listing(moved), movedBefore, 'the recorded folder, although no variable leads there any more');
  assert.deepEqual(Object.keys(listing(h.claude)), Object.keys(listing(only.claude)), 'the other channel keeps its own');
  assert.deepEqual(removeEverywhere(h.env, h.dataDir, null, quiet, brandOf('test')), []);
  assert.deepEqual(listing(h.claude), before);
  assert.deepEqual(removeEverywhere({ ...h.env, USERPROFILE: path.join(h.root, 'nobody') }, h.dataDir, null, quiet, release), []);
});
