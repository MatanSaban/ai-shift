// Builders for synthetic accounts / tasks used by the core tests, and an engine whose accounts may all receive moves.
import fs from 'node:fs';
import path from 'node:path';
import type { AccountState, Engine, Settings, Surface, TaskState, UsageWindow } from '../../../src/shared/contract.ts';
import { createEngine as createRealEngine, type EngineOptions } from '../../../src/engine/index.ts';

const IDS = ['aaaa', 'bbbb', 'cccc', 'dddd', 'eeee', 'hhhh', 'xxxx', 'zzzz', 'main', 'a', 'b', 'c', 'x'].flatMap((n) => [`claude:${n}`, `codex:${n}`]);

/** The settings of a user who allowed moves to every account of these tests (the permission itself: targets.test.ts). */
export const allTargets: Settings['accounts'] = Object.fromEntries(IDS.map((id) => [id, { label: null, enabled: true, hidden: false, target: true }]));

/** The engine on a data folder with `allTargets`, for a user who agreed to moves to both companies (the question: consent.test.ts) and, unless the test says otherwise, in Hebrew. */
export function createEngine(opts: EngineOptions): Engine {
  const file = path.join(opts.dataDir, 'settings.json');
  const own = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const accounts: Record<string, unknown> = { ...allTargets };
  for (const [id, v] of Object.entries(own.accounts ?? {})) accounts[id] = { ...allTargets[id], ...(v as object) };
  fs.mkdirSync(opts.dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...own, accounts }));
  const stateFile = path.join(opts.dataDir, 'engine-state.json');
  const stored = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { version: 1 };
  fs.writeFileSync(stateFile, JSON.stringify({ agreed: { claude: 1, codex: 1 }, ...stored }));
  return createRealEngine({ language: 'he', ...opts });
}

export function task(id: string, accountId: string, o: Partial<TaskState> = {}): TaskState {
  return {
    id,
    accountId,
    title: `Task ${id}`,
    cwd: 'C:\\work\\demo',
    model: 'test-model',
    permissionMode: 'acceptEdits',
    lastActivityAt: 0,
    status: 'idle',
    limit: null,
    transfer: null,
    ...o,
  };
}

export function stopped(id: string, accountId: string, at: number, resetsAt: number | null = null): TaskState {
  return task(id, accountId, {
    status: 'limit_stopped',
    lastActivityAt: at,
    limit: { message: "You've hit your weekly limit · resets Dec 9, 8am (Asia/Jerusalem)", kind: 'weekly', at, resetsAt },
  });
}

export function win(id: string, used: number | null, o: Partial<UsageWindow> = {}): UsageWindow {
  return { id, kind: 'weekly', model: null, windowMinutes: 10080, usedPercent: used, resetsAt: null, exhausted: false, ...o };
}

export function claudeSurfaces(desktop = true, cli = true): Surface[] {
  return [
    { kind: 'claude_desktop', ready: desktop, detail: null },
    { kind: 'claude_cli', ready: cli, detail: null },
  ];
}

export function account(id: string, o: Partial<AccountState> = {}): AccountState {
  return {
    id,
    provider: id.startsWith('codex') ? 'codex' : 'claude',
    label: o.label ?? id,
    defaultLabel: o.label ?? id,
    origin: 'detected',
    pending: false,
    removable: false,
    receiveMethod: null,
    plan: null,
    health: 'ok',
    blockedUntil: null,
    usage: { windows: [win('seven_day', 20)], source: 'cli_usage', dataAt: 0, stale: false, note: null },
    surfaces: id.startsWith('codex') ? [{ kind: 'codex_app', ready: true, detail: null }] : claudeSurfaces(),
    seat: { connected: true, detail: null },
    tasks: [],
    ...o,
  };
}
