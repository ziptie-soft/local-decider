import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MAX_TRACKED } from '../src/bounded.ts';
import { createHookWatch, HOOK_WAIT_MS } from '../src/hook-watch.ts';

interface Fixture {
  readonly watch: ReturnType<typeof createHookWatch>;
  readonly logs: string[];
  readonly changes: number[];
  /** Move the clock forward and run the timers that come due. */
  advance(ms: number): void;
}

function fixture(): Fixture {
  let now = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let id = 0;
  const logs: string[] = [];
  const changes: number[] = [];
  const watch: ReturnType<typeof createHookWatch> = createHookWatch({
    after: (fn, ms) => {
      const mine = ++id;
      timers.set(mine, { at: now + ms, fn });
      return () => {
        timers.delete(mine);
      };
    },
    log: (message) => logs.push(message),
    onChange: () => changes.push(watch.silent()),
  });
  return {
    watch,
    logs,
    changes,
    advance(ms) {
      now += ms;
      for (const [key, timer] of timers) {
        if (timer.at > now) continue;
        timers.delete(key);
        timer.fn();
      }
    },
  };
}

describe('hook watch', () => {
  it('logs once and counts a terminal that stays silent for 60 s', () => {
    const f = fixture();
    f.watch.launched('term-1');
    f.advance(HOOK_WAIT_MS - 1);
    assert.equal(f.watch.silent(), 0);
    assert.deepEqual(f.logs, []);
    f.advance(1);
    assert.equal(f.watch.silent(), 1);
    assert.deepEqual(f.logs, [
      'local-decider: no agent status from terminal term-1 after 60 s; a PTY wrapper in the shell start-up may hide its hooks (see README, Troubleshooting)',
    ]);
    assert.deepEqual(f.changes, [1]);
  });

  it('says nothing when a status arrives in time', () => {
    const f = fixture();
    f.watch.launched('term-1');
    f.advance(30_000);
    f.watch.seen('term-1');
    f.advance(HOOK_WAIT_MS);
    assert.equal(f.watch.silent(), 0);
    assert.deepEqual(f.logs, []);
    assert.deepEqual(f.changes, []);
  });

  it('clears the count when a late status arrives, and logs a terminal only once', () => {
    const f = fixture();
    f.watch.launched('term-1');
    f.advance(HOOK_WAIT_MS);
    f.watch.seen('term-1');
    assert.equal(f.watch.silent(), 0);
    assert.deepEqual(f.changes, [1, 0]);
    f.watch.launched('term-1');
    f.advance(HOOK_WAIT_MS);
    assert.equal(f.watch.silent(), 1);
    assert.equal(f.logs.length, 1);
  });

  it('ignores a status from a terminal it never saw launch', () => {
    const f = fixture();
    f.watch.seen('term-9');
    assert.deepEqual(f.changes, []);
  });

  it('restarts the wait when a terminal launches again', () => {
    const f = fixture();
    f.watch.launched('term-1');
    f.advance(40_000);
    f.watch.launched('term-1');
    f.advance(40_000);
    assert.equal(f.watch.silent(), 0);
    f.advance(20_000);
    assert.equal(f.watch.silent(), 1);
  });

  it('bounds the terminals it tracks and cancels timers on dispose', () => {
    const f = fixture();
    for (let n = 0; n < MAX_TRACKED + 10; n += 1) f.watch.launched(`term-${String(n)}`);
    f.advance(HOOK_WAIT_MS);
    assert.ok(f.watch.silent() <= MAX_TRACKED);
    const g = fixture();
    g.watch.launched('term-1');
    g.watch.dispose();
    g.advance(HOOK_WAIT_MS);
    assert.equal(g.watch.silent(), 0);
  });
});
