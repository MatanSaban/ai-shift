// A pretend Claude Code folder with content of the user, for the tests of the automatic continue; and a listing that
// shows every difference between before and after.
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from '../core/tmp.ts';

/** A settings file that is easy to damage: byte order mark, Windows line ends, tabs, Hebrew, escapes, own hooks. */
export const AWKWARD_SETTINGS =
  '\uFEFF{\r\n\t"model" : "opus",\r\n\t"note": "שלום \\u05d0 \\"x\\"",\r\n\t"factor": 1.50,\r\n\t"hooks": {\r\n\t\t"SessionStart": [\r\n\t\t\t{ "hooks": [ { "type": "command", "command": "echo hi" } ] }\r\n\t\t]\r\n\t},\r\n\t"env": { }\r\n}\r\n';

/** Everything below `dir`: folders with a slash at the end, files with their bytes, links with where they lead (never followed). */
export function listing(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const name = path.relative(dir, p).split(path.sep).join('/');
      if (e.isSymbolicLink()) out[name] = `-> ${fs.readlinkSync(p)}`;
      else if (e.isDirectory()) {
        out[`${name}/`] = '';
        walk(p);
      } else out[name] = fs.readFileSync(p).toString('latin1');
    }
  };
  walk(dir);
  return out;
}

export interface ClaudeHome {
  root: string;
  /** `<root>\שם מלא\.claude`: a user folder with Hebrew letters and a space */
  claude: string;
  dataDir: string;
  env: Record<string, string>;
}

/** `settings` null = no settings file; `skills` false = no skills folder. */
export function claudeHome(o: { settings?: string | null; skills?: boolean } = {}): ClaudeHome {
  const root = fs.realpathSync.native(tempDir('shift-autocontinue-'));
  const home = path.join(root, 'שם מלא');
  const claude = path.join(home, '.claude');
  const local = path.join(home, 'Local');
  const write = (name: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(claude, name)), { recursive: true });
    fs.writeFileSync(path.join(claude, name), text);
  };
  write('CLAUDE.md', 'be nice\n');
  write('hooks/mine.js', '// mine\n');
  write('projects/D--work/11111111-2222-4333-8444-555555555555.jsonl', '{}\n');
  if (o.settings !== null) write('settings.json', o.settings ?? AWKWARD_SETTINGS);
  if (o.skills !== false) write('skills/mine/SKILL.md', 'a skill of the user\n');
  fs.mkdirSync(local, { recursive: true });
  return { root, claude, dataDir: path.join(local, 'AI-Shift-Test'), env: { USERPROFILE: home, LOCALAPPDATA: local, SystemRoot: process.env.SystemRoot ?? 'C:\\Windows' } };
}
