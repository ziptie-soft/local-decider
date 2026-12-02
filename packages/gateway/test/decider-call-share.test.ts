import {
  parsePolicy,
  type DecideRequest,
  type Mode,
  type ShadowRecord,
} from '@ziptie-soft/local-decider-core';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { Decider } from '../src/decider.ts';
import type { LogStore } from '../src/log-store.ts';
import { defaultPolicyDir, type LoadedPolicy } from '../src/policies.ts';
import { computeStats } from '../src/stats.ts';
import { FakeEngine, tempLog } from './helpers.ts';

function policies(mode: Mode, ttlSeconds = 0): Map<string, LoadedPolicy> {
  const source = join(defaultPolicyDir(), 'permission.yaml');
  const policy = parsePolicy(readFileSync(source, 'utf8'));
  const base = { ...policy, cache: { ttlSeconds } };
  return new Map([
    ['permission', { policy: base, mode, source }],
    ['other', { policy: { ...base, id: 'other' }, mode, source }],
  ]);
}

function slowEngine(ms: number): FakeEngine {
  const engine = new FakeEngine({ allow: 0.97, ask: 0.02, deny: 0.01 });
  const inner = engine.respond;
  engine.respond = async (r, s) => {
    await sleep(ms);
    return inner(r, s);
  };
  return engine;
}

function setup(mode: Mode, engine: FakeEngine): { decider: Decider; log: LogStore } {
  const log = tempLog();
  const decider = new Decider({ engine, policies: policies(mode), log, decisionTimeoutMs: 2000 });
  return { decider, log };
}

const signal = (): AbortSignal => new AbortController().signal;

/** The same tool call as two clients see it: another harness, other state, one call id. */
function claude(id = 'toolu_1'): DecideRequest {
  return {
    harness: 'claude-code',
    input: { project: '/p', tool: 'Bash', request: { command: 'ls' }, history: 'user: list' },
    call: { id },
  };
}

function orca(id = 'toolu_1'): DecideRequest {
  return {
    harness: 'orca',
    input: { project: '/p', tool: 'Bash', request: { command: 'ls -la' }, history: 'orca: list' },
    call: { id },
  };
}

/** The request without its call id: nothing is shared. */
function bare(request: DecideRequest): DecideRequest {
  const { call: _call, ...rest } = request;
  return rest;
}

function decisions(log: LogStore): ShadowRecord[] {
  return log.read().filter((r): r is ShadowRecord => r.kind === 'decision');
}

describe('one engine answer per tool call and policy', () => {
  it('shares a running engine call between clients of one call id', async () => {
    const engine = slowEngine(40);
    const { decider, log } = setup('act', engine);
    const [first, second] = await Promise.all([
      decider.decide('permission', claude(), signal()),
      decider.decide('permission', orca(), signal()),
    ]);
    assert.equal(engine.requests.length, 1);
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.deepEqual(second.answers, first.answers);
    const rows = decisions(log);
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map((r) => [r.harness, r.sharedCall]),
      [
        ['claude-code', undefined],
        ['orca', true],
      ],
    );
    assert.equal(rows[1]?.queueMs, undefined);
  });

  it('reuses finished answers for a later request and marks it cached', async () => {
    const engine = slowEngine(0);
    const { decider, log } = setup('act', engine);
    const first = await decider.decide('permission', claude(), signal());
    const second = await decider.decide('permission', orca(), signal());
    assert.equal(engine.requests.length, 1);
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.equal(second.latencyMs, 0);
    assert.equal(second.enforced, true);
    assert.equal(decisions(log)[1]?.sharedCall, true);
    assert.equal(decisions(log)[0]?.sharedCall, undefined);
  });

  it('applies the second caller own mode', async () => {
    const engine = slowEngine(0);
    const { decider } = setup('act', engine);
    await decider.decide('permission', claude(), signal());
    decider.setMode('permission', 'shadow');
    const second = await decider.decide('permission', orca(), signal());
    assert.equal(second.cached, true);
    assert.equal(second.mode, 'shadow');
    assert.equal(second.enforced, false);
  });

  it('does not share across policies or call ids, nor without a call id', async () => {
    const engine = slowEngine(0);
    const { decider } = setup('act', engine);
    await decider.decide('permission', claude(), signal());
    await decider.decide('other', orca(), signal());
    await decider.decide('permission', orca('toolu_2'), signal());
    await decider.decide('permission', bare(orca()), signal());
    assert.equal(engine.requests.length, 4);
  });

  it('does not share a failed engine call with a later request', async () => {
    const engine = slowEngine(0);
    const inner = engine.respond;
    engine.respond = (r, s) => {
      if (engine.requests.length === 1) {
        throw new Error('engine broke');
      }
      return inner(r, s);
    };
    const { decider } = setup('act', engine);
    const failed = await decider.decide('permission', claude(), signal());
    assert.equal(failed.error, 'engine broke');
    const again = await decider.decide('permission', orca(), signal());
    assert.equal(again.error, undefined);
    assert.equal(again.cached, false);
    assert.equal(engine.requests.length, 2);
  });

  it('keeps the shared call running when the first caller gives up', async () => {
    const engine = slowEngine(60);
    const { decider } = setup('act', engine);
    const leaver = new AbortController();
    const first = decider.decide('permission', claude(), leaver.signal);
    await sleep(10);
    const second = decider.decide('permission', orca(), signal());
    await sleep(10);
    leaver.abort();
    const [gone, kept] = await Promise.all([first, second]);
    assert.ok(gone.error !== undefined);
    assert.equal(kept.error, undefined);
    assert.equal(kept.cached, true);
    assert.equal(engine.requests.length, 1);
  });

  it('does not abort the shared call when the joiner gives up', async () => {
    const engine = slowEngine(60);
    const { decider } = setup('act', engine);
    const first = decider.decide('permission', claude(), signal());
    await sleep(10);
    const leaver = new AbortController();
    const second = decider.decide('permission', orca(), leaver.signal);
    await sleep(10);
    leaver.abort();
    const [kept, gone] = await Promise.all([first, second]);
    assert.equal(kept.error, undefined);
    assert.ok(gone.error !== undefined);
    assert.equal(engine.requests.length, 1);
    const later = await decider.decide('permission', orca(), signal());
    assert.equal(later.cached, true);
    assert.equal(engine.requests.length, 1);
  });

  it('lets a joiner with a larger budget run its own call after the first was refused', async () => {
    const engine = slowEngine(20);
    const inner = engine.respond;
    const gate = Promise.withResolvers<void>();
    let hold = false;
    engine.respond = async (r, s) => {
      if (hold) {
        await gate.promise;
      }
      return inner(r, s);
    };
    const { decider } = setup('act', engine);
    // Prime the mean engine time, then keep the slot busy with an unrelated request.
    await decider.decide('permission', bare(claude('toolu_0')), signal());
    hold = true;
    const busy = decider.decide('permission', bare(orca('toolu_busy')), signal());
    await sleep(5);
    const first = decider.decide('permission', { ...claude(), budgetMs: 1 }, signal());
    const second = decider.decide('permission', { ...orca(), budgetMs: 5000 }, signal());
    await sleep(5);
    gate.resolve();
    const [refused, answered] = await Promise.all([first, second, busy]);
    assert.equal(refused.error, 'engine busy (503)');
    assert.equal(answered.error, undefined);
    assert.equal(answered.cached, false);
    assert.equal(engine.requests.length, 3);
    const third = await decider.decide('permission', orca(), signal());
    assert.equal(third.cached, true);
    assert.equal(engine.requests.length, 3);
  });

  it('gives a joiner whose own signal fired its own timeout, with no second call', async () => {
    const engine = slowEngine(60);
    const { decider } = setup('act', engine);
    const first = decider.decide('permission', claude(), signal());
    await sleep(5);
    const second = await decider.decide('permission', orca(), AbortSignal.timeout(10));
    assert.equal(second.error, 'decision timed out');
    assert.equal((await first).error, undefined);
    assert.equal(engine.requests.length, 1);
  });

  it('counts a shared request once in stats', async () => {
    const engine = slowEngine(0);
    const { decider, log } = setup('act', engine);
    await decider.decide('permission', claude(), signal());
    await decider.decide('permission', orca(), signal());
    await decider.decide('permission', claude('toolu_2'), signal());
    const [stats] = computeStats(log.read());
    assert.equal(decisions(log).length, 3);
    assert.equal(stats?.decisions, 2);
  });
});
