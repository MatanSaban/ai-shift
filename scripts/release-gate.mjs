// What must be there before the installer of the public edition is built (scripts/dist.mjs).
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
