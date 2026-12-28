// Which `mode` the Codex hand-over link carries.
//
// `mode=work` sets the app's home composer to Work and rewrites the setting `conversationDetailMode`
// to STEPS_PROSE; `mode=codex` leaves the chat/work choice alone and rewrites the setting to
// STEPS_COMMANDS, which by itself makes the home composer Work. So pick the value that keeps the
// user's own setting: STEPS_PROSE -> work, anything else (including no key: the app's default is
// STEPS_COMMANDS) -> codex.
//
// Both files are in the DEFAULT Codex home and are only read. From config.toml we take this one key
// (it can hold secrets: nothing else is parsed, kept or logged); from .codex-global-state.json only
// `home-composer-mode-v1`, for the log line.

import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { NewThreadMode } from './deeplink.ts';

export type DetailMode = 'STEPS_PROSE' | 'STEPS_COMMANDS' | 'STEPS_EXECUTION';
const DETAIL_MODES: readonly string[] = ['STEPS_PROSE', 'STEPS_COMMANDS', 'STEPS_EXECUTION'];
const DETAIL_LINE = /^\s*conversationDetailMode\s*=\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)')\s*(?:#.*)?$/;
const MAX_CONFIG_BYTES = 1024 * 1024;
export const MAX_GLOBAL_STATE_BYTES = 32 * 1024 * 1024;

export interface LinkModeChoice { mode: NewThreadMode; detail: DetailMode | null; }

/**
 * Name of the table a TOML header line opens: `[desktop]`, `[ desktop ]`, `["desktop"]` -> `desktop`;
 * `[desktop.x]` -> `desktop.x`; an array table `[[...]]` -> a name that never matches; not a header -> null.
 */
function tableHeader(line: string): string | null {
  const t = line.trim();
  if (t.startsWith('[[')) return '[[array]]';
  const m = /^\[(.*)\]\s*(?:#.*)?$/.exec(t);
  if (!m) return t.startsWith('[') ? '[[unparsed]]' : null;
  // dotted key: bare parts or quoted parts, whitespace around the dots allowed
  const parts: string[] = [];
  const re = /\s*(?:"([^"]*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(\.|$)/y;
  const body = m[1];
  let pos = 0;
  while (pos < body.length) {
    re.lastIndex = pos;
    const p = re.exec(body);
    if (!p) return '[[unparsed]]';
    parts.push(p[1] ?? p[2] ?? p[3] ?? '');
    pos = re.lastIndex;
    if (p[4] === '') break;
  }
  return parts.join('.');
}

/**
 * config.toml text (or null when unreadable) -> link mode. The app writes its settings under
 * `[desktop]` (config/batchWrite keyPath `desktop.<key>`); a top-level key is accepted too, and
 * `[desktop]` wins when both exist. The key inside any other table is ignored.
 */
export function linkModeFromConfigText(text: string | null): LinkModeChoice {
  let top: DetailMode | null | undefined;
  let desktop: DetailMode | null | undefined;
  if (text !== null) {
    let table: string | null = null; // null = top level
    for (const line of text.split(/\r?\n/)) {
      const h = tableHeader(line);
      if (h !== null) {
        table = h;
        continue;
      }
      if (table !== null && table !== 'desktop') continue;
      const m = DETAIL_LINE.exec(line);
      if (!m) continue;
      const v = m[1] ?? m[2] ?? '';
      const d = DETAIL_MODES.includes(v) ? (v as DetailMode) : null;
      if (table === null) top = d;
      else desktop = d;
    }
  }
  const detail = desktop !== undefined ? desktop : (top ?? null);
  return { mode: detail === 'STEPS_PROSE' ? 'work' : 'codex', detail };
}

/** Read `<home>\config.toml` (read-only, fresh each call) and choose the mode. */
export async function readLinkMode(defaultHome: string | null): Promise<LinkModeChoice> {
  if (!defaultHome) return linkModeFromConfigText(null);
  try {
    const p = join(defaultHome, 'config.toml');
    if ((await stat(p)).size > MAX_CONFIG_BYTES) return linkModeFromConfigText(null);
    return linkModeFromConfigText(await readFile(p, 'utf8'));
  } catch {
    return linkModeFromConfigText(null);
  }
}

/** `home-composer-mode-v1` from `<home>\.codex-global-state.json` (read-only, bounded), for logging only. */
export async function readHomeComposerMode(defaultHome: string | null): Promise<'chat' | 'work' | null> {
  if (!defaultHome) return null;
  try {
    const p = join(defaultHome, '.codex-global-state.json');
    if ((await stat(p)).size > MAX_GLOBAL_STATE_BYTES) return null;
    const j = JSON.parse(await readFile(p, 'utf8')) as Record<string, unknown> | null;
    const atoms = j?.['electron-persisted-atom-state'];
    const v = atoms && typeof atoms === 'object' ? (atoms as Record<string, unknown>)['home-composer-mode-v1'] : undefined;
    return v === 'chat' || v === 'work' ? v : null;
  } catch {
    return null;
  }
}
