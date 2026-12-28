// The COMPLETE environment for an official binary started by AI-Shift (LaunchSpec.env and probes).
// Starts from the parent env and drops anything a Claude session or the desktop app may have
// injected (account / org / token / config-dir variables, ANTHROPIC_*), plus MSYS* from Git Bash.
// When AI-Shift runs inside a Claude session those would otherwise make the child act as that
// session's account. Values are never read, only dropped. `extra` is added last.
export function cleanChildEnv(env: Record<string, string | undefined>, extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const u = k.toUpperCase();
    if (u.startsWith('CLAUDE') || u.startsWith('ANTHROPIC_') || u.startsWith('MSYS') || u === 'MCP_CONNECTION_NONBLOCKING') continue;
    if (u === 'CODEX_HOME' || u === 'CODEX_CLI_PATH') continue; // set explicitly by the Codex provider when needed
    // Databases with conversations outside the folder of an account, where a disconnect does not delete them, and one identity
    // for every account. Not all of CODEX_*: CODEX_CA_CERTIFICATE is the certificate of a company's network.
    if (u === 'CODEX_SQLITE_HOME' || u === 'CODEX_ACCESS_TOKEN') continue;
    out[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) out[k] = v;
  return out;
}
