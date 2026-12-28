// What AI-Shift puts into Claude Code for the automatic continue (src/shared/autoContinue.ts): three hooks, and the
// texts of the files beside them. Both routes use the same hooks; only the folder they name is different.
//
//   1. When a conversation starts: print seed.json. It asks Claude Code to watch the bell folder.
//   2. When a conversation is opened again: has it a bell? Then AI-Shift is asked.
//   3. When something changes in the bell folder: the same question, for a conversation that is open already.
//
// Every hook is one line for cmd.exe that ends in silence unless there is something to do: Claude Code runs them in
// every conversation, and shows an error for a hook that fails. That also holds when AI-Shift was deleted by hand.
// Paths come only from variables, in the `!NAME!` form. `%NAME%` and a path that is written out were tested and are
// not safe: with the first a crafted conversation id runs a command, the second breaks for some user names.
import { CONTINUE_SWITCH } from '../../../shared/autoContinue.ts';
import { BRAND, type Brand } from '../../../shared/brand.ts';

export interface HookCommand {
  type: 'command';
  command: string;
  args: string[];
  timeout: number;
  asyncRewake?: true;
}
export interface HookGroup {
  matcher?: string;
  hooks: HookCommand[];
}
export type HookEntries = Record<'SessionStart' | 'FileChanged', HookGroup[]>;

/** The folder with seed.json and the bells. The space is wanted: it makes Claude Code quote the path, and `type` needs that. */
export const hookFolder = (brand: Brand = BRAND): string => `${brand.packageName} hook`;

/** Route S: the copy of settings.json from before our first change, beside it. */
export const settingsCopy = (brand: Brand = BRAND): string => `settings.json.before-${brand.packageName}`;

/** Where the installer puts the program, below %LOCALAPPDATA%. */
export const programPath = (brand: Brand = BRAND): string => `\\Programs\\${brand.packageName}\\${brand.exeName}.exe`;

/** `base` = the folder that holds `hookFolder`, as a variable; `shell` = the path of cmd.exe. */
export function hookEntries(base: string, shell: string, brand: Brand = BRAND): HookEntries {
  const own = `${base}\\${hookFolder(brand)}`;
  const seed = `${own}\\seed.json`;
  const bell = `${own}\\bell\\!CLAUDE_CODE_SESSION_ID!.json`;
  const program = `!LOCALAPPDATA!${programPath(brand)}`;
  // the account variable exists only in conversations of the desktop app
  const args = (...words: string[]): string[] => ['/d', '/v:on', '/c', 'if', 'defined', 'CLAUDE_CODE_ACCOUNT_UUID', ...words];
  const start: HookCommand = { type: 'command', command: shell, args: args('if', 'exist', program, 'if', 'exist', seed, 'type', seed), timeout: 10 };
  const ask: HookCommand = { type: 'command', command: shell, args: args('if', 'exist', bell, 'if', 'exist', program, program, CONTINUE_SWITCH), asyncRewake: true, timeout: 30 };
  return {
    SessionStart: [{ hooks: [start] }, { matcher: 'resume', hooks: [ask] }],
    FileChanged: [{ hooks: [ask] }],
  };
}

/**
 * Is this hook in a settings file one of ours? Told by what it runs, never by where it stands. The other channel
 * has another folder and another program, so the two never take each other's entries.
 */
export function isOurHook(hook: unknown, brand: Brand = BRAND): boolean {
  const h = hook as Partial<HookCommand> | null;
  if (typeof h !== 'object' || h === null || !Array.isArray(h.args) || !/(^|[\\/])cmd\.exe$/i.test(String(h.command))) return false;
  const ends = (text: string): boolean => h.args!.some((a) => String(a).toLowerCase().endsWith(text.toLowerCase()));
  return ends(`\\${hookFolder(brand)}\\seed.json`) || (h.args.includes(CONTINUE_SWITCH) && ends(programPath(brand)));
}

/** cmd.exe hands the file on byte for byte, and Claude Code reads it as UTF-8: so nothing but ASCII. */
export const seedText = (bells: string): string =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', watchPaths: [bells] } }).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** `version` is the version of this folder, not of AI-Shift. */
export const pluginText = (brand: Brand = BRAND): string => {
  const app = brand.productName;
  return `${JSON.stringify({ name: brand.continuePlugin, version: '1.0.0', description: `Lets ${app} continue a conversation it moved after a usage limit. Managed by ${app}: switch it off in ${app}.`, author: { name: app } }, null, 2)}\n`;
};

/** plugin.json of a folder with our name: is it from this app? */
export function isOurPlugin(plugin: unknown, brand: Brand = BRAND): boolean {
  const p = plugin as { name?: unknown; author?: { name?: unknown } } | null;
  return p?.name === brand.continuePlugin && p.author?.name === brand.productName;
}

export const hooksText = (entries: HookEntries): string => `${JSON.stringify({ hooks: entries }, null, 2)}\n`;

/** For somebody who finds the folder. `inSettings` = route S. */
export function readmeText(inSettings: boolean, brand: Brand = BRAND): string {
  const app = brand.productName;
  const rest = inSettings
    ? `The three hooks in settings.json that name "${hookFolder(brand)}" belong to it.\r\nIf ${app} is not installed any more, you can delete them and this folder.`
    : `If ${app} is not installed any more, you can delete this folder.`;
  return `${app} made this folder for its automatic continue.\r\nSwitch that off in ${app}, and the folder goes away.\r\n${rest}\r\n`;
}
