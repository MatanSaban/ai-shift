// What Claude Code itself says about hooks and plugins on this PC, as far as it can be read from outside: the user's
// own settings and an organisation's policy. Only reads. A policy that comes with the account from the server is not
// visible from here; the automatic continue then gets no question and pauses itself.
import fs from 'node:fs';
import path from 'node:path';
import type { ContinueRoute } from '../../../shared/autoContinue.ts';
import { BRAND } from '../../../shared/brand.ts';
import { regExe } from '../../systemTools.ts';
import { readJson } from '../../util.ts';
import type { ProbeRunner } from '../probe.ts';

type Env = Record<string, string | undefined>;
type Json = Record<string, unknown>;

const isJson = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Switched off by the user in Claude Code: all hooks, or only our plugin (route P). */
export function userSwitchedOff(folder: string, route: ContinueRoute): 'hooks_off' | 'disabled_in_claude' | null {
  const s = readJson<unknown>(path.join(folder, 'settings.json'), null);
  if (!isJson(s)) return null;
  if (s.disableAllHooks === true) return 'hooks_off';
  const plugins = isJson(s.enabledPlugins) ? s.enabledPlugins : {};
  return route === 'P' && plugins[`${BRAND.continuePlugin}@skills-dir`] === false ? 'disabled_in_claude' : null;
}

/** Does this policy keep the hooks of route P or S from running? Claude Code says nothing when it does. */
export function policyBlocks(policy: unknown, route: ContinueRoute): boolean {
  if (!isJson(policy)) return false;
  const only = policy.strictPluginOnlyCustomization;
  if (policy.disableAllHooks === true || policy.allowManagedHooksOnly === true || only === true || (Array.isArray(only) && only.length > 0)) return true;
  const names = (list: unknown): boolean => JSON.stringify(list).includes('skills-dir');
  if (route === 'S') return false;
  return (Array.isArray(policy.strictKnownMarketplaces) && !names(policy.strictKnownMarketplaces)) || (Array.isArray(policy.blockedMarketplaces) && names(policy.blockedMarketplaces));
}

/** The policies of this PC: the files of Claude Code's program folder, and the registry for the PC and the user. */
export async function readPolicies(env: Env, probe: ProbeRunner): Promise<unknown[]> {
  const dir = path.join(env.ProgramFiles || 'C:\\Program Files', 'ClaudeCode');
  const parts = path.join(dir, 'managed-settings.d');
  let files: string[] = [];
  try {
    files = fs.readdirSync(parts).filter((n) => /\.json$/i.test(n)).map((n) => path.join(parts, n));
  } catch { /* there is none */ }
  const found = [path.join(dir, 'managed-settings.json'), ...files].map((f) => readJson<unknown>(f, null));
  for (const root of ['HKLM', 'HKCU']) {
    const r = await probe(regExe(env), ['query', `${root}\\SOFTWARE\\Policies\\ClaudeCode`, '/v', 'Settings'], { env: { SystemRoot: env.SystemRoot ?? 'C:\\Windows' }, timeoutMs: 5000 }).catch(() => null);
    const text = r?.code === 0 ? /^\s*Settings\s+REG_(?:EXPAND_)?SZ\s+([\s\S]+)$/im.exec(r.stdout)?.[1] : undefined;
    if (!text) continue;
    try {
      found.push(JSON.parse(text));
    } catch { /* not a policy Claude Code could read either */ }
  }
  return found;
}
