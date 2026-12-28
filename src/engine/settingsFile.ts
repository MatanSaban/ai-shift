// The settings file on disk. A file that holds no settings is never overwritten: it is kept beside the new one, the
// app goes on with the defaults and the user is told (src/engine/index.ts). One that could not be opened stays where
// it is, because nobody knows what it holds: the settings of this run are not saved then. The defaults allow no
// account as a target, so nothing moves anywhere until the user has looked at the settings again.
import fs from 'node:fs';
import type { Settings } from '../shared/contract.ts';
import { loadSettings } from './settings.ts';

export const BAD_SUFFIX = '.bad';

/** How long the app waits at its start for a file that another program holds (a backup, a virus scanner), and between two tries. */
const PATIENCE_MS = 1000;
const PAUSE_MS = 50;

export interface LoadedSettings {
  settings: Settings;
  /** the file was read, but it held no settings */
  broken: boolean;
  /** the file is there, but it could not be read: another program holds it, or this user may not */
  unread: boolean;
}

/** The text of the file. null = there is no file; undefined = there is one, but it could not be read, also not after some more tries. */
function readText(file: string): string | null | undefined {
  for (let left = PATIENCE_MS; ; left -= PAUSE_MS) { // (not by the clock: Windows may set it right at this moment)
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      if (left <= 0) return undefined;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PAUSE_MS); // (without its settings the app has nothing to do yet)
    }
  }
}

/** `language` = the display language of Windows; it counts until a language was saved. */
export function loadSettingsFile(file: string, language: Settings['language']): LoadedSettings {
  const text = readText(file);
  if (typeof text !== 'string') return { settings: loadSettings({}, language), broken: false, unread: text === undefined };
  try {
    const raw: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) return { settings: loadSettings(raw, language), broken: false, unread: false };
  } catch { /* not JSON, or an empty file */ }
  return { settings: loadSettings({}, language), broken: true, unread: false };
}

/** Put a broken file beside the place of the new one. false = it is still in the way: do not write there. */
export function setAside(file: string): boolean {
  try {
    fs.renameSync(file, file + BAD_SUFFIX);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}
