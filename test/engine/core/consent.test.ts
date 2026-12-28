// The first move that hands a conversation to another company asks once, names the company and what goes over, and
// writes and opens nothing before the yes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dictionaries } from '../../../src/renderer/i18n.ts';
import { validAction } from '../../../src/main/actions.ts';
import { account, task } from './helpers.ts';
import { A, B, blocked, CX, CX2, limited, MIN, passes, setup, T0, until, type Setup } from './fake.ts';

const question = (s: Setup) => s.notices().filter((n) => n.id.startsWith('consent-'));
const yes = (s: Setup, consent?: 'claude' | 'codex') => s.act({ type: 'transfer.confirm', transferId: String(question(s)[0].params!.transferId), ...(consent ? { consent } : {}) });

test('the first move from Claude to Codex: a question with the name of the company; nothing is written or opened before the yes', async (t) => {
  const s = setup(t, { targets: [B, CX] });
  await s.engine.start();
  await s.move(CX);
  await passes();
  assert.deepEqual([s.tr()?.state, s.tr()?.detail], ['pending', 'transfer.consent']);
  assert.deepEqual([s.moved(), s.briefs()], [0, []], 'no brief, nothing sent');
  assert.equal(question(s).length, 1);
  const n = question(s)[0];
  assert.equal(n.text, 'notice.consent');
  assert.deepEqual(n.params, { task: 'Task one', account: A, accountId: A, to: CX, transferId: s.tr()!.id, company: 'OpenAI', consent: 'codex' });

  await yes(s, 'codex');
  assert.equal(s.codex.moved.length, 1);
  assert.equal(s.briefs().length, 1);
  assert.equal(question(s).length, 0);
  assert.equal(s.state().activity.filter((x) => x.text === 'activity.company_agreed' && x.params?.company === 'OpenAI').length, 1);
});

test('asked once per company: not for the next move, not after a restart; the other company has its own question', async (t) => {
  const lists = () => ({ claude: [account(A, { tasks: [task('one', A), task('two', A), task('three', A)] }), account(B)], codex: [account(CX, { tasks: [task('back', CX)] })] });
  const s = setup(t, { targets: [B, CX], ...lists() });
  await s.engine.start();
  await s.move(CX);
  await yes(s, 'codex');
  await s.act({ type: 'transfer.sent', transferId: s.tr('one')!.id });
  await s.move(CX, 'two');
  await until(() => s.codex.moved.length === 2, 'the second move, without a question');
  await s.act({ type: 'transfer.sent', transferId: s.tr('two')!.id });
  await s.engine.stop();
  assert.deepEqual(Object.keys(s.stored().agreed ?? {}), ['codex']);

  const again = setup(t, { dir: s.dir, now: s.clock.now + MIN, ...lists() });
  await again.engine.start();
  await again.move(CX, 'three');
  await until(() => again.codex.moved.length === 1, 'the third move, without a question');
  // from Codex to Claude: the brief goes to Anthropic, that is another question
  await again.move(B, 'back', CX);
  await passes();
  assert.deepEqual([again.claude.moved.length, question(again).map((n) => n.params?.company)], [0, ['Anthropic']]);
  await yes(again, 'claude');
  assert.equal(again.claude.moved.length, 1);
});

test('between accounts of one company nothing is asked', async (t) => {
  const s = setup(t, { targets: [B, CX, CX2], codex: [account(CX, { tasks: [task('cx', CX)] }), account(CX2, { origin: 'added' })] });
  await s.engine.start();
  await s.move(B);
  await s.move(CX2, 'cx', CX);
  await until(() => s.claude.moved.length === 1 && s.codex.moved.length === 1, 'both moves');
  assert.equal(question(s).length, 0);
});

test('a yes that does not name the company of the question is none: it asks again', async (t) => {
  const s = setup(t, { targets: [CX] });
  await s.engine.start();
  await s.move(CX);
  const first = question(s)[0].id;
  s.clock.now += 1;
  await yes(s); // e.g. the "Move" button of an older card
  assert.deepEqual([s.moved(), question(s).length], [0, 1]);
  assert.notEqual(question(s)[0].id, first, 'a new id: the page does not show an answered card again');
  s.clock.now += 1;
  await yes(s, 'claude');
  assert.deepEqual([s.moved(), question(s).length, s.tr()?.state], [0, 1, 'pending']);
  await s.engine.stop();
  assert.deepEqual(s.stored().agreed, {});
});

test('no: the move is cancelled, nothing was written, and the next one asks again', async (t) => {
  const s = setup(t, { targets: [CX] });
  await s.engine.start();
  await s.move(CX);
  await s.act({ type: 'notice.dismiss', id: question(s)[0].id });
  assert.deepEqual([s.tr()?.state, question(s).length, s.moved(), s.briefs()], ['cancelled', 0, 0, []]);
  await s.move(CX);
  assert.equal(question(s).length, 1);
  await s.act({ type: 'transfer.cancel', transferId: String(question(s)[0].params!.transferId) });
  assert.deepEqual([question(s).length, s.moved()], [0, 0]);
});

test('after a stop on a limit there is one question, not two, and it says what happened', async (t) => {
  const s = setup(t, { targets: [CX], claude: [account(A, { usage: blocked(), tasks: [limited('one', A, T0 - MIN)] })] });
  await s.engine.start();
  await until(() => s.notices().length > 0, 'the question');
  await passes();
  assert.deepEqual(s.notices().map((n) => n.text), ['notice.consent_limit']);
  assert.equal(s.tr()?.state, 'pending');
  await yes(s, 'codex');
  assert.equal(s.codex.moved.length, 1);
});

test('"move by itself": no countdown runs towards a company that was not agreed to; after the yes the next one counts down', async (t) => {
  const s = setup(t, {
    targets: [CX], settings: { transfer: { onLimit: 'auto', countdownSec: 20 } },
    claude: [account(A, { usage: blocked(), tasks: [limited('one', A, T0 - MIN), task('two', A)] })],
  });
  await s.engine.start();
  await until(() => question(s).length === 1, 'the question');
  s.clock.now += 5 * MIN;
  await passes();
  assert.deepEqual([s.tr()?.state, s.moved()], ['pending', 0], 'time alone decides nothing');
  await yes(s, 'codex');
  assert.equal(s.codex.moved.length, 1);
  await s.act({ type: 'transfer.sent', transferId: s.tr('one')!.id });
  Object.assign(s.task('two'), limited('two', A, s.clock.now));
  s.changed();
  await until(() => s.tr('two')?.state === 'countdown', 'the countdown');
  s.clock.now += 21_000;
  await until(() => s.codex.moved.length === 2, 'the move');
  assert.equal(question(s).length, 0);
});

test('the user said yes to a Claude account, and it filled up meanwhile: no other account gets the conversation without a new yes', async (t) => {
  const s = setup(t, { targets: [B, CX], claude: [account(A, { usage: blocked(), tasks: [limited('one', A, T0 - MIN)] }), account(B)] });
  await s.engine.start();
  await until(() => s.notices('notice.limit').length === 1, 'the limit question');
  assert.equal(s.tr()?.toAccountId, B);
  s.claude.list[1] = account(B, { usage: blocked() });
  s.changed();
  await s.act({ type: 'transfer.confirm', transferId: s.tr()!.id });
  await passes();
  assert.deepEqual([s.moved(), s.tr()?.state, s.tr()?.toAccountId], [0, 'pending', CX]);
  assert.deepEqual(s.notices().map((n) => n.text), ['notice.consent_limit']);
});

test('the same with a third Claude account: the plain question again', async (t) => {
  const C = 'claude:cccc';
  const s = setup(t, { targets: [B, C], claude: [account(A, { usage: blocked(), tasks: [limited('one', A, T0 - MIN)] }), account(B), account(C)] });
  await s.engine.start();
  await until(() => s.notices('notice.limit').length === 1, 'the limit question');
  const first = s.notices()[0].id;
  s.claude.list[1] = account(B, { usage: blocked() });
  s.changed();
  await s.act({ type: 'transfer.confirm', transferId: s.tr()!.id });
  await passes();
  assert.deepEqual([s.moved(), s.tr()?.state, s.tr()?.toAccountId], [0, 'pending', C]);
  assert.deepEqual(s.notices().map((n) => [n.text, n.params?.to]), [['notice.limit', C]]);
  assert.notEqual(s.notices()[0].id, first);
  await s.act({ type: 'transfer.confirm', transferId: s.tr()!.id });
  assert.deepEqual(s.claude.moved.map((m) => m.to), [C]);
});

test('an open question survives a restart, and its answer still counts', async (t) => {
  const s = setup(t, { targets: [CX] });
  await s.engine.start();
  await s.move(CX);
  await s.engine.stop();
  assert.equal(s.stored().transfers[0].askCompany, 'codex');
  const again = setup(t, { dir: s.dir, now: s.clock.now + 60 * MIN });
  await again.engine.start();
  await passes();
  assert.deepEqual([again.tr()?.state, question(again).length, again.moved()], ['pending', 1, 0]);
  await yes(again, 'codex');
  assert.equal(again.codex.moved.length, 1);
});

test('the texts name the company, what goes over and where the whole conversation lies, in both languages', () => {
  for (const [lang, d] of Object.entries(dictionaries())) {
    for (const key of ['notice.consent', 'notice.consent_limit']) {
      for (const p of ['{task}', '{to}', '{company}']) assert.ok(d[key].includes(p), `${lang} ${key} ${p}`);
    }
    for (const key of ['consent.what', 'consent.once', 'consent.yes', 'consent.no', 'move.what.same', 'move.what.codex', 'move.what.company', 'move.what.codex_added', 'transfer.consent', 'activity.company_agreed']) assert.ok(d[key], `${lang} ${key}`);
    assert.ok(d['consent.what'].includes('{company}'));
  }
});

test('the page can only name one of the two companies', () => {
  const id = 'tr_0badcafe';
  for (const consent of [undefined, 'claude', 'codex']) assert.equal(validAction({ type: 'transfer.confirm', transferId: id, consent }), true, String(consent));
  for (const consent of ['OpenAI', '', 1, null, {}, ['codex']]) assert.equal(validAction({ type: 'transfer.confirm', transferId: id, consent }), false, JSON.stringify(consent));
});
