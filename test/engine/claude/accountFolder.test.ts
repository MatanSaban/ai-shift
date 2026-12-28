// The folder that AI-Shift makes for a Claude account holds more than its sign-in, and a disconnect deletes all of
// it. So whoever reads what is kept, or is asked before a disconnect, or reads the README, is told what lies there.
// Pretend machine, the launcher only records.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createClaudeProvider } from '../../../src/engine/claude/index.ts';
import { seatDirFor } from '../../../src/engine/claude/seats.ts';
import { createRecordingLauncher } from '../../../src/engine/launchers.ts';
import { dictionaries } from '../../../src/renderer/i18n.ts';
import { BRAND } from '../../../src/shared/brand.ts';
import { tempDir } from '../core/tmp.ts';
import { ACC_B, buildClaudeFixture, signInSeat } from './fixture.ts';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const accB = `claude:${ACC_B.slice(0, 8)}`;
const TEXT = dictionaries();
const README = fs.readFileSync(path.join(import.meta.dirname, '../../../README.md'), 'utf8').replace(/\s+/g, ' ');

/** What lies in the folder of an account beside its sign-in, and the words for it. By the documentation of Claude Code. */
const ALSO_THERE: { files: string[]; he: RegExp; en: RegExp }[] = [
  { files: ['settings.json', 'CLAUDE.md', `settings.json.${BRAND.packageName}-${NOW}.bak`], he: /הגדרות Claude|ההגדרות שלו ב-Claude/, en: /Claude settings|settings that a Claude account has/ },
  { files: ['history.jsonl'], he: /רשימת ההודעות שהוקלדו/, en: /list of (typed prompts|the prompts you typed)/ },
  { files: ['file-history/session/text@v1'], he: /גרסאות קודמות של קבצים/, en: /earlier versions of (changed files|the files it changed)/ },
];

async function setup(t: { after(fn: () => unknown): void }) {
  const fx = buildClaudeFixture(tempDir('shift-folder-'), NOW);
  const dataDir = path.join(fx.root, 'shift');
  const seat = seatDirFor(dataDir, ACC_B);
  const put = (rel: string, text: string): void => {
    const p = path.join(seat, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  };
  signInSeat(seat);
  const launcher = createRecordingLauncher();
  const start = async () => {
    const p = createClaudeProvider({ dataDir, env: fx.env, now: () => NOW, log: () => {}, launcher, onChange: () => {} },
      { probe: fx.probe, trust: fx.trust, homeClaudeDir: fx.homeClaudeDir, watch: false, cliUsage: { enabled: false } });
    t.after(() => p.stop());
    await p.start();
    await p.ready();
    return p;
  };
  return { fx, seat, put, launcher, start };
}

test('what a disconnect deletes with the sign-in is named in About, in the question before it and in the README', async (t) => {
  const s = await setup(t);
  for (const { files } of ALSO_THERE) for (const f of files) s.put(f, 'only here');
  const p = await s.start();
  const mine = () => ['settings.json', 'CLAUDE.md'].map((f) => fs.readFileSync(path.join(s.fx.homeClaudeDir, f), 'utf8'));
  const before = mine();
  for (const { files } of ALSO_THERE) for (const f of files) assert.equal(fs.readFileSync(path.join(s.seat, f), 'utf8'), 'only here', f);

  assert.equal(await p.disconnectAccount!(accB), null);
  assert.equal(fs.existsSync(s.seat), false);
  assert.deepEqual(mine(), before, "the user's own settings stay");

  for (const { files, he, en } of ALSO_THERE) {
    for (const key of ['data.kept', 'account.disconnect_confirm_claude'] as const) {
      assert.match(TEXT.he[key], he, `${key}: ${files[0]}`);
      assert.match(TEXT.en[key], en, `${key}: ${files[0]}`);
    }
    for (const part of ['## What it reads, keeps and hands over', '## Uninstall']) {
      const text = README.slice(README.indexOf(`${part} `)).split(' ## ')[0];
      assert.ok(text.startsWith(part), part);
      assert.match(text, en, `${part}: ${files[0]}`);
    }
  }
});

test('a folder with conversations stays, and the message says how the account can be connected again: that way works', async (t) => {
  const s = await setup(t);
  s.put('projects/demo/a.jsonl', '{}');
  const p = await s.start();
  const kept = path.join(s.seat, 'projects');
  assert.equal(await p.disconnectAccount!(accB), kept);
  await assert.rejects(p.connectSeat(accB), /surface\.cli_links/, 'the folder is in the way of the link');

  for (const d of Object.values(TEXT)) assert.match(d['notice.disconnect_kept'], /\{folder\}\..+ projects .+Claude/);
  fs.renameSync(path.join(kept, 'demo'), path.join(s.fx.homeClaudeDir, 'projects', 'demo'));
  await p.connectSeat(accB);
  assert.equal(s.launcher.calls.length, 1, 'the sign-in opens');
  assert.equal(fs.readFileSync(path.join(kept, 'demo', 'a.jsonl'), 'utf8'), '{}', 'the conversation, through the link');
});
