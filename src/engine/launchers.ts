// Launcher helpers for development and tests. The real launcher lives in src/main.
import type { LaunchHandle, LaunchSpec, Launcher } from '../shared/contract.ts';

export interface RecordedLaunch {
  type: 'launch' | 'openExternal';
  spec?: LaunchSpec;
  url?: string;
}

export interface RecordingLauncher extends Launcher {
  calls: RecordedLaunch[];
  /** finish the process of the n-th launch (default: the last one) */
  exit(code: number | null, index?: number): void;
}

/** Records every request, starts nothing. Used by cli.ts and by the tests. */
export function createRecordingLauncher(log?: (line: string) => void): RecordingLauncher {
  const calls: RecordedLaunch[] = [];
  const exits: Array<(code: number | null) => void> = [];
  return {
    calls,
    async launch(spec: LaunchSpec): Promise<LaunchHandle> {
      calls.push({ type: 'launch', spec });
      log?.(`[launcher] would launch ${spec.kind}: ${spec.file} ${JSON.stringify(spec.args)}${spec.cwd ? ` (cwd ${spec.cwd})` : ''}`);
      let cb: ((code: number | null) => void) | null = null;
      exits.push((code) => cb?.(code));
      return {
        pid: null,
        onExit(fn) { cb = fn; },
        kill() { /* nothing runs */ },
      };
    },
    async openExternal(url: string): Promise<void> {
      calls.push({ type: 'openExternal', url });
      log?.(`[launcher] would open ${url}`);
    },
    exit(code: number | null, index?: number) {
      const i = index ?? exits.length - 1;
      exits[i]?.(code);
    },
  };
}
