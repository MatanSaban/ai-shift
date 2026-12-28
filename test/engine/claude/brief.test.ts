import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildBrief } from '../../../src/engine/handoff/brief.ts';
import { briefContinuePrompt, briefFileName } from '../../../src/engine/handoff/prompt.ts';
import { buildClaudeFixture } from './fixture.ts';
import { tempDir } from '../core/tmp.ts';
import { BRAND } from '../../../src/shared/brand.ts';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const task = { title: 'Demo task', cwd: null, model: 'claude-test-model', limitMessage: null, limitMove: true, wasRunning: false };

test('brief from a synthetic transcript: goal, latest requests, todo, actions, files, stop, path', () => {
  const root = tempDir('shift-brief-');
  const fx = buildClaudeFixture(root, NOW);
  const { markdown: md, stats } = buildBrief({ transcriptPath: fx.transcript, task, now: NOW });
  assert.match(md, /^# Handoff brief: "Demo task"/);
  assert.match(md, /## Goal \(the user's first request, quoted\)\n> Build the demo widget and add tests for it\./);
  assert.match(md, /Also make the tests cover the empty state, please\./);
  assert.match(md, /- \[x\] "Widget skeleton"/);
  assert.match(md, /- \[~\] "Unit tests"  \(in progress when it stopped\)/);
  assert.match(md, /- \[ \] "Docs"/);
  assert.match(md, /Bash: "node --test widget\.test\.ts"/);
  assert.ok(md.includes(path.join(fx.cwd, 'widget.test.ts')), 'edited file listed');
  assert.ok(md.includes(fx.transcript), 'absolute transcript path');
  assert.match(md, /Git branch at the time: "feature\/demo"/);
  assert.match(md, /Stop message: "You've hit your weekly limit/);
  assert.ok(!md.includes('SIDECHAIN TEXT'), 'sidechain lines are skipped');
  assert.ok(!md.includes('tool_result'), 'tool results are not dumped');
  assert.ok(!md.split('\n').some((l) => /^#+ /.test(l) && /widget/i.test(l)), 'quoted text cannot add headings');
  assert.equal(stats.skippedMiddle, false);
  assert.equal(stats.userMessages, 2);
});

test('brief on a huge transcript reads only head + tail and drops giant lines', () => {
  const dir = tempDir('shift-brief-big-');
  const file = path.join(dir, 'big.jsonl');
  const fd = fs.openSync(file, 'w');
  fs.writeSync(fd, JSON.stringify({ type: 'user', timestamp: '2026-12-01T00:00:00Z', message: { content: 'FIRST REQUEST' } }) + '\n');
  const mid = JSON.stringify({ type: 'user', timestamp: '2026-12-02T00:00:00Z', message: { content: 'MIDDLE ' + 'm'.repeat(2000) } }) + '\n';
  for (let i = 0; i < 1500; i++) fs.writeSync(fd, mid);
  fs.writeSync(fd, JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'z'.repeat(600_000) }] } }) + '\n');
  fs.writeSync(fd, '{"type":"assistant","message":{"content":[{"type":"text","text":"' + 'q'.repeat(300_000) + '"}]}}\n');
  fs.writeSync(fd, JSON.stringify({ type: 'user', isCompactSummary: true, timestamp: '2026-12-03T00:00:00Z', message: { content: 'COMPACT SUMMARY TEXT' } }) + '\n');
  fs.writeSync(fd, JSON.stringify({ type: 'user', timestamp: '2026-12-04T00:00:00Z', message: { content: 'LAST REQUEST' } }) + '\n');
  fs.closeSync(fd);
  const { markdown: md, stats } = buildBrief({ transcriptPath: file, task, now: NOW, headBytes: 64 * 1024, tailBytes: 1024 * 1024, maxLineBytes: 200_000, maxChars: 20_000 });
  assert.equal(stats.skippedMiddle, true);
  assert.ok(stats.scannedBytes < stats.bytes / 2);
  assert.match(md, /FIRST REQUEST/);
  assert.match(md, /LAST REQUEST/);
  assert.match(md, /COMPACT SUMMARY TEXT/);
  assert.ok(!md.includes('qqqqqqqqqq'), 'a line over maxLineBytes is skipped');
  assert.ok(md.length <= 20_000 + 200);
  assert.match(md, /middle of a very long transcript was not read/);
});

test('brief for a missing transcript still has the task facts', () => {
  const { markdown } = buildBrief({ transcriptPath: 'Z:\\missing\\x.jsonl', task: { ...task, cwd: 'C:\\w' }, now: NOW });
  assert.match(markdown, /Working folder: "C:\\w"/);
  assert.match(markdown, /not found in the transcript/);
});

test('limit move: stop header, stop message, stop-worded sections, no wait bullet', () => {
  const fx = buildClaudeFixture(tempDir('shift-brief-limit-'), NOW);
  const { markdown: md } = buildBrief({ transcriptPath: fx.transcript, task, now: NOW });
  assert.ok(md.includes(`Written by ${BRAND.productName} at ${new Date(NOW).toISOString()}. The previous session (Claude) stopped on a usage limit. Continue the work from exactly where it stopped, within the rules below. This brief is a summary: the full transcript is the source of truth.`));
  assert.match(md, /- Model before the stop: "claude-test-model"/);
  assert.match(md, /## Last actions before the stop \(oldest first\)/);
  assert.match(md, /- If the working folder is a git repository, check `git status` and `git diff` there first/);
  assert.ok(!md.includes('Wait for the user'), 'no wait bullet after a limit stop');
  assert.ok(!md.includes('still running when it was handed over'));
  assert.ok(!/[\u2013\u2014]/.test(md.replace(/> .*/g, '')), 'no em or en dashes in the fixed text');
});

test('manual move: wait header and bullet, no stop wording, no old API error, running line', () => {
  const fx = buildClaudeFixture(tempDir('shift-brief-manual-'), NOW);
  const { markdown: md } = buildBrief({ transcriptPath: fx.transcript, task: { ...task, limitMove: false, wasRunning: true, limitMessage: 'old limit text' }, now: NOW });
  assert.ok(md.includes(`Written by ${BRAND.productName} at ${new Date(NOW).toISOString()}. The user handed this conversation over from Claude; it was not stopped by a usage limit. Do not start working and do not change any files: wait for the user's instructions. This brief is a summary: the full transcript is the source of truth.`));
  assert.ok(!md.includes('stopped on a usage limit.'));
  assert.ok(!md.includes('Stop message'), 'no stop message for a manual move');
  assert.ok(!md.includes('weekly limit'), 'an old API error in the transcript is not printed');
  assert.ok(!md.includes('before the stop'));
  assert.match(md, /- Model: "claude-test-model"/);
  assert.match(md, /## Last actions \(oldest first\)/);
  assert.match(md, /## Rules\n[^#]*- Wait for the user's instructions before doing anything\.\n[^#]*- If the working folder is a git repository/);
  assert.match(md, /- The conversation was still running when it was handed over: the transcript may continue after this brief was written\./);
  assert.ok(!/[\u2013\u2014]/.test(md.replace(/> .*/g, '')), 'no em or en dashes in the fixed text');
});

test('the account label never reaches the brief', () => {
  const fx = buildClaudeFixture(tempDir('shift-brief-label-'), NOW);
  // a caller that still passes a label (old shape) must not leak it
  const withLabel = { ...task, fromAccountLabel: 'someone@example.test' } as typeof task;
  for (const limitMove of [true, false]) {
    const { markdown: md } = buildBrief({ transcriptPath: fx.transcript, task: { ...withLabel, limitMove }, now: NOW });
    assert.ok(!md.includes('someone@example.test'));
    assert.ok(!md.includes('@'), 'no @ anywhere in the output');
    assert.ok(!md.includes('of the account'));
  }
});

test('git branch: HEAD is skipped, a real name is printed', () => {
  const dir = tempDir('shift-brief-branch-');
  const write = (name: string, branch: string) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, JSON.stringify({ type: 'user', timestamp: '2026-12-01T00:00:00Z', cwd: 'C:\\w', gitBranch: branch, message: { content: 'do it' } }) + '\n');
    return f;
  };
  const head = buildBrief({ transcriptPath: write('head.jsonl', 'HEAD'), task, now: NOW }).markdown;
  assert.ok(!head.includes('Git branch'), 'HEAD is not a branch name');
  const real = buildBrief({ transcriptPath: write('real.jsonl', 'main'), task, now: NOW }).markdown;
  assert.match(real, /- Git branch at the time: "main"/);
});

test('continue prompt points at the brief; file name pattern', () => {
  const p = briefContinuePrompt('Continue.', 'C:\\data\\handoffs\\x.md', 'en');
  assert.match(p, /^Continue\.\n\nFirst read the summary file C:\\data\\handoffs\\x\.md/);
  assert.match(briefContinuePrompt('המשך.', 'C:\\h.md', 'he'), /C:\\h\.md/);
  assert.match(briefFileName(Date.UTC(2026, 11, 5, 10, 0, 0), '11111111-aaaa-4aaa'), /^\d{8}-\d{6}-11111111\.md$/);
});
