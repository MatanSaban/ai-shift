// Claude accounts added in AI-Shift: one new desktop profile per added account.
//
// AI-Shift keeps its own record of the profiles it asked the app to create in
// <dataDir>\claude-added.json = { version: 1, profiles: [{ id, createdAt, account8? }] }.
// `id` is the profile suffix (`<BRAND.claudeProfile><N>`, so each channel counts its own), and with it the
// record survives restarts and keeps `replaces` stable after the profile got its account. AI-Shift never creates,
// writes or deletes the profile folder itself: the Claude app does that when it starts with --user-data-dir.
import fs from 'node:fs';
import path from 'node:path';
import { BRAND } from '../../shared/brand.ts';
import { readJson, writeJsonAtomic } from '../util.ts';
import { localAppData } from './paths.ts';

export interface AddedProfile {
  id: string;            // profile suffix: BRAND.claudeProfile and a number
  createdAt: number;     // epoch ms
  account8?: string;     // the account it got (informational; kept once seen)
}

export interface AddedFile {
  version: 1;
  profiles: AddedProfile[];
}

export const ADDED_FILE = 'claude-added.json';
const SUFFIX_RE = new RegExp(`^${BRAND.claudeProfile}(\\d+)$`, 'i');
/** The first number used: profile 1 is the app's own default one. */
export const FIRST_ADDED_NUMBER = 2;

export function placeholderId(profileId: string): string {
  return `claude:new-${profileId}`;
}

export function addedLabel(profileId: string): string {
  return `Claude · ${profileId}`;
}

export function loadAdded(dataDir: string): AddedFile {
  const raw = readJson<Partial<AddedFile>>(path.join(dataDir, ADDED_FILE), {});
  const out: AddedFile = { version: 1, profiles: [] };
  if (!raw || !Array.isArray(raw.profiles)) return out;
  const seen = new Set<string>();
  for (const p of raw.profiles) {
    if (!p || typeof p.id !== 'string' || !SUFFIX_RE.test(p.id) || seen.has(p.id.toLowerCase())) continue;
    seen.add(p.id.toLowerCase());
    const rec: AddedProfile = { id: p.id, createdAt: typeof p.createdAt === 'number' && Number.isFinite(p.createdAt) ? p.createdAt : 0 };
    if (typeof p.account8 === 'string' && /^[0-9a-f]{8}$/.test(p.account8)) rec.account8 = p.account8;
    out.profiles.push(rec);
  }
  return out;
}

export function saveAdded(dataDir: string, file: AddedFile): void {
  writeJsonAtomic(path.join(dataDir, ADDED_FILE), file);
}

function listDirs(p: string): string[] {
  try {
    return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

/**
 * Every `ClaudeProfile-<suffix>` folder name in both places the app may keep it: the plain
 * %LOCALAPPDATA% folder and the MSIX-redirected Packages\Claude_*\LocalCache\Local one.
 * Lower-cased suffixes; whether the folder holds anything does not matter.
 */
export function existingProfileSuffixes(env: Record<string, string | undefined>): Set<string> {
  const lad = localAppData(env);
  const out = new Set<string>();
  const take = (names: string[]) => {
    for (const n of names) {
      const m = /^ClaudeProfile-(.+)$/i.exec(n);
      if (m) out.add(m[1].toLowerCase());
    }
  };
  take(listDirs(lad));
  for (const pkg of listDirs(path.join(lad, 'Packages')).filter((n) => /^Claude_/i.test(n))) {
    take(listDirs(path.join(lad, 'Packages', pkg, 'LocalCache', 'Local')));
  }
  return out;
}

/** The next name with the smallest number (from 2) that no profile folder in either location and no record uses. */
export function nextAddedId(existing: Set<string>, records: AddedProfile[]): string {
  const used = new Set<number>();
  for (const s of existing) {
    const m = SUFFIX_RE.exec(s);
    if (m) used.add(Number(m[1]));
  }
  for (const r of records) {
    const m = SUFFIX_RE.exec(r.id);
    if (m) used.add(Number(m[1]));
  }
  let n = FIRST_ADDED_NUMBER;
  while (used.has(n)) n++;
  return `${BRAND.claudeProfile}${n}`;
}

/** The --user-data-dir string for a profile suffix: the plain path (see the header of paths.ts). */
export function launchDirFor(env: Record<string, string | undefined>, profileId: string): string {
  return path.join(localAppData(env), `ClaudeProfile-${profileId}`);
}
