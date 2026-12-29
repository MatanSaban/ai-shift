// Where AI-Shift looks for a new version, and whose signature an update has to carry (manifest.ts).
//
// - The public edition: the releases of the repository (src/shared/brand.ts) and the keys of RELEASE_KEYS.
// - The test edition: nowhere. Only a build made with `node scripts/dist.mjs --channel test --update-feed <file>` has a
//   feed, for a try on one PC: a server on this PC and a throwaway key, both baked in. It is the one place where plain
//   http is taken. A release build has no feed (scripts/build-env.mjs stops), and would not look at one here either.
import { BRAND, type Brand } from '../../shared/brand.ts';

export interface Feed {
  /** http://127.0.0.1:<port>, nothing else */
  url: string;
  /** public keys, as in RELEASE_KEYS */
  keys: string[];
}

declare global {
  const __SHIFT_UPDATE_FEED__: Feed | null | undefined;
}

/**
 * Public keys (Ed25519, SPKI DER in base64). An update that any of them verifies is accepted, so a spare key can be in
 * here long before it is needed, and a key that leaked is taken out with the next release. The private halves are
 * neither in this repository nor on GitHub (scripts/release-key.mjs).
 */
export const RELEASE_KEYS: readonly string[] = ['MCowBQYDK2VwAyEA6cyedTSEwtK20ifbXdfKfgc4oWQM82HvsmOUYmRo+kY='];

/** The only shape of a feed address. scripts/build-env.mjs asks the same before a build. */
export const FEED_URL = /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/;

export interface Source {
  /** every address of an update starts with it */
  url: string;
  keys: readonly string[];
  /** the feed of a test build, on this PC */
  feed: boolean;
}

/** null = this build never looks for a new version: no updater, no timer, no request. */
export function updateSource(brand: Brand = BRAND, feed: Feed | null = typeof __SHIFT_UPDATE_FEED__ === 'undefined' ? null : __SHIFT_UPDATE_FEED__): Source | null {
  if (brand.channel === 'test' && feed && FEED_URL.test(feed.url)) return { url: feed.url, keys: feed.keys, feed: true };
  return brand.updateUrl ? { url: brand.updateUrl, keys: RELEASE_KEYS, feed: false } : null;
}

export const manifestUrl = (source: Source): string => `${source.url}/latest/download/update.json`;

/** By the tag of the version, not by "latest": a release that comes out between the two requests changes nothing. */
export const installerUrl = (source: Source, version: string, file: string): string => `${source.url}/download/v${version}/${file}`;
