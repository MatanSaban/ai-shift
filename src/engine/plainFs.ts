// The file functions without Electron's archive support. Inside Electron, `node:fs` presents every
// `*.asar` file as a folder. That is right for AI-Shift's own app.asar, and wrong wherever a file is just a
// file: the archive of ANOTHER app that is read as plain bytes (codex/deeplink.ts: EISDIR), and a folder
// tree that is removed (dataFolder.ts). `original-fs` is the untouched module; it exists only inside
// Electron. Bundled into both the CommonJS main process and the ES module engine.
import nodeFs from 'node:fs';
import { createRequire } from 'node:module';

declare const require: NodeJS.Require | undefined;

function load(): typeof nodeFs {
  if (!process.versions.electron) return nodeFs;
  try {
    return (typeof require === 'function' ? require : createRequire(import.meta.url))('original-fs') as typeof nodeFs;
  } catch {
    return nodeFs;
  }
}

export const plainFs: typeof nodeFs = load();
