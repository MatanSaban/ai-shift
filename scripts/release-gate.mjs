// What must be there before the installer of the public edition is built (scripts/dist.mjs), and before the built one is
// signed and published (scripts/release.mjs).
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { publicKey } from '../src/main/update/manifest.ts';
import { PUBLISHER_PLACEHOLDER } from '../src/shared/brand.ts';

/**
 * { stop } or { warn } with everything that is missing, or null. The test channel is never published, so there it
 * is only said. `inspection` (the switch --for-inspection) builds a release all the same, to look at it.
 */
export function releaseProblem(channel, { list, publisher, license }, inspection) {
  const missing = [
    !list && 'no list of private strings for the last check (--list <file>)',
    (!publisher.trim() || publisher === PUBLISHER_PLACEHOLDER) && 'no publisher (src/shared/brand.ts)',
    !/^Copyright \(c\) [\d, -]*\d +[^\s<]/m.test(license) && 'no copyright holder (LICENSE)', // a name, not <COPYRIGHT HOLDER>
  ].filter(Boolean).join(', ');
  if (!missing) return null;
  if (channel !== 'release' || inspection) return { warn: missing };
  return { stop: `not ready for a release: ${missing}. To build it only to look at the result, add --for-inspection.` };
}

/**
 * An edition that looks for new versions has to know whose signature they need: { stop } with the reason, or null.
 * No switch gets around it: without a key that works, the app would refuse every update for good.
 */
export function updateProblem({ updateUrl }, keys) {
  if (!updateUrl || (keys.length && keys.every((k) => publicKey(k)))) return null;
  return { stop: `this edition looks for new versions at ${updateUrl}, and ${keys.length ? 'one of its keys is no Ed25519 public key' : 'has no key to check them with'} (RELEASE_KEYS in src/main/update/keys.ts)` };
}

/**
 * Word from dist.mjs to release.mjs, beside the installer: which file passed every check of a release. An installer does
 * not show by itself whether its build got to the end, and what is signed goes to every installed copy.
 */
const CHECKED = 'checked.json';

/** Takes back what an earlier build said. */
export const forgetChecked = (folder) => rmSync(join(folder, CHECKED), { force: true });

/** Says it about the installer `file` in `folder`. */
export function writeChecked(folder, file) {
  const bytes = readFileSync(join(folder, file));
  writeFileSync(join(folder, CHECKED), `${JSON.stringify({ file, size: bytes.length, sha512: createHash('sha512').update(bytes).digest('hex') }, null, 2)}\n`);
}

/** null, or why the installer that lies there now ({ file, size, sha512 }) is not known to be the one that passed. */
export function checkedProblem(folder, { file, size, sha512 }) {
  let was = null;
  try {
    was = JSON.parse(readFileSync(join(folder, CHECKED), 'utf8'));
  } catch {
    /* none, or a damaged one */
  }
  if (was?.file === file && was.size === size && was.sha512 === sha512) return null;
  return `${was ? `the checks of a release were made on another file than this ${file}` : `nothing says that ${file} passed the checks of a release`}. Run the build again: npm run dist`;
}
