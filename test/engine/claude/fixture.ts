// Synthetic Claude machine for tests: two desktop profiles (the second
// one at the MSIX-redirected location), session records, plan-usage history, a ~/.claude with a
// transcript, bundled CLIs and a fake probe runner. Every id, title and path here is invented.
import fs from 'node:fs';
import path from 'node:path';
import type { ProbeResult, ProbeRunner } from '../../../src/engine/claude/probe.ts';
import { VENDORS, type ProgramTrust } from '../../../src/engine/trust.ts';
import { isInside } from '../../../src/engine/util.ts';

export const ACC_A = 'aaaaaaaa-1111-4111-8111-000000000001';
export const ORG_A = 'a0a0a0a0-2222-4222-8222-000000000001';
export const ACC_B = 'bbbbbbbb-1111-4111-8111-000000000002';
export const ORG_B = 'b0b0b0b0-2222-4222-8222-000000000002';
export const TASK_STOPPED = '11111111-aaaa-4aaa-8aaa-000000000001';
export const TASK_RUNNING = '22222222-aaaa-4aaa-8aaa-000000000002';
export const TASK_IDLE = '33333333-aaaa-4aaa-8aaa-000000000003';
export const TASK_B = '44444444-bbbb-4bbb-8bbb-000000000004';

export interface ClaudeFixture {
  root: string;
  env: Record<string, string>;
  localAppData: string;
  home: string;
  homeClaudeDir: string;
  mainProfile: string;
  secondProfile: string;
  desktopExe: string;
  cwd: string;
  transcript: string;
  probe: ProbeRunner;
  /** stands for the publisher check: every program inside the fixture is the vendor's, nothing outside it */
  trust: ProgramTrust;
  probeCalls: Array<{ file: string; args: string[]; configDir: string | null }>;
  /** text = the whole /usage result text; plan = the `rate_limits` a newer Claude Code gives directly (without it: an older one, that knows only /usage) */
  usageOverride: { week?: number; text?: string; plan?: Record<string, unknown> };
}

/** Is this the short request for the limits of the plan (planUsage.ts)? */
export const isPlanRequest = (args: string[]): boolean => args.includes('--input-format');

/** What Claude Code 2.1.357 says to a request that it does not know. */
export const OLD_CLI: ProbeResult = { code: 0, stdout: '{"type":"control_response","response":{"subtype":"error","request_id":"usage","error":"Unsupported control request subtype: get_usage","error_code":"unsupported_request"}}\n', stderr: '', timedOut: false };

/** Its answer to the short request, in the form of 2.1.357. */
export function planAnswer(rateLimits: unknown, body: Record<string, unknown> = {}): ProbeResult {
  const session = { total_cost_usd: 0, total_api_duration_ms: 0, total_duration_ms: 687, total_lines_added: 0, total_lines_removed: 0, model_usage: {} };
  return { code: 0, stdout: `${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'usage', response: { session, subscription_type: 'max', rate_limits_available: true, rate_limits: rateLimits, behaviors: null, ...body } } })}\n`, stderr: '', timedOut: false };
}

/** Is this probed program the `reg query` for the claude: link handler? (it runs by its full path) */
export const isReg = (file: string): boolean => /[\\/]system32[\\/]reg\.exe$/i.test(file);

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function session(o: Record<string, unknown>): string {
  return JSON.stringify({
    recordKind: 'ccd',
    isArchived: false,
    model: 'claude-test-model',
    effort: 'high',
    permissionMode: 'acceptEdits',
    remoteMcpServersConfig: [],
    ...o,
  });
}

export function encodeCwd(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/** Build the fixture under `root` relative to `now`. `stoppedAgoMs` = age of the limit stop. */
export function buildClaudeFixture(root: string, now: number, stoppedAgoMs = 2 * 60_000): ClaudeFixture {
  const lad = path.join(root, 'Local');
  const home = path.join(root, 'home');
  const homeClaudeDir = path.join(home, '.claude');
  const mainProfile = path.join(lad, 'Claude-Data', 'claude_testpub');
  const secondProfile = path.join(lad, 'Packages', 'Claude_testpub', 'LocalCache', 'Local', 'ClaudeProfile-Second');
  const cwd = path.join(root, 'work', 'demo-app');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.join(lad, 'ClaudeProfile-Second'), { recursive: true }); // the empty unvirtualized folder

  const sA = path.join(mainProfile, 'claude-code-sessions', ACC_A, ORG_A);
  const stopAt = now - stoppedAgoMs;
  write(path.join(sA, `local_${TASK_STOPPED}.json`), session({
    sessionId: `local_${TASK_STOPPED}`,
    cliSessionId: TASK_STOPPED,
    title: 'Demo task that hit the weekly limit',
    cwd,
    createdAt: now - 3 * 3600_000,
    lastActivityAt: stopAt + 900,
    lastTurnEdgeAt: stopAt,
    latestUserFrameAt: stopAt - 600_000,
    error: "You've hit your weekly limit · resets Dec 9, 8am (Asia/Jerusalem)",
    errorAt: stopAt,
  }));
  write(path.join(sA, `local_${TASK_RUNNING}.json`), session({
    sessionId: `local_${TASK_RUNNING}`,
    cliSessionId: TASK_RUNNING,
    title: 'Demo task in the middle of a turn',
    cwd,
    createdAt: now - 3600_000,
    lastActivityAt: now - 5_000,
    turnOpenAt: now - 60_000,
    lastTurnEdgeAt: now - 60_000,
  }));
  write(path.join(sA, `local_${TASK_IDLE}.json`), session({
    sessionId: `local_${TASK_IDLE}`,
    cliSessionId: TASK_IDLE,
    title: 'Demo idle task',
    cwd,
    createdAt: now - 2 * 24 * 3600_000,
    lastActivityAt: now - 24 * 3600_000,
    error: 'API Error: Overloaded',
    errorAt: now - 24 * 3600_000,
  }));
  write(path.join(sA, 'local_99999999-aaaa-4aaa-8aaa-000000000009.json'), session({
    sessionId: 'local_99999999-aaaa-4aaa-8aaa-000000000009',
    cliSessionId: '99999999-aaaa-4aaa-8aaa-000000000009',
    title: 'Archived demo',
    cwd,
    isArchived: true,
    createdAt: now - 3600_000,
    lastActivityAt: now - 3600_000,
  }));
  write(path.join(sA, 'scheduled-tasks.json'), '[]');
  write(path.join(mainProfile, 'plan-usage-history.json'), JSON.stringify({
    version: 2,
    samples: [
      { t: now - 3 * 3600_000, org: ORG_A, u: { sd: 60 } },
      { t: now - 10 * 60_000, org: ORG_A, u: { sd: 72 } },
      { t: now - 20 * 60_000, org: ORG_B, u: { sd: 99 } },
    ],
  }));

  const sB = path.join(secondProfile, 'claude-code-sessions', ACC_B, ORG_B);
  write(path.join(sB, `local_${TASK_B}.json`), session({
    sessionId: `local_${TASK_B}`,
    cliSessionId: TASK_B,
    title: 'Second account demo task',
    cwd,
    createdAt: now - 3600_000,
    lastActivityAt: now - 30 * 60_000,
    lastTurnEdgeAt: now - 30 * 60_000,
  }));
  // an old folder of account A inside the second profile (the profile was signed in to A before)
  write(path.join(secondProfile, 'claude-code-sessions', ACC_A, ORG_A, 'local_55555555-aaaa-4aaa-8aaa-000000000005.json'), session({
    sessionId: 'local_55555555-aaaa-4aaa-8aaa-000000000005',
    cliSessionId: '55555555-aaaa-4aaa-8aaa-000000000005',
    title: 'Old demo',
    cwd,
    createdAt: now - 40 * 24 * 3600_000,
    lastActivityAt: now - 40 * 24 * 3600_000,
  }));
  const oldFile = path.join(secondProfile, 'claude-code-sessions', ACC_A, ORG_A, 'local_55555555-aaaa-4aaa-8aaa-000000000005.json');
  const oldT = new Date(now - 40 * 24 * 3600_000);
  fs.utimesSync(oldFile, oldT, oldT);
  write(path.join(secondProfile, 'plan-usage-history.json'), JSON.stringify({ version: 2, samples: [{ t: now - 5 * 60_000, org: ORG_B, u: { sd: 25 } }] }));

  // bundled CLIs
  write(path.join(mainProfile, 'claude-code', '2.1.400', 'aaaa1111', 'claude.exe'), '');
  write(path.join(secondProfile, 'claude-code', '2.1.399', 'bbbb2222', 'claude.exe'), '');

  // desktop exe (stands for the WindowsApps one)
  const desktopExe = path.join(root, 'WindowsApps', `Claude_9.9.9.0_x64__${VENDORS.claude.publisherId}`, 'app', 'claude.exe');
  write(desktopExe, '');

  // ~/.claude
  write(path.join(homeClaudeDir, 'settings.json'), '{"theme":"dark"}');
  write(path.join(homeClaudeDir, 'CLAUDE.md'), '# demo rules\n');
  write(path.join(homeClaudeDir, '.credentials.json'), '{"never":"read"}');
  for (const d of ['agents', 'skills', 'hooks', 'commands', 'plugins']) fs.mkdirSync(path.join(homeClaudeDir, d), { recursive: true });
  fs.mkdirSync(path.join(homeClaudeDir, 'sessions'), { recursive: true });
  const transcript = path.join(homeClaudeDir, 'projects', encodeCwd(cwd), `${TASK_STOPPED}.jsonl`);
  const resetsSec = Math.floor((now + 2 * 24 * 3600_000) / 1000);
  const t = (ms: number) => new Date(stopAt - ms).toISOString();
  write(transcript, [
    JSON.stringify({ type: 'user', timestamp: t(3_000_000), cwd, gitBranch: 'feature/demo', uuid: 'u1', message: { role: 'user', content: 'Build the demo widget and add tests for it.' } }),
    JSON.stringify({ type: 'assistant', timestamp: t(2_900_000), uuid: 'a1', message: { model: 'claude-test-model', content: [{ type: 'text', text: 'Starting with the widget skeleton.' }, { type: 'tool_use', id: 'tu1', name: 'Write', input: { file_path: path.join(cwd, 'widget.ts'), content: 'x' } }] } }),
    JSON.stringify({ type: 'user', timestamp: t(2_800_000), uuid: 'u2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } }),
    JSON.stringify({ type: 'assistant', timestamp: t(2_700_000), uuid: 'a2', message: { model: 'claude-test-model', content: [{ type: 'tool_use', id: 'tu2', name: 'TodoWrite', input: { todos: [{ content: 'Widget skeleton', status: 'completed' }, { content: 'Unit tests', status: 'in_progress' }, { content: 'Docs', status: 'pending' }] } }] } }),
    JSON.stringify({ type: 'user', timestamp: t(2_000_000), uuid: 'u3', message: { role: 'user', content: 'Also make the tests cover the empty state, please.' } }),
    JSON.stringify({ type: 'assistant', timestamp: t(1_900_000), uuid: 'a3', isSidechain: true, message: { model: 'claude-test-model', content: [{ type: 'text', text: 'SIDECHAIN TEXT MUST NOT APPEAR' }] } }),
    JSON.stringify({ type: 'assistant', timestamp: t(1_000_000), uuid: 'a4', message: { model: 'claude-test-model', content: [{ type: 'text', text: 'Writing the empty-state test now.' }, { type: 'tool_use', id: 'tu3', name: 'Edit', input: { file_path: path.join(cwd, 'widget.test.ts'), old_string: 'a', new_string: 'b' } }, { type: 'tool_use', id: 'tu4', name: 'Bash', input: { command: 'node --test widget.test.ts' } }] } }),
    JSON.stringify({ type: 'assistant', timestamp: new Date(stopAt).toISOString(), uuid: 'a5', isApiErrorMessage: true, error: 'rate_limit', apiErrorStatus: 429, message: { model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: "You've hit your weekly limit · resets Dec 9, 8am (Asia/Jerusalem)" }] }, quotaLimits: { status: 'rejected', resetsAt: resetsSec, rateLimitType: 'seven_day' } }),
    JSON.stringify({ type: 'last-prompt', lastPrompt: 'Also make the tests cover the empty state, please.' }),
  ].join('\n') + '\n');

  const probeCalls: ClaudeFixture['probeCalls'] = [];
  const usageOverride: ClaudeFixture['usageOverride'] = {};
  const probe: ProbeRunner = async (file, args, opts) => {
    const configDir = opts.env.CLAUDE_CONFIG_DIR ?? null;
    probeCalls.push({ file, args, configDir });
    if (args[0] === '--version') return { code: 0, stdout: '2.1.100 (Claude Code)\n', stderr: '', timedOut: false };
    if (isReg(file)) {
      return { code: 0, stdout: `\r\nHKEY_CURRENT_USER\\Software\\Classes\\claude\\shell\\open\\command\r\n    (Default)    REG_SZ    "${desktopExe}" -- "%1"\r\n`, stderr: '', timedOut: false };
    }
    const seatOrg = configDir && fs.existsSync(path.join(configDir, 'signed-in.marker')) ? fs.readFileSync(path.join(configDir, 'signed-in.marker'), 'utf8').trim() : null;
    if (args.slice(-3).join(' ') === 'auth status --json') { // behind the setting that every run carries
      // the default ~/.claude (no CLAUDE_CONFIG_DIR) answers with an identity that may not match the numbers
      if (!configDir) return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'someone@example.invalid', orgId: ORG_A, orgName: 'Demo', subscriptionType: 'max', planTier: 'max_20x' }), stderr: '', timedOut: false };
      if (seatOrg) {
        return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'other@example.invalid', orgId: seatOrg, orgName: 'Demo', subscriptionType: 'max', planTier: seatOrg === ORG_A ? 'max_20x' : 'max_5x' }), stderr: '', timedOut: false };
      }
      return { code: 1, stdout: JSON.stringify({ loggedIn: false }), stderr: '', timedOut: false };
    }
    if (isPlanRequest(args)) return usageOverride.plan ? planAnswer(usageOverride.plan) : OLD_CLI;
    if (args[0] === '-p' && args[1] === '/usage') {
      // per-org numbers close to the fixture's app history (A 72 %, B 25 %); USAGE_OVERRIDE forces a value
      const week = usageOverride.week ?? (seatOrg === ORG_B ? 28 : 70);
      const sess = seatOrg === ORG_B ? 5 : 12;
      const fable = seatOrg === ORG_B ? 30 : 40;
      return {
        code: 0,
        stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, total_cost_usd: 0, local_command: 'usage', result: usageOverride.text ?? `You are currently using your subscription\n\nCurrent session: ${sess}% used · resets 3:45pm (Asia/Jerusalem)\nCurrent week (all models): ${week}% used · resets Dec 9, 8am (Asia/Jerusalem)\nCurrent week (Fable): ${fable}% used · resets Dec 9, 7:30am (Asia/Jerusalem)\n` }),
        stderr: '',
        timedOut: false,
      };
    }
    return { code: 1, stdout: '', stderr: 'unexpected probe', timedOut: false };
  };

  return {
    root,
    env: { LOCALAPPDATA: lad, USERPROFILE: home, PATH: '' },
    localAppData: lad,
    home,
    homeClaudeDir,
    mainProfile,
    secondProfile,
    desktopExe,
    cwd,
    transcript,
    probe,
    trust: async (file) => isInside(file, root),
    probeCalls,
    usageOverride,
  };
}

/** Mark a seat dir as signed in; the fake `auth status` in that dir then reports `org` (default: org B). */
export function signInSeat(seatDir: string, org: string = ORG_B): void {
  fs.mkdirSync(seatDir, { recursive: true });
  fs.writeFileSync(path.join(seatDir, 'signed-in.marker'), org);
}
