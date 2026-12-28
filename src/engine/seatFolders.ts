// Deleting the folder of one connected sign-in (<dataDir>\seats\<seat>), for both providers. What may go and what
// stays is decided by ./dataFolder.ts only; this waits for programs that are just closing and hold a file.
import { RemovalRefused, removeSeatFolder, type Removal } from './dataFolder.ts';

const DELETE_TRIES = 6; // a program that is just closing can hold a file for a moment

/** Throws when the folder is refused or when something that had to go stays. */
export async function deleteSeatFolder(dataDir: string, seat: string): Promise<Removal> {
  for (let i = 1; ; i++) {
    let r: Removal;
    try {
      r = removeSeatFolder(dataDir, seat);
      if (r.ok) return r;
    } catch (e) {
      if (e instanceof RemovalRefused) throw new Error(`refusing to delete seat folder: ${e.message}`);
      throw e;
    }
    if (i === DELETE_TRIES) throw new Error(`seat folder not deleted, ${r.left.length} entries are in use`);
    await new Promise((done) => setTimeout(done, 200 * i));
  }
}
