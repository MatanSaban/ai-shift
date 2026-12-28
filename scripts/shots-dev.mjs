// Screenshots from the running Vite dev server (`npm run ui:dev`, port 7480), headless.
// Unlike scripts/shots.mjs it needs no build. Output: shots/r4-*.png, r5-*.png (git-ignored).
// Usage: node scripts/shots-dev.mjs            (SHIFT_DEV_URL overrides http://127.0.0.1:7480/)
//        node scripts/shots-dev.mjs r4-many    (only shots whose name starts with this)
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = resolve(import.meta.dirname, '..');
const OUT = join(ROOT, 'shots');
const BASE = process.env.SHIFT_DEV_URL ?? 'http://127.0.0.1:7480/';
const ONLY = process.argv[2] ?? null;
const CHROME = [
  process.env.SHIFT_CHROME,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => p && existsSync(p));

const A = 'claude:aaaa1111';
const B = 'claude:bbbb2222';
const PC = 'claude:added-demo1';
const PX = 'codex:added-demo2';
const T_RUN = '11111111-0000-4000-8000-0000000000a1';
const T_IDLE = '44444444-0000-4000-8000-0000000000a4';

/**
 * [name, query, options]. options: width / height (viewport), steps: [{ click } | { press } | { type } | { wait }].
 */
const SHOTS = [
  ['r4-bar-add', 'mock=normal&view=bar&toasts=0', { steps: [{ hover: '[data-act="add-account"]' }] }],
  ['r4-add-claude', 'mock=normal&view=add'],
  ['r4-add-codex', 'mock=normal&view=add', { steps: [{ click: '[data-act="add-provider"] .seg__opt:nth-child(2)' }] }],
  ['r4-add-codex-en', 'mock=normal&view=add&lang=en&provider=codex'],
  ['r4-pending-bar', 'mock=pending&view=bar&toasts=0', { width: 1600 }],
  ['r4-pending-peek', 'mock=pending&view=peek'],
  ['r4-pending-claude', `mock=pending&view=account&account=${PC}&toasts=0`, { width: 1600 }],
  ['r4-pending-codex', `mock=pending&view=account&account=${PX}&toasts=0`, { width: 1600 }],
  ['r4-remove-confirm', `mock=pending&view=account&account=${PX}&toasts=0`, { width: 1600, steps: [{ click: '.pending [data-act="remove"]' }, { mouse: [5, 700] }] }],
  ['r4-rename', `mock=normal&view=account&account=${A}&toasts=0`, { steps: [{ click: '[data-act="rename"]' }, { press: 'End' }] }],
  ['r4-rename-en', `mock=normal&view=account&account=${B}&toasts=0&lang=en`, { steps: [{ click: '[data-act="rename"]' }, { press: 'Control+A' }, { type: 'Side project' }] }],
  [
    'r4-settings-accounts',
    'mock=pending&view=settings&toasts=0',
    { width: 1600, height: 1000, steps: [{ click: `.acc[data-account="${B}"] [data-act="shown"] .switch` }, { scrollTo: '.group__head' }] },
  ],
  [
    'r4-settings-accounts-remove',
    'mock=pending&view=settings&toasts=0',
    { width: 1600, height: 1000, steps: [{ click: `.acc[data-account="${B}"] [data-act="shown"] .switch` }, { click: `.acc[data-account="${PX}"] [data-act="remove"]` }, { mouse: [5, 700] }] },
  ],
  // ordinary screens beside them (the move menu leaves hidden / pending accounts out)
  ['r4-regress-settings', 'mock=normal&view=settings', { height: 900 }],
  ['r4-regress-account-menu', `mock=pending&view=account&account=${A}&menu=first&toasts=0`, { width: 1600 }],
  ['r4-regress-exhausted-bar', 'mock=exhausted&view=bar'],
  ['r4-many-bar', 'mock=many&view=bar&toasts=0', { width: 2100 }],
  // where a move opens, the running warning, a task after a terminal hand-over
  ['r5-move-menu', `mock=moving&view=account&account=${A}&menu=${T_IDLE}&toasts=0`, { width: 1400 }],
  ['r5-running-warning', `mock=moving&view=account&account=${A}&menu=${T_RUN}&toasts=0`, { width: 1400, steps: [{ click: '.movemenu [data-act="move-target"]' }, { mouse: [5, 700] }] }],
  ['r5-running-warning-en', `mock=moving&view=account&account=${A}&menu=${T_RUN}&toasts=0&lang=en`, { width: 1400, steps: [{ click: '.movemenu [data-act="move-target"]' }, { mouse: [5, 700] }] }],
  ['r5-terminal-done', `mock=moving&view=account&account=${A}&toasts=0`, { width: 1400 }],
  ['r4-many-peek', 'mock=many&view=peek'],
  ['r4-many-bar-compact', 'mock=many&view=bar&toasts=0&work=1366', { width: 1400 }],
  ['r4-many-bar-scroll', 'mock=many&view=bar&toasts=0&work=900', { width: 1000 }],
];

async function main() {
  if (!CHROME) throw new Error('No Chrome / Edge found (set SHIFT_CHROME)');
  const probe = await fetch(BASE).catch(() => null);
  if (!probe || !probe.ok) throw new Error(`dev server not reachable at ${BASE} (npm run ui:dev)`);
  await mkdir(OUT, { recursive: true });
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--force-color-profile=srgb', '--font-render-hinting=none'] });
  const report = [];
  try {
    for (const [name, query, opts = {}] of SHOTS) {
      if (ONLY && !name.startsWith(ONLY)) continue;
      const ctx = await browser.newContext({ viewport: { width: opts.width ?? 1280, height: opts.height ?? 760 }, deviceScaleFactor: 1.25, timezoneId: 'UTC', reducedMotion: 'reduce' });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
      await page.goto(`${BASE}?${query}&freeze=1&backdrop=1`);
      await page.waitForSelector('html[data-ready="1"]', { timeout: 15_000 });
      await page.evaluate(() => document.fonts.ready);
      for (const st of opts.steps ?? []) {
        if (st.click) await page.click(st.click);
        if (st.hover) await page.hover(st.hover);
        if (st.press) await page.keyboard.press(st.press);
        if (st.type) await page.keyboard.type(st.type);
        if (st.mouse) await page.mouse.move(st.mouse[0], st.mouse[1]);
        if (st.scrollTo) await page.evaluate((sel) => { const el = document.querySelector(sel); const box = el?.closest('.settings'); if (el && box) box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - 4; }, st.scrollTo);
        await page.waitForTimeout(st.wait ?? 80);
      }
      await page.waitForTimeout(150);
      const box = await page.evaluate(() => {
        const r = document.querySelector('.sheet').getBoundingClientRect();
        const bar = document.querySelector('.bar');
        return { x: r.x, y: r.y, width: r.width, height: r.height, layout: window.__shiftLayout ?? null, fit: bar?.getAttribute('data-fit') ?? null };
      });
      const pad = 28;
      const clip = { x: Math.max(0, box.x - pad), y: 0, width: Math.ceil(box.width + pad * 2), height: Math.ceil(box.height + pad) };
      const file = `${name}.png`;
      await page.screenshot({ path: join(OUT, file), clip });
      report.push({ file, sheet: { w: Math.round(box.width), h: Math.round(box.height) }, fit: box.fit, layout: box.layout, errors });
      console.log(`${errors.length ? '!' : 'ok'} ${file}  ${Math.round(box.width)}x${Math.round(box.height)} fit=${box.fit} focusable=${box.layout?.focusable}${errors.length ? `  ${errors.join(' | ')}` : ''}`);
      await ctx.close();
    }
  } finally {
    await browser.close();
  }
  await writeFile(join(OUT, 'shots-r4.json'), JSON.stringify(report, null, 2));
  if (report.some((r) => r.errors.length)) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
