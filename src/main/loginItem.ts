// "Start with Windows": one entry for this exe in the user's own Run list, written and removed through
// Electron's login-item API. No script and no shortcut in the Startup folder. Only the packaged app touches
// it: the entry of a development run would start a bare electron.exe.
//
// An entry is a name and a command, and another program can have our name. Electron would not tell (it lists
// the entries of one exe only) and would replace that one. So the entry is read first, and only one that starts
// this exe is ever changed or removed. When the name is taken, ours is called "... 2".
import type { App } from 'electron';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';
import { BRAND } from '../shared/brand.ts';
import { HKEY_CURRENT_USER, registryText, WINDOWS_KEY } from './registry.ts';

type LoginApp = Pick<App, 'isPackaged' | 'getLoginItemSettings' | 'setLoginItemSettings'>;
export type LoginItemChange = 'written' | 'removed' | 'unchanged' | 'names_taken' | 'not_packaged';

/** The names an entry of ours can have, the first free one is taken. The uninstaller knows both (installer/installer.nsh). */
export const LOGIN_ITEM_NAMES = [BRAND.loginItem, `${BRAND.loginItem} 2`];

/** The command of an entry; '' = there is no entry of this name; null = Windows does not say. */
const runCommand = (name: string): string | null => registryText(HKEY_CURRENT_USER, `${WINDOWS_KEY}\\Run`, name);

/** The program of a command: what is in quotes at its beginning, or everything up to the first ".exe". */
function programOf(command: string): string {
  const m = /^\s*(?:"([^"]+)"|(.+?\.exe)(?=\s|$))/i.exec(command);
  return m?.[1] ?? m?.[2] ?? '';
}

const same = (a: string, b: string): boolean => win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase();

/** What an installation that moved leaves behind: an exe with our name in a folder that is gone. It starts nothing. */
const isLeftover = (program: string, exe: string): boolean =>
  program !== '' && same(win32.basename(program), win32.basename(exe)) && existsSync(win32.parse(program).root) && !existsSync(program);

/**
 * Makes the entry match the setting (at start and whenever the setting changes). An entry that the user
 * switched off in the Task Manager is still there and stays off: that is a decision too.
 */
export function applyLoginItem(app: LoginApp, wanted: boolean, exe: string = process.execPath, read: (name: string) => string | null = runCommand): LoginItemChange {
  if (!app.isPackaged) return 'not_packaged';
  const entries = LOGIN_ITEM_NAMES.map((name) => {
    const command = read(name);
    return { name, command, program: programOf(command ?? '') };
  });
  const ours = entries.filter((e) => same(e.program, exe) || isLeftover(e.program, exe));
  const set = (name: string, openAtLogin: boolean, enabled = true): void => app.setLoginItemSettings({ openAtLogin, name, path: `"${exe}"`, args: [], enabled });
  if (!wanted) {
    for (const e of ours) set(e.name, false);
    return ours.length ? 'removed' : 'unchanged';
  }
  if (ours.some((e) => same(e.command!.replaceAll('"', ''), exe))) return 'unchanged'; // this exe, without arguments
  const old = ours[0];
  const free = entries.find((e) => e.command === '');
  if (old) set(old.name, true, app.getLoginItemSettings({ path: `"${old.program}"` }).launchItems.find((i) => i.name === old.name)?.enabled);
  else if (free) set(free.name, true);
  else return 'names_taken';
  return 'written';
}
