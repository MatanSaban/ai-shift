// The `ui` record and the log line of UI actions, the copy button on every conversation, the draft card that
// folds away, and (in a headless browser over the Vite dev server and the mock engine) an open panel that a
// new toast does not move.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AppState, TaskState, UiAction } from '../../src/shared/contract.ts';
import { COPY_MAX_CHARS, copyRefusal, handleUiDispatch, stripUi, uiActionLog, validAction, validUiMeta } from '../../src/main/actions.ts';
import { clickOf, withUi } from '../../src/renderer/uiMeta.ts';
import { deriveToasts, isSticky } from '../../src/renderer/toastList.ts';
import { dictionaries } from '../../src/renderer/i18n.ts';
import { createMockEngine } from '../../src/mock/mockEngine.ts';
import { ACC_A, ACC_C, buildScenario, FROZEN_NOW } from '../../src/mock/scenarios.ts';
import { promptCopyOf } from '../../src/renderer/format.ts';

const click = { trusted: true, detail: 1, pointer: 'mouse', x: 412, y: 233 };

test('IPC whitelist: task.copy_prompt shape; the optional ui record is validated strictly', () => {
  assert.ok(validAction({ type: 'task.copy_prompt', taskId: 't1', accountId: ACC_A }));
  assert.ok(!validAction({ type: 'task.copy_prompt', taskId: '', accountId: ACC_A }));
  assert.ok(!validAction({ type: 'task.copy_prompt', taskId: 't1' }));
  assert.ok(!validAction({ type: 'task.copy_prompt', taskId: 'x'.repeat(300), accountId: ACC_A }));
  assert.ok(validAction({ type: 'transfer.skip', transferId: 'tr_1', ui: { origin: 'toast', click } }));
  assert.ok(validAction({ type: 'refresh', ui: { origin: 'panel' } }));
  for (const ui of [
    null, 'toast', { origin: 'nope' }, { origin: 'toast', extra: 1 }, { origin: 'toast', click: { ...click, extra: 1 } },
    { origin: 'toast', click: { ...click, pointer: 'x'.repeat(17) } }, { origin: 'toast', click: { ...click, pointer: 'Mouse!' } },
    { origin: 'toast', click: { ...click, x: Number.NaN } }, { origin: 'toast', click: { ...click, detail: -1 } }, { origin: 'toast', click: { ...click, trusted: 'yes' } },
  ]) assert.ok(!validAction({ type: 'transfer.skip', transferId: 'tr_1', ui }), JSON.stringify(ui));
  assert.ok(validUiMeta({ origin: 'tray' }));
  const bare = stripUi({ type: 'transfer.skip', transferId: 'tr_1', ui: { origin: 'toast' } } as UiAction);
  assert.deepEqual(bare, { type: 'transfer.skip', transferId: 'tr_1' });
});

test('the log line: ids, origin and (transfer-bound buttons) the click; never labels, prompts or settings values', () => {
  const skip = uiActionLog({ type: 'transfer.skip', transferId: 'tr_1', ui: { origin: 'panel', click } } as UiAction);
  assert.deepEqual(skip, { type: 'transfer.skip', origin: 'panel', transferId: 'tr_1', click });
  const keyboard = uiActionLog({ type: 'transfer.sent', transferId: 'tr_1', ui: { origin: 'toast', click: { ...click, detail: 0, pointer: '' } } } as UiAction);
  assert.equal((keyboard.click as { detail: number }).detail, 0, 'keyboard activation = detail 0');
  assert.deepEqual(uiActionLog({ type: 'notice.dismiss', id: 'awaiting:tr_1' } as UiAction), { type: 'notice.dismiss', origin: 'unknown', notice: 'awaiting:tr_1', click: null });
  const patch = uiActionLog({ type: 'settings.patch', patch: { accounts: { [ACC_A]: { label: 'someone@example.com', enabled: true, hidden: false } }, transfer: { continuePrompt: 'SECRET PROMPT' } } } as UiAction, 'tray');
  assert.deepEqual(patch, { type: 'settings.patch', origin: 'tray', keys: ['accounts', 'transfer'] });
  const add = JSON.stringify(uiActionLog({ type: 'account.add', provider: 'claude', label: 'someone@example.com' }));
  assert.ok(!add.includes('@') && add.includes('claude'));
  assert.deepEqual(uiActionLog({ type: 'tasks.continue', accountId: ACC_A, taskIds: ['a', 'b'] } as UiAction), { type: 'tasks.continue', origin: 'unknown', accountId: ACC_A, n: 2 });
  assert.deepEqual(uiActionLog({ type: 'task.copy_prompt', taskId: 't1', accountId: ACC_A }), { type: 'task.copy_prompt', origin: 'unknown', taskId: 't1', accountId: ACC_A });
});

test('renderer: withUi adds the origin, and the click only for the transfer-bound actions', () => {
  const ev = { clientX: 10.4, clientY: 20.6, detail: 1, isTrusted: false, pointerType: 'mouse' } as unknown as Event;
  assert.deepEqual(clickOf(ev), { trusted: false, detail: 1, pointer: 'mouse', x: 10, y: 21 });
  assert.equal(clickOf(undefined), undefined);
  assert.equal(clickOf({ type: 'x' } as unknown as Event), undefined, 'not a mouse event');
  assert.deepEqual(withUi({ type: 'transfer.skip', transferId: 'tr_1' }, 'toast', ev), { type: 'transfer.skip', transferId: 'tr_1', ui: { origin: 'toast', click: { trusted: false, detail: 1, pointer: 'mouse', x: 10, y: 21 } } });
  assert.deepEqual(withUi({ type: 'refresh', accountId: ACC_A }, 'panel', ev), { type: 'refresh', accountId: ACC_A, ui: { origin: 'panel' } });
  // what the renderer sends passes the whitelist
  assert.ok(validAction(withUi({ type: 'transfer.sent', transferId: 'tr_1' }, 'panel', ev)));
});

test('the card of a lone waiting draft folds away; with a queue behind it it stays and gets a new key; other awaiting cards stay', () => {
  const s = buildScenario('drafts', FROZEN_NOW);
  const card = () => deriveToasts(s, new Set()).find((x) => x.kind === 'awaiting' && x.transfer.draft)!;
  assert.equal((card() as Extract<ReturnType<typeof card>, { kind: 'awaiting' }>).transfer.draft!.behind, 2);
  assert.equal(isSticky(card()), true, 'blocking a queue: stays');
  const blockingKey = card().key;
  const tr = s.transfers.find((x) => x.draft)!;
  tr.draft = { behind: 0, auto: true };
  assert.equal(isSticky(card()), false, 'alone: folds away');
  assert.notEqual(card().key, blockingKey, 'a draft that starts blocking comes back under a new key');
  const plain = deriveToasts(buildScenario('awaiting', FROZEN_NOW), new Set()).find((x) => x.kind === 'awaiting');
  assert.ok(plain && isSticky(plain));
});

test('what each row can copy (engine field first, else derived); the mock answers stored / built / error', async () => {
  const base: TaskState = { id: 't', accountId: ACC_A, title: 'x', cwd: null, model: null, permissionMode: null, lastActivityAt: 0, status: 'idle', limit: null, transfer: null };
  assert.equal(promptCopyOf(base), 'build');
  assert.equal(promptCopyOf({ ...base, transferable: false }), 'none');
  assert.equal(promptCopyOf({ ...base, promptCopy: 'stored', transferable: false }), 'stored');
  assert.equal(promptCopyOf({ ...base, transfer: { id: 'tr', taskId: 't', fromAccountId: ACC_A, toAccountId: ACC_C, method: 'codex_brief', state: 'done', trigger: 'manual', startsAt: null, updatedAt: 0, detail: null, prompt: 'p' } }), 'stored');
  const e = createMockEngine('skipsent', { frozen: true });
  const st: AppState = e.getState();
  const a = st.accounts.find((x) => x.id === ACC_A)!;
  const sent = a.tasks.find((x) => x.transfer?.detail === 'transfer.draft_sent')!;
  const stored = await e.dispatch({ type: 'task.copy_prompt', taskId: sent.id, accountId: ACC_A });
  assert.deepEqual(stored, { prompt: sent.transfer!.prompt, source: 'stored' });
  const plain = a.tasks.find((x) => !x.transfer)!;
  const built = await e.dispatch({ type: 'task.copy_prompt', taskId: plain.id, accountId: ACC_A });
  assert.ok(built && 'source' in built && built.source === 'built' && /handoffs/.test(built.prompt));
  const work = st.accounts.find((x) => x.id === ACC_C)!.tasks.find((x) => x.transferable === false)!;
  assert.deepEqual(await e.dispatch({ type: 'task.copy_prompt', taskId: work.id, accountId: ACC_C }), { error: 'codex.work_open_only' });
  assert.equal(e.getState().transfers.length, st.transfers.length, 'nothing moved');
  await e.stop();
});

test('the texts of the copy button and of a lifted limit in both languages, plain hyphens only', () => {
  const keys = ['task.copy_prompt', 'task.copy_unavailable', 'task.copy_failed', 'copy.no_transcript', 'copy.unknown_task', 'copy.failed', 'task.limit_lifted', 'transfer.limit_cleared', 'activity.limit_cleared'] as const;
  const d = dictionaries();
  for (const lang of ['he', 'en'] as const) {
    for (const k of keys) {
      const v = d[lang][k];
      assert.ok(v && v.length > 0, `${lang} ${k}`);
      assert.ok(!/[\u2013\u2014]/.test(v), `${lang} ${k} has a long dash`);
    }
  }
  assert.equal(d.he['task.copy_prompt'], 'העתקת ההנחיה');
  assert.equal(d.en['task.copy_prompt'], 'Copy prompt');
});

// ---- the real renderer in a headless browser (Vite dev server over src/renderer, mock engine) ---------------

const CHROME = [process.env.SHIFT_CHROME, 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => p && existsSync(p));

test('C + D in the browser: a new toast never moves an open panel (he / en); a copy button on every row; disabled without a transcript; "Copied"', { skip: !CHROME ? 'no Chrome / Edge' : false, timeout: 120_000 }, async (t) => {
  const { createServer } = await import('vite');
  const { chromium } = await import('playwright-core');
  const ROOT = resolve(import.meta.dirname, '..', '..');
  const cacheDir = mkdtempSync(join(tmpdir(), 'shift-r16-vite-'));
  const server = await createServer({ configFile: join(ROOT, 'vite.config.ts'), cacheDir, logLevel: 'silent', clearScreen: false, server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null } });
  await server.listen();
  const addr = server.httpServer!.address();
  const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/`;
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(async () => {
    await browser.close();
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
  });
  const open = async (query: string) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await ctx.newPage();
    await page.goto(`${base}index.html?${query}&freeze=1`);
    await page.waitForSelector('html[data-ready="1"]', { timeout: 30_000 });
    return page;
  };

  for (const lang of ['he', 'en']) {
    const page = await open(`mock=normal&view=account&account=${ACC_A}&toasts=1&lang=${lang}`);
    // what the renderer dispatches (the browser bridge logs each action with its ui record)
    const sent: Array<Record<string, any>> = [];
    page.on('console', async (m) => { if (m.text().startsWith('[ai-shift mock] dispatch')) sent.push(await m.args()[1].jsonValue()); });
    assert.equal(await page.locator('.toast').count(), 0, 'no toast at first');
    const top = async () => page.evaluate(() => document.querySelector('.panel')!.getBoundingClientRect().top);
    const before = await top();
    // a move from the panel: the mock answers with a hand-over that waits for the user -> a toast appears
    const row = page.locator('.task').filter({ hasText: 'museum guide' });
    await row.locator('[data-act="task-move"]').click();
    await page.locator('[data-act="move-target"]:not([disabled])').first().click();
    await page.waitForSelector('.toast');
    assert.equal(await top(), before, `${lang}: the panel did not move`);
    const [panelBottom, toastTop] = await page.evaluate(() => [document.querySelector('.panel')!.getBoundingClientRect().bottom, document.querySelector('.toasts')!.getBoundingClientRect().top]);
    assert.ok(toastTop >= panelBottom, `${lang}: the toasts sit below the panel`);
    // the window's hit-test rectangles cover the panel and the toast where they are now
    // (the renderer reports them in the frame after a change: let two frames pass before reading)
    await page.evaluate(() => new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done))); }));
    const solids = await page.evaluate(() => (window as unknown as { __shiftLayout: { solids: Array<{ y: number; height: number }> } }).__shiftLayout.solids);
    assert.ok(solids.some((r) => r.y <= toastTop + 1 && r.y + r.height >= toastTop + 10), `${lang}: a solid rectangle for the toast`);
    // the move came from the panel with its click; closing the toast comes from the toast with its click
    const req = sent.find((a) => a.type === 'transfer.request');
    assert.equal(req?.ui?.origin, 'panel');
    assert.equal(req?.ui?.click?.trusted, true);
    assert.equal(req?.ui?.click?.detail, 1);
    await page.locator('.toast button.btn--ghost').first().click();
    for (let i = 0; i < 50 && !sent.some((a) => a.type === 'notice.dismiss'); i++) await page.waitForTimeout(20);
    const dis = sent.find((a) => a.type === 'notice.dismiss');
    assert.equal(dis?.ui?.origin, 'toast');
    assert.equal(typeof dis?.ui?.click?.x, 'number');
    assert.ok(validAction(dis), 'what the renderer sends passes the whitelist');
    await page.context().close();
  }

  // the panel opening / closing keeps the toast stack mounted (no remount of the cards)
  {
    const page = await open(`mock=awaiting&view=bar`);
    await page.waitForSelector('.toast');
    await page.evaluate(() => { (document.querySelector('.toasts') as HTMLElement & { __mark?: number }).__mark = 7; });
    await page.locator('[data-act="chip"]').first().click();
    await page.waitForSelector('.panel');
    assert.equal(await page.evaluate(() => (document.querySelector('.toasts') as HTMLElement & { __mark?: number }).__mark), 7, 'same element after the panel opened');
    await page.context().close();
  }

  // a waiting draft marks its target's chip and the peek
  {
    const bar = await open(`mock=drafts&view=bar&toasts=0`);
    assert.equal(await bar.locator('.chip [data-act="draft-marker"]').count(), 1);
    await bar.context().close();
    const peek = await open(`mock=drafts&view=peek`);
    assert.equal(await peek.locator('.peek [data-act="draft-marker"]').count(), 1);
    await peek.context().close();
  }

  // every row has a copy button; the Work thread without a transcript is disabled and says why
  const page = await open(`mock=skipsent&view=account&account=${ACC_C}`);
  const rows = await page.locator('.task').count();
  assert.ok(rows >= 2);
  assert.equal(await page.locator('.task [data-act="task-copy"]').count(), rows, 'one per row');
  const work = page.locator('.task').filter({ hasText: 'Work' });
  assert.equal(await work.locator('[data-act="task-copy"]').isDisabled(), true);
  assert.equal(await work.locator('[data-act="task-copy-wrap"]').getAttribute('title'), 'ההיסטוריה של השיחה הזו לא שמורה במחשב, ולכן אי אפשר להכין לה הנחיה');
  const ok = page.locator('.task').filter({ hasText: 'ממיר יחידות' }).locator('[data-act="task-copy"]');
  await ok.click();
  await page.waitForFunction(() => [...document.querySelectorAll('[data-act="task-copy"]')].some((b) => b.textContent?.includes('הועתק')));
  const clip = await page.evaluate(() => navigator.clipboard.readText().catch(() => null));
  if (clip !== null) assert.match(clip, /handoffs/, 'the built prompt reached the clipboard');
  await page.context().close();
  const pa = await open(`mock=skipsent&view=account&account=${ACC_A}`);
  assert.equal(await pa.locator('.task [data-act="task-copy"]').count(), await pa.locator('.task').count());
  assert.equal(await pa.locator('.task [data-act="task-copy"][data-mode="stored"]').count(), 1, 'the moved conversation copies its stored prompt');
  await pa.context().close();
});

test('main hands an action over: whitelist, one `ui action` line, `ui` stripped, the answer returned', async () => {
  const logs: Array<[string, string, unknown]> = [];
  const got: UiAction[] = [];
  const deps = { log: (l: 'info' | 'error', m: string, d?: unknown) => void logs.push([l, m, d]), dispatch: async (a: UiAction) => { got.push(a); return a.type === 'task.copy_prompt' ? { prompt: 'P', source: 'built' as const } : undefined; } };
  const reply = await handleUiDispatch({ type: 'task.copy_prompt', taskId: 't1', accountId: ACC_A, ui: { origin: 'panel' } }, deps);
  assert.deepEqual(reply, { prompt: 'P', source: 'built' });
  assert.deepEqual(got, [{ type: 'task.copy_prompt', taskId: 't1', accountId: ACC_A }], 'the engine never sees `ui`');
  await handleUiDispatch({ type: 'transfer.skip', transferId: 'tr_1', ui: { origin: 'toast', click } }, deps);
  assert.deepEqual(got[1], { type: 'transfer.skip', transferId: 'tr_1' });
  assert.deepEqual(logs.map((x) => x[1]), ['ui action', 'ui action']);
  assert.deepEqual(logs[1][2], { type: 'transfer.skip', origin: 'toast', transferId: 'tr_1', click });
  // not whitelisted / malformed: not logged, not dispatched
  await handleUiDispatch({ type: 'transfer.skip', transferId: 'tr_1', ui: { origin: 'evil' } }, deps);
  await handleUiDispatch({ type: 'shell.exec' }, deps);
  assert.equal(got.length, 2);
  assert.equal(logs.length, 2);
  // a throwing engine: logged, no answer
  const bad = { ...deps, dispatch: async () => { throw new Error('boom'); } };
  assert.equal(await handleUiDispatch({ type: 'refresh' }, bad), undefined);
  assert.equal(logs.at(-1)![1], 'dispatch failed');
});

test('main refuses a clipboard text it will not write, with a reason (the row then says "Not copied")', () => {
  assert.equal(copyRefusal('short'), null);
  assert.equal(copyRefusal('x'.repeat(COPY_MAX_CHARS)), 'copy.too_long');
  assert.equal(copyRefusal(42), 'copy.failed');
});

test('main.ts hands every renderer action to handleUiDispatch (never straight to the engine)', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(resolve(import.meta.dirname, '..', '..', 'src', 'main', 'main.ts'), 'utf8');
  const handler = src.split('\n').filter((l) => l.includes("'shift:dispatch'"));
  assert.equal(handler.length, 1);
  assert.match(handler[0], /handleUiDispatch\(action, \{ dispatch: \(a\) => engine\.dispatch\(a\), log \}\)/);
  assert.ok(!/stripUi|uiActionLog\(action\)\)/.test(src.replace(/setAuto[\s\S]*?\},/, '')), 'no own copy of the log / strip steps');
  // the only other engine.dispatch are the two of the tray (no renderer actions), which log with origin tray
  const direct = src.split('\n').filter((l) => /engine\.dispatch\(/.test(l) && !l.includes("'shift:dispatch'"));
  assert.deepEqual(direct.map((l) => l.trim()), Array(2).fill('void engine.dispatch(action);'));
  assert.equal(src.split("uiActionLog(action, 'tray')").length - 1, 2);
});

test('16c in the browser: a refused copy shows "לא הועתק", never "הועתק"', { skip: !CHROME ? 'no Chrome / Edge' : false, timeout: 120_000 }, async (t) => {
  const { createServer } = await import('vite');
  const { chromium } = await import('playwright-core');
  const ROOT = resolve(import.meta.dirname, '..', '..');
  const cacheDir = mkdtempSync(join(tmpdir(), 'shift-r16c-vite-'));
  const server = await createServer({ configFile: join(ROOT, 'vite.config.ts'), cacheDir, logLevel: 'silent', clearScreen: false, server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null } });
  await server.listen();
  const addr = server.httpServer!.address();
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(async () => { await browser.close(); await server.close(); rmSync(cacheDir, { recursive: true, force: true }); });
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  // the clipboard refuses every write
  await page.addInitScript(() => { Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')), readText: () => Promise.resolve('') } }); });
  await page.goto(`http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/index.html?mock=skipsent&view=account&account=${ACC_A}&freeze=1`);
  await page.waitForSelector('html[data-ready="1"]', { timeout: 30_000 });
  await page.locator('.task').filter({ hasText: 'museum guide' }).locator('[data-act="task-copy"]').click();
  await page.waitForFunction(() => [...document.querySelectorAll('[data-act="task-copy"]')].some((b) => b.textContent?.includes('לא הועתק')));
  assert.equal(await page.locator('[data-act="task-copy"].is-failed').count(), 1);
  assert.ok(!(await page.locator('[data-act="task-copy"]').allTextContents()).some((x) => x.trim() === 'הועתק'));
});
