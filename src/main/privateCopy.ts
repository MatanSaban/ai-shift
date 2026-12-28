// Started from inside another app, does this app see a data folder of its own?
//
// Windows gives a packaged app (the Claude app is one) a private copy of the local app data folder, and every
// program that app starts gets the same copy: what it writes below %LOCALAPPDATA% lands in
// ...\Packages\<family>\LocalCache\Local. An instance started that way shows no accounts and no settings, or old
// ones, and what the user does in it is not there after a normal start. So the user is told (main.ts).
import { realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Is this the path of a folder in the private copy of a packaged app? */
export function isPrivatePath(realPath: string): boolean {
  return /[\\/]Packages[\\/][^\\/]+[\\/]LocalCache[\\/]Local[\\/][^\\/]+$/i.test(realPath);
}

/**
 * Only a file that is written shows it: a folder that is there already keeps its usual path. The name is one that
 * ../engine/dataFolder.ts knows as the app's own (an unfinished write of the settings), should it ever stay behind.
 */
export function isPrivateCopy(dataDir: string): boolean {
  const probe = join(dataDir, `settings.json.${process.pid}.tmp`);
  try {
    writeFileSync(probe, '');
    return isPrivatePath(dirname(realpathSync.native(probe)));
  } catch {
    return false;
  } finally {
    try {
      unlinkSync(probe);
    } catch {
      /* it was not written */
    }
  }
}
