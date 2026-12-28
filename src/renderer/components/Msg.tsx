// Engine text: an i18n key (contract) whose values come in `params`; plain text
// that is not a known key is shown as is. Keys are looked up as `<key>_text`
// (when params exist), then as given, then under `activity.<key>`.
import type { AppState, UsageWindow } from '../../shared/contract.ts';
import { useApp } from '../ctx.ts';
import { accountLabel, findTask, resetText } from '../format.ts';
import { hasKey, type Key, type T } from '../i18n.ts';
import { Bdi, Rich } from './primitives.tsx';

type Params = Record<string, string | number>;

export function resolveKey(text: string, hasParams: boolean): Key | null {
  if (hasParams && hasKey(`${text}_text`)) return `${text}_text` as Key;
  if (hasKey(text)) return text;
  if (hasKey(`activity.${text}`)) return `activity.${text}` as Key;
  return null;
}

function windowPhrase(t: T, kind: string | undefined, w: UsageWindow | undefined, model: string | undefined): string {
  const k = kind ?? w?.kind;
  const m = model ?? w?.model ?? '';
  if (k === 'weekly') return t('win.weekly');
  if (k === 'weekly_model') return t('win.weekly_model', { model: m });
  if (k === 'session') return t('win.session', { h: w?.windowMinutes ? Math.round(w.windowMinutes / 60) : 5 });
  return t('win.other');
}

const KEYISH = (t: T, v: string | number | undefined): string | number | undefined => (typeof v === 'string' && hasKey(v) ? t(v) : v);

/** Turns raw params (ids, epoch ms, keys) into display values. */
export function displayParams(t: T, state: AppState, now: number, raw: Params): Params {
  const p: Params = { ...raw };
  const acc = typeof raw.accountId === 'string' ? raw.accountId : null;
  if (acc) p.account = accountLabel(state, acc); // settings label override wins over the engine's label
  if (typeof raw.toAccountId === 'string') p.to = accountLabel(state, raw.toAccountId);
  if (typeof raw.taskId === 'string' && p.task === undefined) p.task = findTask(state, raw.taskId, raw.accountId)?.title ?? '';
  const w = acc && typeof raw.windowId === 'string' ? state.accounts.find((a) => a.id === acc)?.usage.windows.find((x) => x.id === raw.windowId) : undefined;
  if (raw.window !== undefined || raw.windowId !== undefined) p.window = windowPhrase(t, typeof raw.window === 'string' ? raw.window : undefined, w, typeof raw.model === 'string' ? raw.model : undefined);
  for (const k of ['reset', 'resetsAt', 'startsAt']) {
    const v = raw[k];
    if (typeof v === 'number' && v > 1e11) p[k] = resetText(t, v, now);
  }
  if (p.reset === undefined) p.reset = t('reset.unknown');
  if (typeof raw.percent === 'number') p.percent = Math.round(raw.percent);
  p.detail = KEYISH(t, raw.detail) ?? '';
  p.error = KEYISH(t, raw.error) ?? '';
  if (typeof raw.action === 'string') p.action = hasKey(`action.${raw.action}`) ? t(`action.${raw.action}` as Key) : raw.action;
  if (typeof raw.provider === 'string') p.provider = hasKey(`provider.${raw.provider}`) ? t(`provider.${raw.provider}` as Key) : raw.provider;
  p.codeText = raw.code !== undefined && raw.code !== null && raw.code !== '' ? t('code.exit', { code: raw.code }) : '';
  return p;
}

/** Translated template with unresolved placeholders removed. */
export function fillTemplate(t: T, key: Key, p: Params): string {
  return t(key, p).replace(/\{[a-zA-Z]+\}/g, '');
}

export function Msg({ text, params }: { text: string; params?: Params }) {
  const { t, state, now } = useApp();
  const has = !!params && Object.keys(params).length > 0;
  const key = resolveKey(text, has);
  if (!key) return <Bdi>{text}</Bdi>;
  const p = displayParams(t, state, now, params ?? {});
  return <Rich text={(x) => t(key, x).replace(/\{[a-zA-Z]+\}/g, '')} params={p} />;
}
