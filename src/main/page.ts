// The widget's page, under an address of its own (app://widget/) that is answered from the renderer folder.
// Not as a file:// page: Chromium's file loader cannot look into app.asar, and the one Electron has instead
// comes with extra rights for file pages, which the packaged app switches off (scripts/after-pack.mjs).
// It is the stricter choice too: for a file:// page `'self'` in the content security policy is every file
// on the disk, here it is the few files of the page.
import { protocol } from 'electron';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

const SCHEME = 'app';
const HOST = 'widget';
export const PAGE_URL = `${SCHEME}://${HOST}/index.html`;

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg' };

/** Called once, before Electron is ready. */
export function claimPageAddress(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true } }]);
}

/** Answers with index.html and the files in assets\, by their plain names; anything else is an error, also for `loadURL`. */
export function servePage(dir: string): void {
  protocol.handle(SCHEME, async (req) => {
    const { host, pathname } = new URL(req.url);
    if (host !== HOST || !/^\/(index\.html|assets\/\w[\w.-]*)$/.test(pathname)) return Response.error();
    return new Response(await readFile(join(dir, pathname)), { headers: { 'content-type': TYPES[extname(pathname)] ?? 'application/octet-stream' } });
  });
}
