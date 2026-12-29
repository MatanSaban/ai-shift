// Settings: defaults and a tolerant merge.
// Unknown fields are dropped, fields with the wrong type keep their previous value,
// so a hand-edited or older settings.json can never break the engine.
import type { Settings } from '../shared/contract.ts';

/** The continue text until the user writes another one. It follows the language of the settings (mergeSettings). */
export const DEFAULT_CONTINUE_PROMPTS: Record<Settings['language'], string> = {
  he: 'התור הקודם נעצר בגלל מגבלת שימוש. צריך להמשיך בדיוק מהנקודה שבה העבודה נעצרה, ולבדוק קודם את מצב תיקיית העבודה (למשל עם git status) כדי לראות מה כבר נעשה.',
  en: 'The previous turn stopped because of a usage limit. Continue exactly where the work stopped. First check the state of the working folder (for example with git status) to see what is already done.',
};
export const DEFAULT_CONTINUE_PROMPT = DEFAULT_CONTINUE_PROMPTS.he;

/** `language` = the display language of Windows at the first start (src/main/displayLanguage.ts). */
export function defaultSettings(language: Settings['language'] = 'en'): Settings {
  return {
    version: 1,
    language,
    startWithWindows: false,
    updates: { check: true },
    display: { monitor: 'primary', hideOnFullscreen: true, revealDelayMs: 120, hideDelayMs: 450 },
    accounts: {},
    transfer: {
      enabled: true,
      onLimit: 'ask',
      thresholdPercent: 90,
      countdownSec: 20,
      freshnessMin: 30,
      order: [],
      claudeMethod: 'claude_desktop',
      cliPermissionMode: 'default',
      continuePrompt: DEFAULT_CONTINUE_PROMPTS[language],
    },
  };
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown, min: number, max: number, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

/**
 * Merge `patch` (possibly partial, possibly garbage) onto `base`. Returns a new, fully valid Settings.
 * `accounts` merges per account id; `order` is replaced as a whole.
 */
export function mergeSettings(base: Settings, patch: unknown): Settings {
  const out: Settings = JSON.parse(JSON.stringify(base));
  if (!isObj(patch)) return out;

  if (patch.language !== undefined) out.language = oneOf(patch.language, ['he', 'en'] as const, out.language);
  out.startWithWindows = bool(patch.startWithWindows, out.startWithWindows);
  if (isObj(patch.updates)) out.updates.check = bool(patch.updates.check, out.updates.check);

  if (isObj(patch.display)) {
    const d = patch.display;
    if (d.monitor === 'primary' || (typeof d.monitor === 'number' && Number.isInteger(d.monitor) && d.monitor >= 0)) {
      out.display.monitor = d.monitor as Settings['display']['monitor'];
    }
    out.display.hideOnFullscreen = bool(d.hideOnFullscreen, out.display.hideOnFullscreen);
    out.display.revealDelayMs = num(d.revealDelayMs, 0, 5000, out.display.revealDelayMs);
    out.display.hideDelayMs = num(d.hideDelayMs, 0, 10000, out.display.hideDelayMs);
  }

  if (isObj(patch.accounts)) {
    for (const [id, raw] of Object.entries(patch.accounts)) {
      if (!isObj(raw)) continue;
      const prev = out.accounts[id] ?? { label: null, enabled: true, hidden: false, target: false };
      let label = prev.label;
      if (raw.label === null) label = null;
      else if (typeof raw.label === 'string') label = cleanLabel(raw.label);
      // hidden and target: default false, patched like enabled
      out.accounts[id] = { label, enabled: bool(raw.enabled, prev.enabled), hidden: bool(raw.hidden, prev.hidden === true), target: bool(raw.target, prev.target === true) };
    }
  }

  if (isObj(patch.transfer)) {
    const t = patch.transfer;
    const o = out.transfer;
    o.enabled = bool(t.enabled, o.enabled);
    o.onLimit = oneOf(t.onLimit, ['auto', 'ask', 'off'] as const, o.onLimit);
    if (t.thresholdPercent === null) o.thresholdPercent = null;
    else if (t.thresholdPercent !== undefined) o.thresholdPercent = num(t.thresholdPercent, 1, 100, o.thresholdPercent ?? 90);
    o.countdownSec = num(t.countdownSec, 0, 600, o.countdownSec);
    o.freshnessMin = num(t.freshnessMin, 1, 7 * 24 * 60, o.freshnessMin);
    if (Array.isArray(t.order)) {
      const seen = new Set<string>();
      o.order = t.order.filter((x): x is string => typeof x === 'string' && x.length > 0 && !seen.has(x) && !!seen.add(x));
    }
    o.claudeMethod = oneOf(t.claudeMethod, ['claude_desktop', 'claude_cli'] as const, o.claudeMethod);
    o.cliPermissionMode = oneOf(t.cliPermissionMode, ['default', 'inherit', 'acceptEdits', 'auto', 'plan'] as const, o.cliPermissionMode);
    if (typeof t.continuePrompt === 'string' && t.continuePrompt.trim()) o.continuePrompt = t.continuePrompt.trim().slice(0, 2000);
  }
  // a continue text nobody wrote themselves is the default one, in the chosen language
  if (Object.values(DEFAULT_CONTINUE_PROMPTS).includes(out.transfer.continuePrompt)) out.transfer.continuePrompt = DEFAULT_CONTINUE_PROMPTS[out.language];
  return out;
}

/** Settings as loaded from disk: defaults, then whatever the file holds. `language` counts only until a language was saved. */
export function loadSettings(raw: unknown, language: Settings['language'] = 'en'): Settings {
  return mergeSettings(defaultSettings(language), raw);
}

export function accountEnabled(settings: Settings, accountId: string): boolean {
  return settings.accounts[accountId]?.enabled !== false;
}

/** Hidden accounts: not shown in peek / bar / move menu, never a source or a target of the rules. */
export function accountHidden(settings: Settings, accountId: string): boolean {
  return settings.accounts[accountId]?.hidden === true;
}

/** The user allowed moves to this account. Without that nothing is moved there, neither by the rules nor by hand. */
export function accountIsTarget(settings: Settings, accountId: string): boolean {
  return settings.accounts[accountId]?.target === true;
}

/** A user-given account name: trimmed, at most 60 chars, empty = null (the default name). */
export function cleanLabel(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, 60) : null;
}
