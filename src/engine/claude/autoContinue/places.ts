// The two routes of the automatic continue (src/shared/autoContinue.ts) behind one interface, and the only file that
// writes into the user's Claude Code folder for it:
//   P  <Claude Code folder>\skills\<BRAND.continuePlugin>\   a plugin folder, everything is in it
//   S  <Claude Code folder>\settings.json                    our three hooks in it, and
//      <Claude Code folder>\<package> hook\                  a folder of our own beside it
//
// The rules for that folder. It is written only after the user agreed to it (index.ts). Our files are found by the
// names we give them and go one by one: nothing is removed recursively, no link is followed (dataFolder.ts says what
// a link is), and whatever we do not know stays and is named. The folders above ours (`skills`, or the Claude Code
// folder itself) may be links that the user made: those are followed first, and the card shows where they lead.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ContinueRoute } from '../../../shared/autoContinue.ts';
import { BRAND, type Brand } from '../../../shared/brand.ts';
import { RemovalRefused, whatIs } from '../../dataFolder.ts';
import { cmdExe } from '../../systemTools.ts';
import { errText, isInside, readJson, writeTextAtomic } from '../../util.ts';
import { hookEntries, hookFolder, hooksText, isOurHook, isOurPlugin, pluginText, readmeText, seedText, settingsCopy, type HookEntries } from './entries.ts';
import { look, SettingsProblem, withHooks, without } from './settingsText.ts';

type Env = Record<string, string | undefined>;

/**
 * missing = nothing of ours is there; ok = all of it, exactly as it has to be; changed = anything between; foreign =
 * something else has the name of our folder; unreadable = (S) a settings file that we do not touch.
 */
export type PlaceState = 'missing' | 'ok' | 'changed' | 'foreign' | 'unreadable';

/** What `install` can make around our own folder. Goes again on the way out, if nothing else came into it. */
export type Made = 'skills' | 'settings';

/** Why nothing was installed, for the user; the message is for the log. */
export class PlaceProblem extends Error {
  code: 'foreign' | 'unreadable' | 'no_folder';
  constructor(code: PlaceProblem['code'], message: string) {
    super(message);
    this.code = code;
  }
}

export interface ContinuePlace {
  route: ContinueRoute;
  /** what the user is shown: the folder (P) or the settings file (S) */
  shown: string;
  /** the folder of the bells, <conversation>.json */
  bells: string;
  hooks: HookEntries;
  /** what Claude Code has in its environment when it runs them, beside the user's own */
  vars: Record<string, string>;
  /** Only reads. */
  state(): PlaceState;
  /** What `install` would make around our folder. Asked before it, so that the record has it first. Only reads. */
  willMake(): Made[];
  /** Makes it complete, whatever is there of it. Throws PlaceProblem, or what Windows says. */
  install(): void;
  /**
   * Takes out everything of ours. The paths of what is still there; [] = nothing. `recorded` = by the record it was put
   * here: then a folder with our name that is not to be recognised any more counts as something that is still there.
   */
  remove(made: Made[], recorded?: boolean): string[];
  /** Puts out the bell of a conversation. The hook hears of it only when it was not there, so an old one goes first. */
  ring(session: string): void;
  /** Takes in the bell of a conversation, or all of them. */
  quiet(session?: string): void;
}

const UUID_JSON = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\\.json';
/** The names of our files in one folder, and what is left of one when a write was interrupted. */
const names = (...all: string[]): RegExp => new RegExp(`^(?:${all.join('|')})(?:\\.\\d+\\.[0-9a-f]{8}\\.tmp)?$`, 'i');

const BELLS = names(UUID_JSON);

/** Where our files are in a folder of ours, in the order in which they go. A folder comes before the one it is in. */
type Layout = Array<[folder: string, files: RegExp]>;

/** The folder `below` in our folder `name`; null when one on the way is missing, or is a link or anything but a plain folder. */
function inside(parent: string, name: string, below: string): string | null {
  let dir = parent;
  for (const part of [name, ...below.split('\\').filter(Boolean)]) {
    if (whatIs(dir, part) !== 'folder') return null;
    dir = path.join(dir, part);
  }
  return dir;
}

const read = (file: string): string | null => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/** The real path of a folder that may be reached through links; the path itself when there is nothing yet. */
function real(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return dir;
  }
}

/** The Claude Code folder itself is never made by us. */
function needsFolder(config: string): void {
  if (!fs.existsSync(config)) throw new PlaceProblem('no_folder', 'there is no Claude Code folder');
}

/** The plain folder `name` in `parent`, made when there is none. */
function folderIn(parent: string, name: string): string {
  const dir = path.join(parent, name);
  const kind = whatIs(parent, name);
  if (kind === null) fs.mkdirSync(dir);
  else if (kind !== 'folder') throw new PlaceProblem('foreign', `"${name}" is a ${kind}`);
  return dir;
}

/** A temporary file and a rename: a link that has the name of the file is replaced, never written through. */
function put(dir: string, name: string, text: string): void {
  const file = path.join(dir, name);
  if (read(file) !== text || whatIs(dir, name) !== 'file') writeTextAtomic(file, text);
}

/** Removes a folder that is empty by now. */
function dropEmpty(dir: string | null): void {
  try {
    if (dir) fs.rmdirSync(dir);
  } catch { /* there is something in it */ }
}

/** Our files out of the folder `name` in `parent`, then every folder that is empty by then. true = nothing of it is left. */
function takeOut(parent: string, name: string, layout: Layout): boolean {
  const tried = (f: () => void): void => {
    try {
      f();
    } catch { /* it is still there: the answer says so */ }
  };
  for (const [below, files] of layout) {
    const dir = inside(parent, name, below);
    for (const n of dir ? fs.readdirSync(dir) : []) {
      if (files.test(n) && whatIs(dir!, n) === 'file') tried(() => fs.unlinkSync(path.join(dir!, n)));
    }
  }
  for (const [below] of layout) {
    const dir = inside(parent, name, below);
    if (dir) tried(() => fs.rmdirSync(dir)); // only an empty one goes
  }
  return whatIs(parent, name) === null;
}

/** `room` = the bell folder, if it is in order. */
function bellsIn(room: () => string | null): Pick<ContinuePlace, 'ring' | 'quiet'> {
  const quiet = (session = ''): void => {
    const dir = room();
    for (const n of dir ? fs.readdirSync(dir) : []) {
      if (BELLS.test(n) && n.startsWith(session) && whatIs(dir!, n) === 'file') fs.unlinkSync(path.join(dir!, n));
    }
  };
  return {
    quiet,
    ring(session) {
      quiet(session);
      const dir = room();
      if (!dir) throw new Error('the bell folder is not in order');
      writeTextAtomic(path.join(dir, `${session}.json`), '{}\n'); // nobody reads it
    },
  };
}

/** Are these our files, and nothing else? For a folder that lost the file which says whose it is. */
const onlyOurs = (dir: string, known: string[]): boolean => {
  try {
    return fs.readdirSync(dir).every((n) => names(...known).test(n));
  } catch {
    return false;
  }
};

const escaped = (s: string): string => s.replace(/[.\\+*?()[\]{}|^$]/g, '\\$&');

function pluginRoute(config: string, shell: string, brand: Brand): ContinuePlace {
  const own = hookFolder(brand);
  const name = brand.continuePlugin;
  const skills = real(path.join(config, 'skills'));
  const root = path.join(skills, name);
  const bells = path.join(root, own, 'bell');
  const hooks = hookEntries('!CLAUDE_PLUGIN_ROOT!', shell, brand);
  // plugin.json is written last and goes first: without it Claude Code does not look at the folder
  const files: Array<[folder: string, name: string, text: string]> = [
    [own, 'seed.json', seedText(bells)],
    ['hooks', 'hooks.json', hooksText(hooks)],
    ['', 'README.txt', readmeText(false, brand)],
    ['.claude-plugin', 'plugin.json', pluginText(brand)],
  ];
  const layout: Layout = [
    ['.claude-plugin', names('plugin\\.json')],
    ['hooks', names('hooks\\.json')],
    [`${own}\\bell`, BELLS],
    [own, names('seed\\.json')],
    ['', names('README\\.txt')],
  ];
  const ours = (): boolean => {
    try {
      return isOurPlugin(JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8')), brand);
    } catch {
      return onlyOurs(root, ['\\.claude-plugin', 'hooks', escaped(own), 'README\\.txt']); // interrupted, or broken
    }
  };
  return {
    route: 'P',
    shown: root,
    bells,
    hooks,
    vars: { CLAUDE_PLUGIN_ROOT: root },
    state() {
      const kind = whatIs(skills, name);
      if (kind === null) return 'missing';
      if (kind !== 'folder' || !ours()) return 'foreign';
      return layout.every(([below]) => inside(skills, name, below)) && files.every(([dir, file, text]) => read(path.join(root, dir, file)) === text) ? 'ok' : 'changed';
    },
    ...bellsIn(() => inside(skills, name, `${own}\\bell`)),
    willMake: () => (whatIs(config, 'skills') === null ? ['skills'] : []),
    install() {
      needsFolder(config);
      if (whatIs(config, 'skills') === null) fs.mkdirSync(skills);
      const kind = whatIs(skills, name);
      if (kind !== null && (kind !== 'folder' || !ours())) throw new PlaceProblem('foreign', `"${name}" in the skills folder is not ours`);
      folderIn(skills, name);
      folderIn(folderIn(root, own), 'bell');
      for (const [dir, file, text] of files) put(dir ? folderIn(root, dir) : root, file, text);
    },
    remove(made, recorded = false) {
      const kind = whatIs(skills, name);
      const gone = kind === null || (kind === 'folder' ? (ours() ? takeOut(skills, name, layout) : !recorded) : kind === 'file');
      if (gone && made.includes('skills') && whatIs(config, 'skills') === 'folder') dropEmpty(skills);
      // Claude Code itself makes a folder for the data of each plugin it runs. We keep nothing there, so it is empty
      if (whatIs(skills, name) === null) dropEmpty(inside(config, 'plugins', `data\\${name}-skills-dir`));
      return gone ? [] : [root];
    },
  };
}

const pause = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * A new text for the settings file: read, `edit`, a second look, rename. If somebody else wrote in between, it starts
 * over. null = there is no file (in), there shall be none (out). `temp` = the start of the name of the temporary file.
 * `concerns` is asked first, about the bytes: when it says no, the file is left alone, whatever is wrong with it.
 */
function change(file: string, temp: string, edit: (raw: string | null) => string | null, concerns: (bytes: Buffer) => boolean = () => true): void {
  const bytes = (): Buffer | null => {
    try {
      return fs.readFileSync(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  };
  for (let i = 0; ; i++) {
    try {
      const before = bytes();
      if (before && !concerns(before)) return;
      const raw = before?.toString('utf8') ?? null;
      if (before && !Buffer.from(raw!, 'utf8').equals(before)) throw new SettingsProblem('not UTF-8');
      const after = edit(raw);
      if (after === raw) return;
      const same = (): boolean => { const b = bytes(); return b === null ? before === null : !!before?.equals(b); };
      if (before === null) return fs.writeFileSync(file, after!, { flag: 'wx' }); // fails when there is one by now
      if (after === null) {
        if (same()) return fs.unlinkSync(file);
      } else {
        const next = `${temp}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
        fs.writeFileSync(next, after);
        try {
          if (same()) return fs.renameSync(next, file);
        } finally {
          fs.rmSync(next, { force: true });
        }
      }
    } catch (e) {
      if (e instanceof SettingsProblem || i >= 20) throw e;
    }
    if (i >= 20) throw new SettingsProblem('somebody else keeps writing it');
    pause(50);
  }
}

function settingsRoute(config: string, base: string, shell: string, brand: Brand): ContinuePlace {
  const own = hookFolder(brand);
  const root = path.join(config, own);
  const bells = path.join(root, 'bell');
  const file = real(path.join(config, 'settings.json')); // the user may keep it somewhere else, behind a link
  const copy = path.join(config, settingsCopy(brand));
  const temp = `${file}.${brand.packageName}`;
  const hooks = hookEntries(base, shell, brand);
  const ours = (h: unknown): boolean => isOurHook(h, brand);
  const files: Array<[name: string, text: string]> = [['seed.json', seedText(bells)], ['README.txt', readmeText(true, brand)]];
  const layout: Layout = [['bell', BELLS], ['', names('seed\\.json', 'README\\.txt')]];
  const ownFolder = (): boolean => onlyOurs(root, ['bell', 'seed\\.json', 'README\\.txt']) || fs.existsSync(path.join(root, 'seed.json'));
  /**
   * Can one of our hooks be in the file? Each of them names our folder, and that name is found in any encoding: its
   * letters are the same bytes everywhere, in UTF-16 with a zero beside each of them.
   */
  const mentions = (bytes: Buffer): boolean => bytes.toString('latin1').replaceAll('\0', '').includes(`\\${own}\\`);
  return {
    route: 'S',
    shown: path.join(config, 'settings.json'),
    bells,
    hooks,
    vars: base === MOVED ? { CLAUDE_CONFIG_DIR: config } : {},
    state() {
      let entries: PlaceState;
      try {
        entries = look(read(file), hooks, ours);
      } catch {
        return 'unreadable';
      }
      const kind = whatIs(config, own);
      if (kind !== null && (kind !== 'folder' || !ownFolder())) return 'foreign';
      if (kind === null) return entries === 'missing' ? 'missing' : 'changed';
      return entries === 'ok' && inside(config, own, 'bell') && files.every(([name, text]) => read(path.join(root, name)) === text) ? 'ok' : 'changed';
    },
    ...bellsIn(() => inside(config, own, 'bell')),
    willMake: () => (whatIs(config, 'settings.json') === null ? ['settings'] : []),
    install() {
      needsFolder(config);
      const kind = whatIs(config, own);
      if (kind !== null && (kind !== 'folder' || !ownFolder())) throw new PlaceProblem('foreign', `"${own}" in the Claude Code folder is not ours`);
      withHooks(read(file), hooks, ours); // throws before anything is written, if this is a file we do not touch
      folderIn(folderIn(config, own), 'bell');
      for (const [name, text] of files) put(root, name, text);
      change(file, temp, (raw) => {
        // one exact copy from before our first change; a repair does not renew it
        if (raw !== null && look(raw, hooks, ours) === 'missing') writeTextAtomic(copy, raw);
        return withHooks(raw, hooks, ours);
      });
    },
    remove(made, recorded = false) {
      const left: string[] = [];
      const kind = whatIs(config, own);
      // are our hooks in the file? As long as it cannot be read, whatever else there is of ours has to tell
      let there = recorded || kind !== null || fs.existsSync(copy);
      try {
        change(file, temp, (raw) => {
          if (raw === null) return raw;
          const before = read(copy);
          try {
            if (before !== null && withHooks(before, hooks, ours) === raw) return before; // nobody else changed it since
          } catch { /* not a copy of ours */ }
          const rest = without(raw, ours);
          return made.includes('settings') && /^\uFEFF?\s*\{\s*\}\s*$/.test(rest) ? null : rest;
        }, (bytes) => (there = mentions(bytes)));
        there = false;
        const rests = names(escaped(path.basename(copy)), escaped(path.basename(temp)));
        for (const dir of new Set([config, path.dirname(file)])) {
          for (const n of fs.readdirSync(dir)) if (rests.test(n) && whatIs(dir, n) === 'file') fs.unlinkSync(path.join(dir, n));
        }
      } catch {
        left.push(...(there ? [file] : []), ...(fs.existsSync(copy) ? [copy] : []));
      }
      if (kind === 'link' || (kind === 'folder' && (ownFolder() ? !takeOut(config, own, layout) : recorded))) left.push(root);
      return left;
    },
  };
}

/** How the hooks of route S name the Claude Code folder: where it always is, or where the user moved it to. */
const USUAL = '!USERPROFILE!\\.claude';
const MOVED = '!CLAUDE_CONFIG_DIR!';

const defaultFolder = (env: Env): string => path.join(env.USERPROFILE || env.HOME || '', '.claude');

/** Where Claude Code may keep its settings, the likeliest first. A seat of ours is never one of them. */
function claudeFolders(env: Env, dataDir: string): string[] {
  const usual = defaultFolder(env);
  const moved = [env.CLAUDE_CONFIG_DIR, readJson<{ env?: { CLAUDE_CONFIG_DIR?: unknown } } | null>(path.join(usual, 'settings.json'), null)?.env?.CLAUDE_CONFIG_DIR];
  return [...moved, usual]
    .filter((d): d is string => typeof d === 'string' && path.isAbsolute(d))
    .filter((d) => !isInside(d, dataDir) && !isInside(real(d), real(dataDir)));
}

/** The Claude Code folder of this user: CLAUDE_CONFIG_DIR, else the same variable in the user's settings, else ~/.claude. */
export const claudeFolder = (env: Env, dataDir: string): string => claudeFolders(env, dataDir)[0] ?? defaultFolder(env);

export function placeIn(folder: string, route: ContinueRoute, env: Env, brand: Brand = BRAND): ContinuePlace {
  const config = real(folder);
  if (route === 'P') return pluginRoute(config, cmdExe(env), brand);
  return settingsRoute(config, path.relative(folder, defaultFolder(env)) === '' ? USUAL : MOVED, cmdExe(env), brand);
}

/** What was agreed to and made, as the record has it (ledger.ts). */
export interface Installed {
  route: ContinueRoute;
  folder: string;
  made: Made[];
}

/**
 * Everything of the automatic continue out of Claude Code, whichever route put it there and wherever that can have been.
 * Used by every way out: switching off, `--remove-data`, `--remove-hook`. Only reads where there is nothing of ours.
 * Returns the paths of what is still there.
 */
export function removeEverywhere(env: Env, dataDir: string, installed: Installed | null, log: (msg: string, data?: unknown) => void, brand: Brand = BRAND): string[] {
  const left: string[] = [];
  const seen: string[] = [];
  for (const folder of [...(installed ? [installed.folder] : []), ...claudeFolders(env, dataDir)]) {
    const config = real(folder);
    if (seen.some((s) => path.relative(s, config) === '') || !fs.existsSync(config)) continue;
    seen.push(config);
    for (const route of ['P', 'S'] as const) {
      const record = installed?.route === route && path.relative(real(installed.folder), config) === '' ? installed : null;
      try {
        left.push(...placeIn(folder, route, env, brand).remove(record?.made ?? [], record !== null));
      } catch (e) {
        log('automatic continue: could not be removed', { route, refused: e instanceof RemovalRefused, error: errText(e) });
        left.push(config);
      }
    }
  }
  return left;
}
