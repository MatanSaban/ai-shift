// What a click in the settings opens outside the app. The page only names the place (`Place` in
// src/shared/ui-bridge.ts); the folders and the addresses are known here. Whatever else it sends opens nothing, so
// it cannot make main open a path or an address of its own choice. Pure, unit-tested.
import { BRAND, CREDIT, INSTAGRAM, type Brand } from '../shared/brand.ts';
import type { Place } from '../shared/ui-bridge.ts';

export interface PlaceTools {
  dataDir(): string;
  licence(): string;
  openPath(path: string): Promise<unknown>;
  /** hands an address to the browser of the user; the app itself never asks for it */
  openExternal(url: string): Promise<void>;
}

/** An address of the credit as it stands in brand.ts, or null when it is not https on exactly the expected host. */
export function creditAddress(credit: { host: string; url: string } = CREDIT): string | null {
  return URL.parse(credit.url)?.origin === `https://${credit.host}` ? credit.url : null;
}

/** The page of the newest release, for "What's new" and for a download by hand; null = this build looks for none. */
export function releaseAddress(brand: Pick<Brand, 'updateUrl'> = BRAND): string | null {
  return URL.parse(brand.updateUrl)?.origin === 'https://github.com' ? `${brand.updateUrl}/latest` : null;
}

export async function openPlace(what: unknown, tools: PlaceTools): Promise<void> {
  const web = (url: string | null): unknown => url && tools.openExternal(url);
  const places: Record<Place, () => unknown> = {
    data: () => tools.openPath(tools.dataDir()),
    licence: () => tools.openPath(tools.licence()),
    homepage: () => web(BRAND.homepageUrl),
    repository: () => web(BRAND.repositoryUrl),
    credit: () => web(creditAddress()),
    instagram: () => web(creditAddress(INSTAGRAM)),
    release: () => web(releaseAddress()),
  };
  if (typeof what === 'string' && Object.hasOwn(places, what)) await places[what as Place]();
}
