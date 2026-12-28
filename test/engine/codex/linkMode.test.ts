import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { linkModeFromConfigText, readHomeComposerMode, readLinkMode } from '../../../src/engine/codex/linkMode.ts';
import { tempDir } from './helpers.ts';

test('linkModeFromConfigText: STEPS_PROSE -> work, everything else -> codex', () => {
  assert.deepEqual(linkModeFromConfigText('model = "x"\nconversationDetailMode = "STEPS_PROSE"\n'), { mode: 'work', detail: 'STEPS_PROSE' });
  assert.deepEqual(linkModeFromConfigText('conversationDetailMode = "STEPS_COMMANDS"'), { mode: 'codex', detail: 'STEPS_COMMANDS' });
  assert.deepEqual(linkModeFromConfigText("conversationDetailMode='STEPS_EXECUTION' # note\r\n"), { mode: 'codex', detail: 'STEPS_EXECUTION' });
  assert.deepEqual(linkModeFromConfigText('model = "x"\n'), { mode: 'codex', detail: null }, 'absent: app default STEPS_COMMANDS');
  assert.deepEqual(linkModeFromConfigText(null), { mode: 'codex', detail: null }, 'unreadable');
  assert.deepEqual(linkModeFromConfigText('conversationDetailMode = "SOMETHING_NEW"'), { mode: 'codex', detail: null });
  assert.deepEqual(linkModeFromConfigText('# conversationDetailMode = "STEPS_PROSE"'), { mode: 'codex', detail: null }, 'comment');
  assert.deepEqual(linkModeFromConfigText('myconversationDetailMode = "STEPS_PROSE"'), { mode: 'codex', detail: null }, 'other key');
  assert.deepEqual(
    linkModeFromConfigText('  conversationDetailMode = "STEPS_PROSE"  \n[mcp_servers.x]\ncommand = "y"\n'),
    { mode: 'work', detail: 'STEPS_PROSE' },
    'key only top-level',
  );
});

// Shape of config.toml (values made up): the app writes its settings under [desktop].
const REAL_LAYOUT = [
  'model = "gpt-5.5"',
  'model_reasoning_effort = "high"',
  'approval_policy = "never"',
  '',
  '[desktop]',
  'theme = "dark"',
  'followUpQueueMode = "queue"',
  '',
  'conversationDetailMode = "STEPS_PROSE"',
  'reducedMotionPreference = "system"',
  '',
  '[plugins."x@y"]',
  'enabled = true',
  '',
  '[mcp_servers.node_repl.env]',
  'NODE_ENV = "production"',
  '',
  "[projects.'c:\\some\\path']",
  'trust_level = "trusted"',
  '',
].join('\n');

test('linkModeFromConfigText: [desktop] table counts, other tables do not', () => {
  assert.deepEqual(linkModeFromConfigText(REAL_LAYOUT), { mode: 'work', detail: 'STEPS_PROSE' }, 'realistic layout');
  assert.deepEqual(linkModeFromConfigText(REAL_LAYOUT.replace(/\n/g, '\r\n')), { mode: 'work', detail: 'STEPS_PROSE' }, 'CRLF');
  assert.deepEqual(
    linkModeFromConfigText(REAL_LAYOUT.replace('conversationDetailMode = "STEPS_PROSE"', "conversationDetailMode = 'STEPS_PROSE'   # set by the app")),
    { mode: 'work', detail: 'STEPS_PROSE' },
    'single quotes + trailing comment',
  );
  assert.deepEqual(linkModeFromConfigText('[ desktop ]\nconversationDetailMode = "STEPS_PROSE"'), { mode: 'work', detail: 'STEPS_PROSE' }, 'spaces in the header');
  assert.deepEqual(linkModeFromConfigText('["desktop"]\nconversationDetailMode = "STEPS_PROSE"'), { mode: 'work', detail: 'STEPS_PROSE' }, 'quoted header');
  // only in another table: ignored
  for (const header of ['[plugins."x@y"]', '[mcp_servers.node_repl.env]', "[projects.'c:\\some\\path']", '[hooks]', '[windows]', '[[profiles]]', '[desktop.something]', '[desktop2]', '["desktop.x"]']) {
    assert.deepEqual(
      linkModeFromConfigText(`model = "x"\n${header}\nconversationDetailMode = "STEPS_PROSE"\n`),
      { mode: 'codex', detail: null },
      `ignored inside ${header}`,
    );
  }
  // a later table ends [desktop]
  assert.deepEqual(
    linkModeFromConfigText('[desktop]\ntheme = "x"\n[windows]\nconversationDetailMode = "STEPS_PROSE"\n'),
    { mode: 'codex', detail: null },
  );
  // both places: [desktop] wins, in either order
  assert.deepEqual(
    linkModeFromConfigText('conversationDetailMode = "STEPS_PROSE"\n[desktop]\nconversationDetailMode = "STEPS_COMMANDS"\n'),
    { mode: 'codex', detail: 'STEPS_COMMANDS' },
  );
  assert.deepEqual(
    linkModeFromConfigText('conversationDetailMode = "STEPS_COMMANDS"\n[desktop]\nconversationDetailMode = "STEPS_PROSE"\n'),
    { mode: 'work', detail: 'STEPS_PROSE' },
  );
  // [desktop] present but without the key: the top-level value is used
  assert.deepEqual(
    linkModeFromConfigText('conversationDetailMode = "STEPS_PROSE"\n[desktop]\ntheme = "x"\n'),
    { mode: 'work', detail: 'STEPS_PROSE' },
  );
});

test('readLinkMode and readHomeComposerMode read the default home, missing files are tolerated', async () => {
  const home = join(tempDir('linkmode'), '.codex');
  assert.deepEqual(await readLinkMode(home), { mode: 'codex', detail: null });
  assert.equal(await readHomeComposerMode(home), null);
  assert.deepEqual(await readLinkMode(null), { mode: 'codex', detail: null });
  assert.equal(await readHomeComposerMode(null), null);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'config.toml'), 'conversationDetailMode = "STEPS_PROSE"\n');
  writeFileSync(join(home, '.codex-global-state.json'), JSON.stringify({ 'electron-persisted-atom-state': { 'home-composer-mode-v1': 'chat' } }));
  assert.deepEqual(await readLinkMode(home), { mode: 'work', detail: 'STEPS_PROSE' });
  assert.equal(await readHomeComposerMode(home), 'chat');
  writeFileSync(join(home, '.codex-global-state.json'), JSON.stringify({ 'electron-persisted-atom-state': { 'home-composer-mode-v1': 'other' } }));
  assert.equal(await readHomeComposerMode(home), null, 'only chat / work');
  writeFileSync(join(home, '.codex-global-state.json'), '{broken');
  assert.equal(await readHomeComposerMode(home), null);
});
