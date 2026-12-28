// LaunchSpec builders for everything the Claude provider starts. Pure: the provider hands the
// result to the Launcher seam (tests assert on these specs, SHIFT_DRY_RUN only logs them).
//
// LaunchSpec.env convention used here: when present it is the COMPLETE environment of the child
// (built by cleanClaudeEnv), not a set of additions, so the launcher must not merge it with its own.
import path from 'node:path';
import type { LaunchSpec, Settings } from '../../shared/contract.ts';
import { cliPrompt } from '../handoff/prompt.ts';
import { explorerExe } from '../systemTools.ts';
import { familyOf } from '../trust.ts';
import type { ClaudeProfile } from './paths.ts';
import { cleanClaudeEnv, KEEP_CONVERSATIONS } from './probe.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function resumeUrl(cliSessionId: string): string {
  if (!UUID_RE.test(cliSessionId)) throw new Error('invalid session id');
  return `claude://resume?session=${cliSessionId}`;
}

/** Opens an existing Code session of that profile (behaviour of the installed app, may change between versions). */
export function openSessionUrl(sessionId: string): string {
  if (!/^local_[0-9a-f-]{36}$/i.test(sessionId)) throw new Error('invalid local session id');
  return `claude://code/${sessionId}`;
}

/**
 * Deliver a claude:// link to one profile's instance. The command is
 * `claude.exe [--user-data-dir=<dir>] "<link>"`; Electron's single-instance handling
 * forwards it to the running instance of that user-data-dir. Without a verified exe there is no
 * action: whatever else is registered for claude:// links must not get the link.
 */
export function desktopLinkAction(profile: ClaudeProfile, desktopExe: string | null, url: string): LaunchSpec | null {
  if (!/^claude:[^\s"'\\]+$/.test(url)) throw new Error('invalid claude link');
  if (!desktopExe) return null;
  const args: string[] = [];
  if (!profile.original && profile.launchUserDataDir) args.push(`--user-data-dir=${profile.launchUserDataDir}`);
  args.push(url);
  return { kind: 'detached', file: desktopExe, args, title: `Claude ${profile.id}` };
}

/** Bring up a profile's desktop app without a link. */
export function desktopOpenAction(profile: ClaudeProfile, desktopExe: string | null, packageFamily: string | null, env: Record<string, string | undefined>): LaunchSpec | null {
  if (profile.original && packageFamily) {
    return { kind: 'detached', file: explorerExe(env), args: [`shell:AppsFolder\\${packageFamily}!Claude`] };
  }
  if (!desktopExe) return null;
  const args = !profile.original && profile.launchUserDataDir ? [`--user-data-dir=${profile.launchUserDataDir}`] : [];
  return { kind: 'detached', file: desktopExe, args, title: `Claude ${profile.id}` };
}

/** "Claude_18.35363.2.0_x64__pzs8sxrjxfjjc" in the exe path -> "Claude_pzs8sxrjxfjjc"; another publisher's id = null. */
export function packageFamilyFromExe(exe: string | null): string | null {
  const m = /[\\/]Claude_[^\\/]*__([a-z0-9]+)[\\/]/i.exec(exe ?? '');
  const family = familyOf('claude');
  return m && family.endsWith(`_${m[1].toLowerCase()}`) ? family : null;
}

/**
 * Visible terminal continuing a session on another seat:
 *   <claude.exe> --resume <id> --fork-session [--permission-mode <mode>] ["<continuePrompt>"]
 * CLAUDE_CONFIG_DIR = target seat (absent for seat A). Never a bypass flag. The mode `default` is sent too: without the
 * flag the session takes the mode it was in, or the one of the user's settings, and that can be one that does not ask.
 * On an account whose settings are not the main ones, the provider puts `keepPeriod` (seatSettings.ts) in front.
 */
export function cliResumeSpec(opts: {
  cliPath: string;
  cliSessionId: string;
  cwd: string;
  seatConfigDir: string | null;
  permissionMode: Settings['transfer']['cliPermissionMode'];
  prompt: string;
  env: Record<string, string | undefined>;
  title: string;
}): LaunchSpec {
  if (!UUID_RE.test(opts.cliSessionId)) throw new Error('invalid session id');
  const args = ['--resume', opts.cliSessionId, '--fork-session'];
  if (opts.permissionMode !== 'inherit') args.push('--permission-mode', opts.permissionMode);
  // an empty prompt = none at all (a move that was not a limit stop: the session opens and waits)
  if (opts.prompt.trim()) args.push(cliPrompt(opts.prompt));
  return {
    kind: 'terminal',
    file: opts.cliPath,
    args,
    cwd: opts.cwd,
    env: cleanClaudeEnv(opts.env, opts.seatConfigDir),
    title: opts.title,
  };
}

/** Visible terminal running the official login for a seat. It is no session of the user: it deletes no conversations, whatever the settings say. */
export function seatLoginSpec(cliPath: string, seatConfigDir: string | null, env: Record<string, string | undefined>, title: string): LaunchSpec {
  return {
    kind: 'terminal',
    file: cliPath,
    args: [...KEEP_CONVERSATIONS, 'auth', 'login'], // (behind the command it would be an unknown option)
    cwd: seatConfigDir ?? path.dirname(cliPath),
    env: cleanClaudeEnv(env, seatConfigDir),
    title,
  };
}
