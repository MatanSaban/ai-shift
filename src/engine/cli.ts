// Inspection CLI for development (plain Node 24, no build step):
//   node src/engine/cli.ts snapshot [--live] [--data-dir <dir>] [--wait <sec>]
//       The real engine on the real sources, which it only reads, with a launcher that only records: no window
//       opens. A program has to pass the same check as in the app (trust.ts). Prints AppState as JSON with
//       task titles cut to 24 characters and paths reduced to their last folder name.
//       Default (--no-live): cli_usage shows the last persisted snapshot only, no `/usage` run.
//       --live also runs the plan-usage probe (`claude -p /usage`, ~30 s, no model request).
//       Default data dir: a fresh temp folder seeded with copies of the seat and usage snapshot files
//       of the test channel's data dir (src/shared/brand.ts), so nothing is written to the real one.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import type { AppState, Provider } from '../shared/contract.ts';
import { createEngine, defaultProviders } from './index.ts';
import { createClaudeProvider, type ClaudeProviderExtras } from './claude/index.ts';
import { createRecordingLauncher } from './launchers.ts';
import { resolveDataDir } from './util.ts';
import { loadOpenSigned } from '../main/signature.ts';

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (name: string) => argv.includes(name);
const value = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

function sleep(ms: number): Promise<void> {
  return new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });
}

function cut(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function redact(state: AppState): AppState {
  const s: AppState = JSON.parse(JSON.stringify(state));
  for (const a of s.accounts) {
    for (const t of a.tasks) {
      t.title = cut(t.title, 24);
      if (t.cwd) t.cwd = path.basename(t.cwd);
      if (t.limit) t.limit.message = cut(t.limit.message, 90);
    }
  }
  for (const e of s.activity) e.text = cut(e.text, 60);
  for (const n of s.notices) n.text = cut(n.text, 60);
  s.settings.transfer.continuePrompt = cut(s.settings.transfer.continuePrompt, 30);
  return s;
}

/** The publisher check of the app, also here: this CLI finds and starts the same programs. */
const openSigned = loadOpenSigned((_level, msg) => process.stderr.write(`${msg}\n`));

async function snapshot(): Promise<void> {
  const live = flag('--live');
  const dataDir = value('--data-dir') ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ai-shift-snapshot-'));
  if (!value('--data-dir')) {
    const real = resolveDataDir(process.env);
    for (const f of ['settings.json', 'claude-seats.json', 'claude-cli-usage-state.json', 'claude-cli-usage.json']) {
      try { fs.copyFileSync(path.join(real, f), path.join(dataDir, f)); } catch { /* not there yet */ }
    }
  }
  const waitSec = Number(value('--wait') ?? (live ? 150 : 60));
  const logs: string[] = [];
  const launcher = createRecordingLauncher((l) => logs.push(l));
  let claude: (Provider & ClaudeProviderExtras) | null = null;
  const specs = defaultProviders().map((s) =>
    s.id === 'claude'
      ? { id: s.id, create: (ctx: Parameters<typeof s.create>[0]) => (claude = createClaudeProvider(ctx, { cliUsage: { enabled: true, live } })) }
      : s,
  );
  const engine = createEngine({
    dataDir,
    env: { ...process.env, SHIFT_DRY_RUN: '1' },
    launcher,
    providers: specs,
    openSigned,
    log: (level, msg, data) => { if (level !== 'debug') logs.push(`${level} ${msg}${data !== undefined ? ' ' + JSON.stringify(data) : ''}`); },
  });
  const t0 = Date.now();
  await engine.start();
  const c = claude as (Provider & ClaudeProviderExtras) | null;
  if (c) await Promise.race([c.ready(), sleep(waitSec * 1000)]);
  if (c && live) {
    while (Date.now() - t0 < waitSec * 1000) {
      const states = ((c.debugInfo().cliUsage as { states: Array<{ dataAt: number | null; error: string | null }> }).states);
      if (states.length && states.every((x) => x.dataAt !== null || x.error !== null)) break;
      await sleep(1000);
    }
  }
  await sleep(300);
  const state = engine.getState();
  const out = {
    // one line per account: where it came from, and whether it is pending or hidden
    _accounts: state.accounts.map((a) => ({
      id: a.id,
      label: a.label,
      defaultLabel: a.defaultLabel,
      origin: a.origin,
      pending: a.pending,
      hidden: state.settings.accounts[a.id]?.hidden === true,
      removable: a.removable,
      replaces: a.replaces ?? null,
    })),
    ...redact(state),
    _debug: {
      dataDir: value('--data-dir') ? path.basename(dataDir) : 'temp',
      tookMs: Date.now() - t0,
      claude: c ? c.debugInfo() : null,
      launcherCalls: launcher.calls.length,
      log: logs.slice(-25).map((l) => cut(l.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g, '<email>'), 220)),
    },
  };
  await engine.stop();
  if (!value('--data-dir')) fs.rmSync(dataDir, { recursive: true, force: true });
  await new Promise<void>((r) => process.stdout.write(JSON.stringify(out, null, 2) + '\n', () => r()));
}

if (cmd === 'snapshot') { await snapshot(); process.exit(0); }
else {
  process.stderr.write('usage: node src/engine/cli.ts snapshot [--live] [--data-dir <dir>] [--wait <sec>]\n');
  process.exitCode = 2;
}
