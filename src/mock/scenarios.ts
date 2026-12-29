// Mock AppState scenarios (invented demo data; development builds and tests only). Pure TS (erasable syntax, explicit .ts imports) so the
// same file runs in the renderer (browser / Electron) and under plain `node --test`.
import type { AccountState, AppState, Settings, TaskState, TransferInfo, UsageWindow } from '../shared/contract.ts';
import { DEFAULT_CONTINUE_PROMPT, defaultSettings as engineDefaultSettings } from '../engine/settings.ts';
import { CONTINUE_LIMITS, type ContinueRoute } from '../shared/autoContinue.ts';
import { BRAND } from '../shared/brand.ts';

export const SCENARIOS = ['normal', 'warn', 'exhausted', 'countdown', 'awaiting', 'noseat', 'loading', 'empty', 'pending', 'many', 'moving', 'handoffs', 'drafts', 'skipsent', 'looking', 'nocode', 'refused', 'unreadable', 'single', 'notallowed', 'told', 'reset', 'nocodex', 'newcompany', 'ownsettings', 'foldergone'] as const;
export type ScenarioName = (typeof SCENARIOS)[number];

export function isScenario(name: string | null | undefined): name is ScenarioName {
  return !!name && (SCENARIOS as readonly string[]).includes(name);
}

// Shots and tests use a frozen clock: Monday 2026-12-07 14:20 local time.
// (marked pure, so that a build without the mock drops this line too)
export const FROZEN_NOW = /* @__PURE__ */ (() => new Date(2026, 11, 7, 14, 20, 0).getTime())();

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const ACC_A = 'claude:aaaa1111';
export const ACC_B = 'claude:bbbb2222';
export const ACC_C = 'codex:cccc3333';
// accounts added in AI-Shift (scenario 'pending') and the extra accounts of scenario 'many'
export const ACC_PENDING_CLAUDE = 'claude:added-demo1';
export const ACC_PENDING_CODEX = 'codex:added-demo2';
export const ACC_D = 'claude:dddd4444';
export const ACC_E = 'claude:eeee5555';
export const ACC_F = 'codex:ffff6666';
// a ChatGPT account added in AI-Shift and connected (moves to it open in a Codex terminal)
export const ACC_G = 'codex:abab7777';

/** Engine defaults (one source of truth) with the mock accounts in the move order. */
export function mockSettings(): Settings {
  const s = engineDefaultSettings('he');
  s.transfer.order = [ACC_A, ACC_B, ACC_C];
  // the demo user allowed moves to every account; 'notallowed' and 'reset' show it before that
  for (const id of [ACC_A, ACC_B, ACC_C, ACC_D, ACC_E, ACC_F, ACC_G]) s.accounts[id] = { label: null, enabled: true, hidden: false, target: true };
  return s;
}

/** Next local weekday `dow` (0 = Sunday) at hh:mm strictly after `now`. */
function nextWeekday(now: number, dow: number, hh: number, mm: number): number {
  const d = new Date(now);
  d.setHours(hh, mm, 0, 0);
  let add = (dow - d.getDay() + 7) % 7;
  if (add === 0 && d.getTime() <= now) add = 7;
  d.setDate(d.getDate() + add);
  return d.getTime();
}

function win(id: string, kind: UsageWindow['kind'], minutes: number | null, used: number | null, resetsAt: number | null, model: string | null = null): UsageWindow {
  return { id, kind, model, windowMinutes: minutes, usedPercent: used, resetsAt, exhausted: used !== null && used >= 100 };
}

function task(id: string, accountId: string, title: string, cwd: string | null, lastActivityAt: number, status: TaskState['status'], extra: Partial<TaskState> = {}): TaskState {
  return {
    id,
    accountId,
    title,
    cwd,
    model: 'claude-fable-5-2',
    permissionMode: 'default',
    lastActivityAt,
    status,
    limit: null,
    transfer: null,
    ...extra,
  };
}

const ROOT = 'D:\\Projects';

function baseAccounts(now: number): AccountState[] {
  const weeklyA = nextWeekday(now, 3, 8, 0); // Wednesday 08:00
  const weeklyB = nextWeekday(now, 6, 18, 0); // Saturday 18:00
  const codexWeekly = now + 4 * DAY + 2 * HOUR;
  return [
    {
      id: ACC_A,
      provider: 'claude',
      label: 'Claude · ראשי',
      defaultLabel: 'Claude · ראשי',
      receiveMethod: 'claude_desktop',
      origin: 'detected',
      pending: false,
      removable: false,
      plan: 'Max 5x',
      health: 'ok',
      blockedUntil: null,
      usage: {
        windows: [
          win('five_hour', 'session', 300, 28, now + 1 * HOUR + 50 * MIN),
          win('seven_day', 'weekly', 10080, 57, weeklyA),
          win('seven_day_fable', 'weekly_model', 10080, 44, weeklyA, 'Fable'),
        ],
        source: 'cli_usage',
        dataAt: now - 4 * MIN,
        stale: false,
        note: null,
      },
      surfaces: [
        { kind: 'claude_desktop', ready: true, detail: null },
        { kind: 'claude_cli', ready: true, detail: '2.0.0' },
      ],
      seat: { connected: true, detail: null },
      disconnectable: true,
      tasks: [
        task('11111111-0000-4000-8000-0000000000a1', ACC_A, 'Weather widget: add a dark theme', `${ROOT}\\weather-widget`, now - 75 * 1000, 'running'),
        task('22222222-0000-4000-8000-0000000000a2', ACC_A, 'מחשבון משכנתא: תיקון עיגול הסכומים', `${ROOT}\\mortgage-calc`, now - 11 * MIN, 'idle'),
        task('33333333-0000-4000-8000-0000000000a3', ACC_A, 'Translate the museum guide to Spanish', `${ROOT}\\museum-guide`, now - 26 * MIN, 'idle'),
        task('44444444-0000-4000-8000-0000000000a4', ACC_A, 'מדריך טיולים: מפה אינטראקטיבית, סינון לפי אזור ושמירת מסלולים מועדפים לשימוש ללא חיבור', `${ROOT}\\trail-map`, now - 6 * HOUR, 'idle'),
      ],
    },
    {
      id: ACC_B,
      provider: 'claude',
      label: 'Claude · עבודה',
      defaultLabel: 'Claude · עבודה',
      receiveMethod: 'claude_desktop',
      origin: 'detected',
      pending: false,
      removable: false,
      plan: 'Pro',
      health: 'ok',
      blockedUntil: null,
      usage: {
        windows: [
          win('five_hour', 'session', 300, 9, now + 3 * HOUR + 35 * MIN),
          win('seven_day', 'weekly', 10080, 22, weeklyB),
        ],
        source: 'cli_usage',
        dataAt: now - 6 * MIN,
        stale: false,
        note: null,
      },
      surfaces: [
        { kind: 'claude_desktop', ready: true, detail: null },
        { kind: 'claude_cli', ready: true, detail: '2.0.0' },
      ],
      seat: { connected: true, detail: null },
      disconnectable: true,
      tasks: [
        task('55555555-0000-4000-8000-0000000000b1', ACC_B, 'יומן גינון: תזכורות השקיה לפי עונה', `${ROOT}\\garden-diary`, now - 18 * MIN, 'idle'),
        task('66666666-0000-4000-8000-0000000000b2', ACC_B, 'Chess clock: keyboard shortcuts', `${ROOT}\\chess-clock`, now - 2 * HOUR - 20 * MIN, 'idle'),
        task('88888888-0000-4000-8000-0000000000b3', ACC_B, 'Podcast player: remember the playback speed', `${ROOT}\\podcast-player`, now - 27 * HOUR, 'idle'),
      ],
    },
    {
      id: ACC_C,
      provider: 'codex',
      label: 'Codex',
      defaultLabel: 'Codex',
      receiveMethod: 'codex_brief',
      origin: 'detected',
      pending: false,
      removable: false,
      plan: 'Plus',
      health: 'ok',
      blockedUntil: null,
      usage: {
        windows: [
          win('codex:10080', 'weekly', 10080, 38, codexWeekly),
          win('codex_second:300', 'session', 300, 14, now + 2 * HOUR + 5 * MIN, 'GPT-5.3-Codex-Spark'),
          win('codex_second:10080', 'weekly_model', 10080, 31, codexWeekly, 'GPT-5.3-Codex-Spark'),
        ],
        source: 'app_server',
        dataAt: now - 1 * MIN,
        stale: false,
        note: null,
      },
      surfaces: [
        { kind: 'codex_app', ready: true, detail: '26.100.200.0' },
        { kind: 'codex_cli', ready: true, detail: '0.100.0' },
      ],
      seat: { connected: true, detail: null },
      disconnectable: true,
      tasks: [],
    },
  ];
}

/** An account added with account.add that nobody has signed in to yet. */
export function pendingAccount(id: string, provider: AccountState['provider'], label: string): AccountState {
  const note = provider === 'codex' ? 'account.pending_codex' : 'account.pending_claude';
  return {
    id,
    provider,
    label,
    defaultLabel: label,
    origin: 'added',
    pending: true,
    removable: true,
    receiveMethod: null,
    plan: null,
    health: 'unknown',
    blockedUntil: null,
    usage: { windows: [], source: 'none', dataAt: null, stale: false, note },
    surfaces: provider === 'codex' ? [{ kind: 'codex_cli', ready: false, detail: note }] : [{ kind: 'claude_desktop', ready: false, detail: note }],
    seat: { connected: false, detail: note },
    tasks: [],
  };
}

/** A connected account with simple numbers (scenario 'many', and the mock's "connected" step after account.add). */
export function liveAccount(id: string, provider: AccountState['provider'], label: string, now: number, used: number, extra: Partial<AccountState> = {}): AccountState {
  const weekly = now + 2 * DAY + 5 * HOUR;
  const windows =
    provider === 'codex'
      ? [win('codex:10080', 'weekly', 10080, used, weekly), win('codex:300', 'session', 300, Math.round(used / 3), now + 2 * HOUR)]
      : [win('five_hour', 'session', 300, Math.round(used / 2), now + 3 * HOUR + 10 * MIN), win('seven_day', 'weekly', 10080, used, weekly)];
  return {
    id,
    provider,
    label,
    defaultLabel: label,
    origin: 'detected',
    pending: false,
    removable: false,
    receiveMethod: provider === 'codex' ? 'codex_brief' : 'claude_desktop',
    plan: provider === 'codex' ? 'Plus' : 'Pro',
    health: used >= 100 ? 'exhausted' : used >= 75 ? 'warn' : 'ok',
    blockedUntil: null,
    usage: { windows, source: provider === 'codex' ? 'app_server' : 'cli_usage', dataAt: now - 2 * MIN, stale: false, note: null },
    surfaces:
      provider === 'codex'
        ? [{ kind: 'codex_app', ready: true, detail: '26.100.200.0' }, { kind: 'codex_cli', ready: true, detail: '0.100.0' }]
        : [{ kind: 'claude_desktop', ready: true, detail: null }, { kind: 'claude_cli', ready: true, detail: '2.0.0' }],
    seat: { connected: true, detail: null },
    tasks: [],
    ...extra,
  };
}

/**
 * The engine's derived fields, mirrored: `label` = the user's name (settings) when set,
 * else defaultLabel; a Claude account that can receive uses the current claudeMethod.
 */
export function applyLabels(accounts: AccountState[], settings: Settings): AccountState[] {
  return accounts.map((a) => {
    const label = settings.accounts[a.id]?.label || a.defaultLabel;
    const receiveMethod = a.provider === 'claude' && a.receiveMethod !== null ? settings.transfer.claudeMethod : a.receiveMethod;
    return label === a.label && receiveMethod === a.receiveMethod ? a : { ...a, label, receiveMethod };
  });
}

function transfer(now: number, t: TaskState, to: string, state: TransferInfo['state'], extra: Partial<TransferInfo> = {}): TransferInfo {
  return {
    id: `tr-${t.id.slice(0, 8)}`,
    taskId: t.id,
    fromAccountId: t.accountId,
    toAccountId: to,
    method: 'claude_desktop',
    state,
    trigger: 'limit',
    startsAt: null,
    updatedAt: now,
    detail: null,
    ...extra,
  };
}

function exhaustA(acc: AccountState, now: number): TaskState {
  const reset = acc.usage.windows.find((w) => w.id === 'seven_day')!.resetsAt!;
  acc.health = 'exhausted';
  acc.blockedUntil = reset;
  for (const w of acc.usage.windows) {
    if (w.id === 'seven_day') { w.usedPercent = 100; w.exhausted = true; }
    if (w.id === 'five_hour') w.usedPercent = 71;
    if (w.id === 'seven_day_fable') w.usedPercent = 88;
  }
  acc.usage.source = 'limit_event';
  acc.usage.dataAt = now - 3 * MIN;
  const t = acc.tasks[1];
  t.status = 'limit_stopped';
  t.lastActivityAt = now - 3 * MIN;
  t.limit = { message: "You've hit your weekly limit · resets Dec 9, 8am (UTC)", kind: 'seven_day', at: now - 3 * MIN, resetsAt: reset };
  return t;
}

function activity(now: number, accounts: AccountState[]): AppState['activity'] {
  const a = accounts.find((x) => x.id === ACC_A);
  const firstTask = a?.tasks[1]?.id ?? null;
  return [
    { id: 'ac-6', at: now - 3 * MIN, kind: 'limit', accountId: ACC_A, taskId: firstTask, text: 'limit', params: { task: 'מחשבון משכנתא: תיקון עיגול הסכומים', accountId: ACC_A } },
    { id: 'ac-5', at: now - 33 * MIN, kind: 'transfer', accountId: ACC_B, taskId: null, text: 'transfer_done', params: { task: 'Chess clock: keyboard shortcuts', toAccountId: ACC_B } },
    { id: 'ac-4', at: now - 3 * HOUR, kind: 'threshold', accountId: ACC_A, taskId: null, text: 'threshold', params: { accountId: ACC_A, windowId: 'five_hour', percent: 90 } },
    { id: 'ac-3', at: now - 6 * HOUR, kind: 'seat', accountId: ACC_C, taskId: null, text: 'seat_connect', params: { accountId: ACC_C } },
    { id: 'ac-2', at: now - 9 * HOUR, kind: 'transfer', accountId: ACC_A, taskId: null, text: 'transfer_cancelled', params: { task: 'Translate the museum guide to Spanish' } },
    { id: 'ac-1', at: now - 30 * HOUR, kind: 'start', accountId: null, taskId: null, text: 'start' },
  ];
}

export function buildScenario(name: ScenarioName, now: number): AppState {
  const settings = mockSettings();
  const none = name === 'empty' || name === 'looking' || name === 'nocode' || name === 'refused' || name === 'unreadable';
  const accounts = none ? [] : baseAccounts(now);
  let found: AppState['found'] = none ? { claude: 'missing', codex: 'missing' } : { claude: 'ok', codex: 'ok' };
  const transfers: TransferInfo[] = [];
  const notices: AppState['notices'] = [];
  const [A, B, C] = accounts;

  switch (name) {
    case 'normal':
    case 'empty':
      break;
    // no account to show, each for its own reason
    case 'looking':
      found = { claude: 'looking', codex: 'looking' };
      break;
    case 'nocode':
      found = { claude: 'no_code', codex: 'missing' };
      break;
    case 'refused':
      found = { claude: 'refused', codex: 'missing' };
      break;
    case 'unreadable':
      found = { claude: 'unreadable', codex: 'missing' };
      break;
    case 'nocodex':
      found = { claude: 'ok', codex: 'missing' };
      accounts.splice(2, 1);
      break;
    case 'single': {
      // one Claude account and no Codex: a usage monitor
      found = { claude: 'ok', codex: 'missing' };
      accounts.splice(1, 2);
      const t = exhaustA(A, now);
      notices.push({ id: `limit:${t.id}`, kind: 'limit', text: 'notice.limit_tell', taskId: t.id, at: now - 3 * MIN, params: { task: t.title, account: A.label, accountId: ACC_A, reset: A.blockedUntil ?? now } });
      break;
    }
    case 'told': {
      // the user chose to be told only
      settings.transfer.onLimit = 'off';
      const t = exhaustA(A, now);
      notices.push({ id: `limit:${t.id}`, kind: 'limit', text: 'notice.limit_tell', taskId: t.id, at: now - 3 * MIN, params: { task: t.title, account: A.label, accountId: ACC_A, reset: A.blockedUntil ?? now } });
      break;
    }
    case 'notallowed': {
      // Codex could take the conversation, but moves to it were never allowed
      settings.accounts = {};
      accounts.splice(1, 1);
      const t = exhaustA(A, now);
      notices.push({ id: `allow:${t.id}`, kind: 'limit', text: 'notice.limit_not_allowed', taskId: t.id, at: now - 3 * MIN, params: { task: t.title, account: A.label, accountId: ACC_A, to: C.label, toId: ACC_C, reset: A.blockedUntil ?? now } });
      break;
    }
    case 'reset': {
      settings.accounts = {};
      notices.push({ id: 'n-reset', kind: 'error', text: 'notice.settings_reset', taskId: null, at: now - 1 * MIN, params: { file: 'settings.json.bad' } });
      break;
    }
    case 'warn': {
      A.health = 'warn';
      A.seat.note = 'seat.auth_status_timeout';
      A.usage.windows[0].usedPercent = 91;
      A.usage.windows[1].usedPercent = 82;
      A.usage.windows[2].usedPercent = 77;
      C.health = 'warn';
      C.usage.windows[0].usedPercent = 76;
      B.usage.stale = true;
      B.usage.dataAt = now - 52 * MIN;
      B.usage.source = 'desktop_history';
      B.usage.note = 'usage.last_known';
      B.usage.windows = B.usage.windows.filter((w) => w.kind === 'weekly');
      notices.push({ id: 'n-thr', kind: 'threshold', text: 'notice.threshold', taskId: null, at: now - 1 * MIN, params: { accountId: ACC_A, account: A.label, windowId: 'five_hour', window: 'session', percent: 91, resetsAt: A.usage.windows[0].resetsAt ?? now } });
      break;
    }
    case 'exhausted': {
      // onLimit 'ask': the engine parks a 'pending' transfer and raises a 'limit' notice.
      const t = exhaustA(A, now);
      const tr = transfer(now, t, ACC_B, 'pending', { startsAt: null, updatedAt: now - 3 * MIN, detail: 'transfer.awaiting_confirm' });
      t.transfer = tr;
      transfers.push(tr);
      notices.push({ id: `ask:${tr.id}`, kind: 'limit', text: 'notice.limit', taskId: t.id, at: now - 3 * MIN, params: { task: t.title, account: A.label, to: B.label, transferId: tr.id } });
      break;
    }
    case 'countdown': {
      settings.transfer.onLimit = 'auto';
      const t = exhaustA(A, now);
      const tr = transfer(now, t, ACC_B, 'countdown', { startsAt: now + 14_000, updatedAt: now - 6_000, detail: 'transfer.countdown' });
      t.transfer = tr;
      transfers.push(tr);
      notices.push({ id: 'n-tr', kind: 'transfer', text: 'notice.transfer_countdown', taskId: t.id, at: now - 6_000, params: { task: t.title, account: A.label, to: B.label, startsAt: tr.startsAt ?? now } });
      break;
    }
    case 'foldergone': // 'awaiting', with a conversation whose folder is gone
    case 'awaiting': {
      const t = exhaustA(A, now);
      const tr = transfer(now, t, ACC_B, 'awaiting_user', { trigger: 'limit', updatedAt: now - 20_000, detail: 'transfer.awaiting_takeover', prompt: DEFAULT_CONTINUE_PROMPT });
      t.transfer = tr;
      transfers.push(tr);
      notices.push({ id: 'n-aw', kind: 'transfer', text: 'notice.transfer_awaiting', taskId: t.id, at: now - 20_000, params: { task: t.title, to: B.label, transferId: tr.id } });
      if (name === 'foldergone') Object.assign(tr, { detail: 'transfer.folder_gone', originFolder: 'D:\\פרויקטים\\demo-shop' });
      // An older finished move, so the panel shows the "moved" status too.
      const old = A.tasks[2];
      old.status = 'moved';
      const done = transfer(now, old, ACC_B, 'done', { id: 'tr-old', trigger: 'manual', updatedAt: now - 33 * MIN });
      old.transfer = done;
      transfers.push(done);
      break;
    }
    case 'noseat': {
      // no seats yet: both Claude accounts show the app's own weekly percent
      A.seat = { connected: false, detail: null };
      A.plan = null;
      A.health = 'ok';
      A.usage = {
        windows: [win('seven_day', 'weekly', 10080, 18, null)],
        source: 'desktop_history',
        dataAt: now - 2 * MIN,
        stale: false,
        note: 'usage.from_app',
      };
      A.surfaces = [
        { kind: 'claude_desktop', ready: true, detail: 'main' },
        { kind: 'claude_cli', ready: false, detail: 'surface.no_seat' },
      ];
      // B: a seat was signed in to the wrong account; the app's sample is old
      B.seat = { connected: false, detail: 'seat.wrong_account' };
      B.plan = null;
      B.health = 'ok';
      B.usage = {
        windows: [win('seven_day', 'weekly', 10080, 22, null)],
        source: 'desktop_history',
        dataAt: now - 4 * HOUR,
        stale: true,
        note: 'usage.from_app',
      };
      B.surfaces = [
        { kind: 'claude_desktop', ready: true, detail: null },
        { kind: 'claude_cli', ready: false, detail: 'surface.no_seat' },
      ];
      C.seat = { connected: false, detail: null };
      C.health = 'unknown';
      C.usage = {
        windows: [win('codex:10080', 'weekly', 10080, 80, null)],
        source: 'rollout',
        dataAt: now - 10 * DAY,
        stale: true,
        note: 'usage.needs_seat',
      };
      C.seat = { connected: false, detail: 'usage.needs_seat' };
      C.surfaces = [
        { kind: 'codex_app', ready: true, detail: null },
        { kind: 'codex_cli', ready: false, detail: 'usage.needs_seat' },
      ];
      notices.push({ id: 'n-err', kind: 'error', text: 'notice.action_failed', taskId: null, at: now - 2 * MIN, params: { action: 'seat.connect', error: 'surface.no_cli' } });
      break;
    }
    case 'pending': {
      // two accounts just added in AI-Shift, nobody signed in yet
      accounts.push(pendingAccount(ACC_PENDING_CLAUDE, 'claude', 'Claude 3'), pendingAccount(ACC_PENDING_CODEX, 'codex', 'Codex 2'));
      break;
    }
    case 'many': {
      // six accounts: the bar must still fit the monitor (compact chips, then a scrolling row)
      accounts.push(
        liveAccount(ACC_D, 'claude', 'Claude · צוות', now, 81, {
          tasks: [task('77777777-0000-4000-8000-0000000000d1', ACC_D, 'Recipe box: import from a photo', `${ROOT}\\recipe-box`, now - 5 * MIN, 'running')],
        }),
        liveAccount(ACC_E, 'claude', 'Claude · Personal', now, 23),
        liveAccount(ACC_F, 'codex', 'Codex · Work', now, 57, { origin: 'added', removable: true }),
      );
      settings.transfer.order = [ACC_A, ACC_B, ACC_D, ACC_E, ACC_C, ACC_F];
      break;
    }
    case 'moving': {
      // a running conversation (the move warning), targets that open in different places,
      // and a conversation already handed over to a terminal
      accounts.push(liveAccount(ACC_G, 'codex', 'Codex 2', now, 12, { origin: 'added', removable: true }));
      const old = A.tasks[2];
      old.status = 'moved';
      const done = transfer(now, old, ACC_B, 'done', { id: 'tr-term', method: 'claude_cli', trigger: 'manual', updatedAt: now - 6 * MIN, detail: 'transfer.opened_terminal' });
      old.transfer = done;
      transfers.push(done);
      break;
    }
    case 'handoffs': {
      // six desktop hand-overs from the second account to the main one, all waiting for the
      // user. Five are listed in the main account already (imported, idle), one is not opened yet.
      const titles = ['מעקב הרגלים: גרף שנתי', 'Crossword builder: print view', 'Guitar tuner: microphone input', 'ספריית שירים: חיפוש לפי מילים', 'Flash cards: spaced repetition', 'שעון עולמי: הוספת ערים'];
      B.health = 'exhausted';
      B.blockedUntil = B.usage.windows[1].resetsAt;
      B.usage.windows[1].usedPercent = 100;
      B.usage.windows[1].exhausted = true;
      titles.forEach((title, i) => {
        const id = `${(0x99990001 + i).toString(16)}-0000-4000-8000-0000000000c${i + 1}`;
        const src = task(id, ACC_B, title, `${ROOT}\\demo-${i + 1}`, now - (12 + i) * MIN, 'moved', { limit: { message: "You've hit your weekly limit", kind: 'weekly', at: now - (12 + i) * MIN, resetsAt: B.blockedUntil } });
        const tr = transfer(now, src, ACC_A, 'awaiting_user', { id: `tr-h${i + 1}`, updatedAt: now - (10 - i) * MIN, detail: 'transfer.awaiting_takeover', prompt: DEFAULT_CONTINUE_PROMPT });
        src.transfer = tr;
        B.tasks.push(src);
        transfers.push(tr);
        if (i < 5) A.tasks.push(task(id, ACC_A, title, `${ROOT}\\demo-${i + 1}`, now - (9 - i) * MIN, 'idle'));
        notices.push({ id: `awaiting:${tr.id}`, kind: 'transfer', text: 'notice.transfer_awaiting', taskId: id, at: tr.updatedAt, params: { task: title, accountId: ACC_B, to: A.label, transferId: tr.id } });
      });
      break;
    }
    case 'drafts': {
      // both Claude accounts are blocked; three conversations of the main account go to the Codex
      // app. The first is a prefilled draft that waits for the user (with a reminder), two are queued behind it.
      settings.transfer.onLimit = 'auto';
      const head = exhaustA(A, now);
      B.health = 'exhausted';
      B.blockedUntil = B.usage.windows[1].resetsAt;
      B.usage.windows[1].usedPercent = 100;
      B.usage.windows[1].exhausted = true;
      head.status = 'moved';
      const prompt = 'קודם יש לקרוא את קובץ הסיכום: D:\\Home\\demo\\AppData\\Local\\AI-Shift-Test\\handoffs\\20261207-140500-22222222.md';
      const htr = transfer(now, head, ACC_C, 'awaiting_user', { id: 'tr-draft', method: 'codex_brief', updatedAt: now - 15 * MIN, detail: 'handoff.codex_prefilled', prompt, draft: { behind: 2, auto: true } });
      head.transfer = htr;
      transfers.push(htr);
      notices.push({ id: `awaiting:${htr.id}`, kind: 'transfer', text: 'notice.transfer_awaiting', taskId: head.id, at: now - 15 * MIN, params: { task: head.title, accountId: ACC_A, to: C.label, transferId: htr.id } });
      notices.push({ id: `remind:${htr.id}`, kind: 'transfer', text: 'notice.draft_reminder', taskId: head.id, at: now - 10 * MIN, params: { task: head.title, accountId: ACC_A, to: C.label, transferId: htr.id, n: 2 } });
      [A.tasks[2], A.tasks[3]].forEach((t, i) => {
        t.status = 'limit_stopped';
        t.lastActivityAt = now - (11 - i) * MIN;
        t.limit = { message: "You've hit your weekly limit", kind: 'seven_day', at: now - (11 - i) * MIN, resetsAt: A.blockedUntil };
        const q = transfer(now, t, ACC_C, 'countdown', { id: `tr-q${i + 1}`, method: 'codex_brief', startsAt: now - (10 - i) * MIN, updatedAt: now - (10 - i) * MIN, detail: 'transfer.codex_queued' });
        t.transfer = q;
        transfers.push(q);
        notices.push({ id: `transfer:${q.id}`, kind: 'transfer', text: 'notice.transfer_countdown', taskId: t.id, at: q.updatedAt, params: { task: t.title, account: A.label, accountId: ACC_A, to: C.label, startsAt: q.startsAt ?? now, transferId: q.id } });
      });
      break;
    }
    case 'skipsent': {
      // a skipped Codex draft that AI-Shift then saw sent (done / draft_sent); a limit stop that a fresh
      // /usage reading superseded (the plan was renewed); a Codex Work thread without a local transcript
      // (its copy button is disabled)
      const sent = A.tasks[3];
      sent.status = 'moved';
      sent.lastActivityAt = now - 50 * MIN;
      const prompt = 'השיחה הזו הועברה לכאן מ-Claude. יש לקרוא את קובץ הסיכום D:\\Home\\demo\\AppData\\Local\\AI-Shift-Test\\handoffs\\20261207-133000-44444444.md';
      const str = transfer(now, sent, ACC_C, 'done', { id: 'tr-skipsent', method: 'codex_brief', trigger: 'manual', updatedAt: now - 30 * MIN, detail: 'transfer.draft_sent', prompt });
      sent.transfer = str;
      transfers.push(str);
      const lifted = A.tasks[2];
      lifted.status = 'limit_stopped';
      lifted.lastActivityAt = now - 9 * MIN;
      lifted.limit = { message: "You've hit your session limit · resets 7pm (UTC)", kind: 'session', at: now - 9 * MIN, resetsAt: now + 4 * HOUR, supersededAt: now - 4 * MIN };
      C.tasks.push(
        task('019b0000-0000-7000-8000-0000000000e1', ACC_C, 'ממיר יחידות: מצב לא מקוון', `${ROOT}\\unit-converter`, now - 65 * MIN, 'idle', { model: 'gpt-5.3-codex' }),
        task('019b0000-0000-7000-8000-0000000000e2', ACC_C, 'Work: תכנון מסלול אופניים', null, now - 4 * HOUR, 'idle', { model: null, transferable: false, note: 'codex.work_open_only' }),
      );
      break;
    }
    case 'newcompany': {
      // the first move to another company asks: what goes over, and to whom; behind it a move that waits until its
      // conversation has stopped
      const t = exhaustA(A, now);
      B.health = 'exhausted';
      B.blockedUntil = B.usage.windows[1].resetsAt;
      B.usage.windows[1].usedPercent = 100;
      B.usage.windows[1].exhausted = true;
      const tr = transfer(now, t, ACC_C, 'pending', { id: 'tr-consent', method: 'codex_brief', detail: 'transfer.consent' });
      t.transfer = tr;
      const w = A.tasks[2];
      const wtr = transfer(now, w, ACC_C, 'countdown', { id: 'tr-finishing', method: 'codex_brief', trigger: 'manual', startsAt: now, detail: 'transfer.task_finishing' });
      w.transfer = wtr;
      transfers.push(tr, wtr);
      notices.push({ id: `consent-1:${tr.id}`, kind: 'transfer', text: 'notice.consent_limit', taskId: t.id, at: now - 1 * MIN, params: { task: t.title, account: A.label, accountId: ACC_A, to: C.label, transferId: tr.id, company: 'OpenAI', consent: 'codex' } });
      break;
    }
    case 'ownsettings': {
      // the settings of two accounts are not the main ones any more: one asks, the other keeps its own by choice
      A.seatSettings = { state: 'own', files: ['settings.json'] };
      B.seatSettings = { state: 'behind', files: ['settings.json', 'CLAUDE.md'] };
      B.surfaces = B.surfaces.map((x) => (x.kind === 'claude_cli' ? { ...x, detail: 'surface.cli_settings_choice' } : x));
      notices.push({ id: `seat-settings:${ACC_B}:1`, kind: 'error', text: 'notice.seat_settings_behind', taskId: null, at: now - 2 * MIN, params: { accountId: ACC_B, account: B.label, files: 'settings.json, CLAUDE.md' } });
      break;
    }
    case 'loading': {
      // first seconds after start: the main account waits for its first /usage run
      A.usage = { windows: [], source: 'none', dataAt: null, stale: false, note: 'usage.loading' };
      A.health = 'unknown';
      C.usage = { windows: [win('codex:10080', 'weekly', 10080, null, null)], source: 'rollout', dataAt: now - 9 * DAY, stale: true, note: 'usage.last_known' };
      C.health = 'unknown';
      C.surfaces = [
        { kind: 'codex_app', ready: true, detail: null },
        { kind: 'codex_cli', ready: true, detail: null },
      ];
      C.seat = { connected: true, detail: 'codex.server_unreachable' };
      break;
    }
  }

  const acts = none ? [] : activity(now, accounts);
  if (name === 'foldergone') {
    const tr = transfers[0];
    acts.unshift({ id: 'ac-folder', at: tr.updatedAt, kind: 'transfer', accountId: ACC_B, taskId: tr.taskId, text: 'activity.transfer_folder_gone', params: { task: A.tasks.find((x) => x.id === tr.taskId)!.title, to: B.label, folder: tr.originFolder! } });
  }
  if (name === 'skipsent') {
    // the skip, then the send AI-Shift saw anyway
    const tk = A.tasks[3];
    acts.splice(1, 0, // newest first: after the limit stop of 3 min ago
      { id: 'ac-r16-2', at: now - 30 * MIN, kind: 'transfer', accountId: ACC_C, taskId: tk.id, text: 'activity.draft_sent', params: { task: tk.title, to: C.label } },
      { id: 'ac-r16-1', at: now - 31 * MIN, kind: 'transfer', accountId: ACC_C, taskId: tk.id, text: 'activity.draft_skipped', params: { task: tk.title, to: C.label } },
    );
  }
  return { now, accounts: applyLabels(accounts, settings), transfers, activity: acts, settings, notices, found };
}

/**
 * The same state in a build that offers the automatic continue (src/shared/autoContinue.ts). It is switched on, but
 * not in 'noseat'. What waits after a limit did not start by itself: two are tried again, one never is.
 */
export function offerContinue(state: AppState, name: ScenarioName, route: ContinueRoute): AppState {
  const on = name !== 'noseat';
  const waiting = state.transfers.filter((tr) => tr.state === 'awaiting_user' && tr.method === 'claude_desktop' && tr.trigger === 'limit' && !tr.draft);
  if (on) waiting.forEach((tr, i) => Object.assign(tr, {
    canStart: i !== 2,
    ...(i < 2 ? { notStarted: 'silent', retry: { until: tr.updatedAt + CONTINUE_LIMITS.retryWindowMs, nextAt: state.now + (3 + i) * MIN, attempts: 1 - i } } : i === 2 ? { notStarted: 'mode' } : {}),
  } satisfies Partial<TransferInfo>));
  return {
    ...state,
    autoContinue: {
      route, on, paused: null, problem: null, failed: null,
      place: route === 'P' ? `D:\\Home\\demo\\.claude\\skills\\${BRAND.continuePlugin}` : 'D:\\Home\\demo\\.claude\\settings.json',
      claudeVersion: null, today: on ? 2 : 0, allowBypass: false, busy: false, left: [],
    },
  };
}
