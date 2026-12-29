// Screenshots of every mock scenario and UI state, rendered by headless Chrome
// from the DEV build of the renderer (dist-dev/renderer; the release build has no mock data).
// Output: shots/*.png (git-ignored).
// Usage: npm run shots                              (builds first)
//        node scripts/shots.mjs                     (uses the existing dev build)
//        node scripts/shots.mjs --only=r8-          (only the named shots, exact file names, nothing
//        else in shots/ is touched; SHIFT_DIST=<folder> takes them from another dev build)
//        --out=<folder>  --scales=1,1.25,1.5         (another output folder, other screen scales)
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile, readdir, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, (process.env.SHIFT_DIST ?? 'dist-dev').trim() || 'dist-dev', 'renderer');
const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
const ONLY = arg('only');
const OUT = arg('out') ? resolve(arg('out')) : join(ROOT, 'shots');
const CHROME = [
  process.env.SHIFT_CHROME,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && existsSync(p));

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg' };

function serve() {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const rel = normalize(decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)).replace(/^([\\/])+/, '');
    const file = join(DIST, rel);
    if (!file.startsWith(DIST)) return void res.writeHead(403).end();
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)));
}

/** [file name, query, options] */
const A = 'claude:aaaa1111';
const B = 'claude:bbbb2222';
const C = 'codex:cccc3333';
const SHOTS = [
  ['normal-peek', 'mock=normal&view=peek'],
  ['normal-bar', 'mock=normal&view=bar'],
  ['normal-bar-hover', 'mock=normal&view=bar', { hover: '.chip:nth-child(2)' }],
  ['normal-bar-focus', 'mock=normal&view=bar', { tabs: 4 }],
  ['normal-account', `mock=normal&view=account&account=${A}`],
  ['normal-account-menu', `mock=normal&view=account&account=${A}&menu=first`],
  ['normal-account-codex', `mock=normal&view=account&account=${C}`],
  ['normal-activity', 'mock=normal&view=activity'],
  ['normal-settings', 'mock=normal&view=settings', { tall: true }],
  ['normal-settings-bottom', 'mock=normal&view=settings&adv=1', { tall: true, scroll: '.settings' }],
  ['normal-settings-cli', 'mock=normal&view=settings&adv=1', { tall: true, into: '#set-prompt', click: '.settings__col:last-child .seg__opt:nth-child(2)', clickNth: 2 }],
  ['normal-bar-en', 'mock=normal&view=bar&lang=en'],
  ['normal-account-en', `mock=normal&view=account&account=${A}&lang=en`],
  ['warn-peek', 'mock=warn&view=peek'],
  ['warn-bar-threshold', 'mock=warn&view=bar'],
  ['warn-account', `mock=warn&view=account&account=${A}&toasts=0`],
  ['exhausted-peek', 'mock=exhausted&view=peek'],
  ['exhausted-bar-limit', 'mock=exhausted&view=bar'],
  ['exhausted-account-menu', `mock=exhausted&view=account&account=${A}&menu=first&toasts=0`],
  ['countdown-bar', 'mock=countdown&view=bar'],
  ['countdown-account', `mock=countdown&view=account&account=${A}&toasts=0`],
  ['awaiting-bar', 'mock=awaiting&view=bar'],
  ['awaiting-account', `mock=awaiting&view=account&account=${A}&toasts=0`],
  ['noseat-bar-error', 'mock=noseat&view=bar'],
  ['noseat-account-seat', `mock=noseat&view=account&account=${B}&toasts=0`],
  ['noseat-account-codex', `mock=noseat&view=account&account=${C}&toasts=0`],
  ['noseat-peek', 'mock=noseat&view=peek'],
  ['loading-bar', 'mock=loading&view=bar'],
  ['loading-account-codex', `mock=loading&view=account&account=${C}`],
  ['empty-peek', 'mock=empty&view=peek'],
  ['empty-bar', 'mock=empty&view=bar'],
  ['empty-settings', 'mock=empty&view=settings', { tall: true }],
  ['exhausted-bar-limit-en', 'mock=exhausted&view=bar&lang=en'],
  // six hand-overs waiting in one account = one card
  ['r8-awaiting-card', 'mock=handoffs&view=bar', { exact: true }],
  // the automatic continue, as in a build that offers it: its row, its card, what waits and can be started
  ['ac-row', 'mock=normal&view=settings&adv=1&route=P', { exact: true, tall: true, into: '[data-act="continue-bypass"]' }],
  ['ac-card', 'mock=noseat&view=settings&adv=1&route=P&card=1&toasts=0', { exact: true, tall: true }],
  ['ac-awaiting-card', 'mock=handoffs&view=bar&route=P', { exact: true }],
  ['ac-awaiting-toast', 'mock=awaiting&view=bar&route=P', { exact: true }],
  ['ac-transfer-line', `mock=awaiting&view=account&account=${A}&toasts=0&route=P`, { exact: true }],
  ['ac-panel-marked', `mock=handoffs&view=account&account=${A}&toasts=0&mark=2&route=P`, { exact: true }],
  // the same places as this build shows them: nothing of it (both languages)
  ...['he', 'en'].flatMap((l) => [
    ['settings', 'mock=normal&view=settings&adv=1', { tall: true, into: '[data-act="briefs"]' }],
    ['awaiting-card', 'mock=handoffs&view=bar'],
    ['awaiting-toast', 'mock=awaiting&view=bar'],
    ['panel', `mock=handoffs&view=account&account=${A}&toasts=0&mark=2`],
    ['panel-menu', `mock=awaiting&view=account&account=${A}&toasts=0&menu=first`],
  ].map(([name, query, opts = {}]) => [`off-${name}-${l}`, `${query}&lang=${l}`, { ...opts, exact: true }])),
  // a move whose folder is gone: the card, the row, the activity (both languages)
  ...['he', 'en'].flatMap((l) => [
    ['card', 'mock=foldergone&view=bar'],
    ['row', `mock=foldergone&view=account&account=${A}&toasts=0`],
    ['activity', 'mock=foldergone&view=activity&toasts=0'],
  ].map(([name, query]) => [`folder-${name}-${l}`, `${query}&lang=${l}`, { exact: true }])),
  // first run, no account, one account, allowing moves, disconnecting, simple settings, About (both languages)
  ...['he', 'en'].flatMap((l) => [
    ['welcome', 'mock=normal&view=welcome'],
    ['empty-missing', 'mock=empty&view=bar'],
    ['empty-looking', 'mock=looking&view=bar'],
    ['empty-nocode', 'mock=nocode&view=bar'],
    ['empty-refused', 'mock=refused&view=bar'],
    ['empty-unreadable', 'mock=unreadable&view=bar'],
    ['one-account', `mock=single&view=account&account=${A}&menu=first&toasts=0`],
    ['one-account-toast', 'mock=single&view=bar'],
    ['one-account-settings', 'mock=single&view=settings&toasts=0'],
    ['account', `mock=normal&view=account&account=${B}`],
    ['account-codex', `mock=normal&view=account&account=${C}`],
    ['account-connect', `mock=noseat&view=account&account=${A}&toasts=0`],
    ['disconnect-claude', `mock=normal&view=account&account=${B}&leave=1`, { into: '.leave' }],
    ['disconnect-codex', `mock=normal&view=account&account=${C}&leave=1`, { into: '.leave' }],
    ['remove-codex', 'mock=moving&view=account&account=codex:abab7777&leave=1', { into: '.leave' }],
    ['move-menu', `mock=normal&view=account&account=${A}&menu=first`],
    ['move-menu-not-allowed', `mock=notallowed&view=account&account=${A}&menu=first&toasts=0`],
    ['toast-not-allowed', 'mock=notallowed&view=bar'],
    ['toast-told', 'mock=told&view=bar'],
    ['toast-ask', 'mock=exhausted&view=bar'],
    ['toast-countdown', 'mock=countdown&view=bar'],
    ['toast-settings-reset', 'mock=reset&view=bar'],
    ['toast-draft', 'mock=drafts&view=bar'],
    ['add-claude', 'mock=normal&view=add', { tall: true }],
    ['add-codex', 'mock=normal&view=add&provider=codex', { tall: true }],
    ['add-codex-missing', 'mock=nocodex&view=add&provider=codex', { tall: true }],
    ['pending-claude', 'mock=pending&view=account&account=claude:added-demo1'],
    ['pending-codex', 'mock=pending&view=account&account=codex:added-demo2'],
    ['settings', 'mock=normal&view=settings', { tall: true }],
    ['settings-advanced', 'mock=normal&view=settings&adv=1', { tall: true, into: '.accs' }],
    ['settings-advanced-moves', 'mock=normal&view=settings&adv=1', { tall: true, into: '#set-prompt' }],
    ['settings-about', 'mock=normal&view=settings&data=1', { tall: true, scroll: '.settings' }],
    ['settings-credit', 'mock=normal&view=settings', { tall: true, scroll: '.settings' }],
    ['activity', 'mock=normal&view=activity'],
  ].map(([name, query, opts]) => [`s3-${name}-${l}`, `${query}&lang=${l}`, opts])),
  // what a move hands over and what is stored: the question before the first move to another company, the sentence in
  // the menu, an account with settings of its own, deleting the stored summaries (both languages)
  ...['he', 'en'].flatMap((l) => [
    ['consent', 'mock=newcompany&view=bar'],
    ['consent-panel', `mock=newcompany&view=account&account=${A}&toasts=0`],
    ['limit', 'mock=exhausted&view=bar'],
    ['move-menu', `mock=moving&view=account&account=${A}&menu=first&toasts=0`],
    ['own-card', 'mock=ownsettings&view=bar'],
    ['own-asks', `mock=ownsettings&view=account&account=${B}&toasts=0`],
    ['own-chosen', `mock=ownsettings&view=account&account=${A}&toasts=0`],
    ['briefs', 'mock=normal&view=settings&adv=1', { tall: true, into: '[data-act="briefs"]' }],
  ].map(([name, query, opts]) => [`s4-${name}-${l}`, `${query}&lang=${l}`, opts])),
  // new versions: the card in every phase, the lines in About, the line on the first-run card (both languages)
  ...['he', 'en'].flatMap((l) => [
    ...['available', 'downloading', 'waiting:move', 'installing', 'updated', 'failed:refused', 'failed:space', 'failed:network'].map((u) => [`card-${u.replace(':', '-')}`, `mock=normal&view=bar&update=${u}`]),
    ['card-by-hand', 'mock=normal&view=bar&update=available&byhand=1'],
    ...['idle:never', 'current', 'available', 'downloading', 'failed:damaged'].map((u) => [`about-${u.replace(':', '-')}`, `mock=normal&view=settings&toasts=0&update=${u}`, { tall: true, scroll: '.settings' }]),
    ['welcome', 'mock=normal&view=welcome&update=idle:never'],
  ].map(([name, query, opts]) => [`s5-${name}-${l}`, `${query}&lang=${l}`, opts])),
  // searching conversations by title: in one account and in all of them, nothing found, nothing typed yet (both languages)
  ...[['he', 'מסלול', 'תזכורות', 'צפרדע'], ['en', 'the', 'keyboard', 'penguin']].flatMap(([l, some, one, none]) => [
    ['account', `mock=normal&view=account&account=${A}`, { fill: some }],
    ['account-one', `mock=normal&view=account&account=${B}`, { fill: one }],
    ['account-none', `mock=normal&view=account&account=${A}`, { fill: none }],
    ['all', 'mock=skipsent&view=search&toasts=0', { fill: some }],
    ['all-none', 'mock=normal&view=search', { fill: none }],
    ['all-hint', 'mock=normal&view=search'],
  ].map(([name, query, opts]) => [`s6-${name}-${l}`, `${query}&lang=${l}`, opts])),
];
const SCALES = (arg('scales') ?? '1.25').split(',').map(Number);
const EXTRA_1X = ['normal-bar', 'normal-account-menu', 'exhausted-bar-limit'];

async function main() {
  if (!existsSync(join(DIST, 'index.html'))) throw new Error('no dev build of the renderer: run `npm run build:dev` first');
  if (!CHROME) throw new Error('No Chrome / Edge found (set SHIFT_CHROME)');
  await mkdir(OUT, { recursive: true });
  if (!ONLY) for (const f of await readdir(OUT)) if (f.endsWith('.png') && !f.startsWith('electron-')) await unlink(join(OUT, f));

  const server = await serve();
  const port = server.address().port;
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--force-color-profile=srgb', '--font-render-hinting=none'] });
  const report = [];
  try {
    const jobs = [];
    const shots = ONLY ? SHOTS.filter((x) => x[0].startsWith(ONLY)) : SHOTS;
    for (const s of SCALES) for (const shot of shots) jobs.push([shot, s]);
    if (!ONLY) for (const name of EXTRA_1X) jobs.push([SHOTS.find((x) => x[0] === name), 1]);
    for (const [[name, query, opts = {}], scale] of jobs) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: opts.tall ? 900 : 760 }, deviceScaleFactor: scale, timezoneId: 'UTC', reducedMotion: 'reduce' });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
      await page.goto(`http://127.0.0.1:${port}/index.html?${query}&freeze=1&backdrop=1`);
      await page.waitForSelector('html[data-ready="1"]', { timeout: 10_000 });
      await page.evaluate(() => document.fonts.ready);
      if (opts.click) await page.locator('.seg').nth(opts.clickNth ?? 0).locator('.seg__opt').nth(1).click();
      if (opts.fill) await page.fill('[data-act="search-field"]', opts.fill);
      if (opts.scroll) await page.evaluate((sel) => { const el = document.querySelector(sel); if (el) el.scrollTop = el.scrollHeight; }, opts.scroll);
      if (opts.into) await page.evaluate((sel) => document.querySelector(sel)?.scrollIntoView({ block: 'end' }), opts.into);
      if (opts.hover) await page.hover(opts.hover);
      if (opts.tabs) for (let i = 0; i < opts.tabs; i++) await page.keyboard.press('Tab');
      await page.waitForTimeout(120);
      const box = await page.evaluate(() => {
        const r = document.querySelector('.sheet').getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height, layout: window.__shiftLayout ?? null };
      });
      const pad = 28;
      const clip = { x: Math.max(0, box.x - pad), y: 0, width: Math.ceil(box.width + pad * 2), height: Math.ceil(box.height + pad) };
      const file = opts.exact ? `${name}.png` : `${name}@${scale}x.png`;
      await page.screenshot({ path: join(OUT, file), clip });
      report.push({ file, sheet: { w: Math.round(box.width), h: Math.round(box.height) }, layout: box.layout, errors });
      if (errors.length) console.warn(`! ${file}: ${errors.join(' | ')}`);
      else console.log(`ok ${file}  ${Math.round(box.width)}x${Math.round(box.height)}`);
      await ctx.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
  await writeFile(join(OUT, ONLY ? `shots-${ONLY.replace(/[^a-z0-9]/gi, '')}.json` : 'shots.json'), JSON.stringify(report, null, 2));
  const bad = report.filter((r) => r.errors.length);
  if (bad.length) {
    console.error(`${bad.length} shot(s) had page errors`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
