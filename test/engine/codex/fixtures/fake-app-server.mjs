// Fake `codex app-server`: the same JSON-RPC-over-stdio framing, driven by env.
//   FAKE_SCENARIO = ok | unauth | unauth_updated (says so in a notification first) | unauth_rl | die_on_account_read | die_after_read
//   FAKE_PUSH_UPDATE = 1 -> send a sparse account/rateLimits/updated right after the full read
//   FAKE_LOG = file that receives one JSON line per message received (method + id)
//   FAKE_EMAIL / FAKE_ACCOUNT_ID = identity this seat is signed in with (made-up test values)
// Errors and the unauthenticated answer have the shapes the client has to handle.
import { appendFileSync } from 'node:fs';

const scenario = process.env.FAKE_SCENARIO || 'ok';
const logFile = process.env.FAKE_LOG || null;
let initialized = false; // `initialized` notification seen (logged only)
let initAnswered = false;

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const log = (o) => {
  if (logFile) appendFileSync(logFile, JSON.stringify(o) + '\n');
};

const FULL_READ = {
  rateLimits: {
    limitId: 'codex', limitName: null,
    primary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: 1796900000 },
    secondary: null,
    credits: { hasCredits: false, unlimited: false, balance: '0' },
    planType: 'pro', rateLimitReachedType: null, individualLimit: null, spendControlReached: null,
  },
  rateLimitsByLimitId: {
    codex: {
      limitId: 'codex', limitName: null,
      primary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: 1796900000 },
      secondary: null, credits: null, planType: 'pro', rateLimitReachedType: null,
    },
    codex_second: {
      limitId: 'codex_second', limitName: 'GPT-5.3-Codex-Spark',
      primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1796500000 },
      secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: 1796900000 },
      credits: null, planType: 'pro', rateLimitReachedType: null,
    },
    premium: { limitId: 'premium', limitName: null, primary: null, secondary: null, planType: 'pro', rateLimitReachedType: null },
  },
  accountId: process.env.FAKE_ACCOUNT_ID || 'cccc3333-0000-4000-8000-000000000000',
  ordinaryUsageAllowed: true,
};
const EMAIL = process.env.FAKE_EMAIL || 'someone@example.com';

function handle(msg) {
  log({ method: msg.method ?? null, id: msg.id ?? null });
  if (msg.method === undefined) return; // a response from the client (never expected)
  if (msg.id === undefined) {
    if (msg.method === 'initialized') initialized = true;
    return;
  }
  if (msg.method === 'initialize') {
    out({ id: msg.id, result: { userAgent: 'shift/0.0.0-fake', codexHome: process.env.CODEX_HOME ?? null, platformFamily: 'windows', platformOs: 'windows' } });
    out({ method: 'remoteControl/status/changed', params: { status: 'disabled', serverName: 'FAKE', installationId: 'x', environmentId: null }, emittedAtMs: Date.now() });
    initAnswered = true;
    return;
  }
  if (!initAnswered) {
    out({ error: { code: -32600, message: 'Not initialized' }, id: msg.id });
    return;
  }
  if (msg.method === 'account/read') {
    if (scenario === 'die_on_account_read') process.exit(3);
    if (scenario === 'unauth' || scenario === 'unauth_updated') {
      if (scenario === 'unauth_updated') out({ method: 'account/updated', params: { authMode: null } });
      out({ id: msg.id, result: { account: null, requiresOpenaiAuth: true, workspaceRouting: null } });
      return;
    }
    out({ id: msg.id, result: { account: { type: 'chatgpt', email: EMAIL, planType: 'pro' }, requiresOpenaiAuth: true } });
    return;
  }
  if (msg.method === 'account/rateLimits/read') {
    if (scenario === 'unauth' || scenario === 'unauth_rl') {
      out({ error: { code: -32600, message: 'codex account authentication required to read rate limits' }, id: msg.id });
      return;
    }
    out({ id: msg.id, result: FULL_READ });
    if (process.env.FAKE_PUSH_UPDATE === '1') {
      setTimeout(() => out({ method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex', primary: { usedPercent: 91 } } } }), 30);
    }
    if (scenario === 'die_after_read') setTimeout(() => process.exit(0), 60);
    return;
  }
  out({ error: { code: -32601, message: `unknown method ${msg.method}` }, id: msg.id });
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) handle(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.exit(0));
