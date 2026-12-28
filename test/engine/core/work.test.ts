// Does a copy of a conversation work: one answer for the moves and for the automatic continue (src/engine/work.ts).
// What each of them asks with: stillWorking.test.ts, ../claude/working.test.ts, ../claude/auto-continue.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workOf, type WorkQuestion, type WorkReader } from '../../../src/engine/work.ts';

const T0 = Date.parse('2030-01-07T10:00:00Z');

/** A provider: a copy has an open turn, its newest turn, and when something was last written into it. */
const says = (o: { open?: true; lastTurnAt?: number; wroteAt?: number } = {}): WorkReader => ({
  turnActivity: () => ({ open: !!o.open, lastTurnAt: o.lastTurnAt ?? null }),
  stillWriting: (_id, since) => o.wroteAt !== undefined && o.wroteAt > (since ?? 0),
});
const work = (q: Partial<WorkQuestion>) => workOf('one', { stoppedAt: null, readers: [says()], ...q });

test('each sign is enough alone; without one it does not work', () => {
  const cases: Array<[string, Partial<WorkQuestion>, ReturnType<typeof workOf>]> = [
    ['nothing', {}, null],
    ['a provider that knows none of it', { readers: [{}] }, null],
    ['the list shows it as running', { running: true }, 'running'],
    ['an open turn', { readers: [says({ open: true })] }, 'running'],
    ['an open turn after a limit', { stoppedAt: T0, readers: [says({ open: true })] }, 'running'],
    ['a turn after the ring', { stoppedAt: T0, rangAt: T0, readers: [says({ lastTurnAt: T0 + 6000 })] }, 'running'],
    ['written into, and no limit stopped it', { readers: [says({ wroteAt: T0 })] }, 'running'],
    ['written into after a limit stopped it', { stoppedAt: T0, readers: [says({ wroteAt: T0 + 6000 })] }, 'finishing'],
  ];
  for (const [what, q, answer] of cases) assert.equal(work(q), answer, what);
});

test('what belongs to the stop or to the ring is no work, and a turn counts only for the one who rang', () => {
  assert.equal(work({ stoppedAt: T0, readers: [says({ wroteAt: T0 + 5000 })] }), null, 'the limit message itself');
  assert.equal(work({ stoppedAt: T0, rangAt: T0, readers: [says({ lastTurnAt: T0 + 5000 })] }), null, 'a stamp of the moment it rang');
  assert.equal(work({ stoppedAt: T0, readers: [says({ lastTurnAt: T0 + 60_000 })] }), null, 'a turn that is over');
});

test('several providers: one that sees it work is enough, and that is said before one that sees it wrap up', () => {
  assert.equal(work({ stoppedAt: T0, readers: [says(), says({ wroteAt: T0 + 6000 })] }), 'finishing');
  assert.equal(work({ stoppedAt: T0, readers: [says({ wroteAt: T0 + 6000 }), says({ open: true })] }), 'running');
});

test('a provider that cannot tell does not keep the others from telling; where nobody hears of it, it throws', () => {
  const broken: WorkReader = { turnActivity: () => { throw new Error('not readable'); } };
  const heard: unknown[] = [];
  const failed = (e: unknown): void => { heard.push((e as Error).message); };
  assert.equal(work({ readers: [broken, says({ open: true })], failed }), 'running');
  assert.equal(work({ readers: [broken, says()], failed }), null);
  assert.deepEqual(heard, ['not readable', 'not readable']);
  assert.throws(() => work({ readers: [broken, says({ open: true })] }), /not readable/);
});
