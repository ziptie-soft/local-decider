import {
  parsePolicy,
  type DecideRequest,
  type Harness,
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
import { FakeEngine, tempLog } from './helpers.ts';

function policies(): Map<string, LoadedPolicy> {
  const source = join(defaultPolicyDir(), 'permission.yaml');
  const base = { ...parsePolicy(readFileSync(source, 'utf8')), cache: { ttlSeconds: 0 } };
  return new Map([
    ['permission', { policy: base, mode: 'act', source }],
    ['other', { policy: { ...base, id: 'other' }, mode: 'act', source }],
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

function setup(engine: FakeEngine): { decider: Decider; log: LogStore; clock: { ms: number } } {
  const log = tempLog();
  const clock = { ms: 1_000_000 };
  const decider = new Decider({
    engine,
    policies: policies(),
    log,
    decisionTimeoutMs: 2000,
    now: () => new Date(clock.ms),
  });
  return { decider, log, clock };
}

const signal = (): AbortSignal => new AbortController().signal;

/** A finished turn as one client sees it: its own state, the pane's turn key. */
function turnOf(harness: Harness, key = 'pane_1'): DecideRequest {
  return {
    harness,
    input: { project: '/p', tool: 'Bash', request: { command: harness }, history: harness },
    turn: { key },
  };
}

function withCall(harness: Harness, id: string): DecideRequest {
  return { ...turnOf(harness), call: { id } };
}

function bare(harness: Harness): DecideRequest {
  const { turn: _turn, ...rest } = turnOf(harness);
  return rest;
}

function decisions(log: LogStore): ShadowRecord[] {
  return log.read().filter((r): r is ShadowRecord => r.kind === 'decision');
}

describe('one engine answer per agent turn and policy', () => {
  for (const [first, second] of [
    ['claude-code', 'orca'],
    ['orca', 'claude-code'],
  ] as const) {
    it(`reuses ${first}'s answer for ${second} and logs it as shared`, async () => {
      const engine = slowEngine(0);
      const { decider, log } = setup(engine);
      const a = await decider.decide('permission', turnOf(first), signal());
      const b = await decider.decide('permission', turnOf(second), signal());
      assert.equal(engine.requests.length, 1);
      assert.equal(a.cached, false);
      assert.equal(b.cached, true);
      assert.equal(b.enforced, true);
      assert.deepEqual(b.answers, a.answers);
      assert.deepEqual(
        decisions(log).map((r) => [r.harness, r.cached, r.sharedCall]),
        [
          [first, false, undefined],
          [second, true, true],
        ],
      );
    });
  }

  it('joins a running call of another harness', async () => {
    const engine = slowEngine(40);
    const { decider } = setup(engine);
    const [a, b] = await Promise.all([
      decider.decide('permission', turnOf('claude-code'), signal()),
      decider.decide('permission', turnOf('orca'), signal()),
    ]);
    assert.equal(engine.requests.length, 1);
    assert.equal(a.cached, false);
    assert.equal(b.cached, true);
  });

  it('counts a joiner as having reused the turn answers', async () => {
    const engine = slowEngine(40);
    const { decider } = setup(engine);
    await Promise.all([
      decider.decide('permission', turnOf('claude-code'), signal()),
      decider.decide('permission', turnOf('orca'), signal()),
    ]);
    const next = await decider.decide('permission', turnOf('orca'), signal());
    assert.equal(next.cached, false);
    assert.equal(engine.requests.length, 2);
  });

  it('does not join a running call of the same harness', async () => {
    const engine = slowEngine(40);
    const { decider } = setup(engine);
    await Promise.all([
      decider.decide('permission', turnOf('claude-code'), signal()),
      decider.decide('permission', turnOf('claude-code'), signal()),
    ]);
    assert.equal(engine.requests.length, 2);
  });

  it('runs the same harness twice with one key', async () => {
    const engine = slowEngine(0);
    const { decider } = setup(engine);
    await decider.decide('permission', turnOf('claude-code'), signal());
    await decider.decide('permission', turnOf('claude-code'), signal());
    assert.equal(engine.requests.length, 2);
  });

  it('does not reuse an answer after 20 s', async () => {
    const engine = slowEngine(0);
    const { decider, clock } = setup(engine);
    await decider.decide('permission', turnOf('claude-code'), signal());
    clock.ms += 20_001;
    const late = await decider.decide('permission', turnOf('orca'), signal());
    assert.equal(late.cached, false);
    assert.equal(engine.requests.length, 2);
  });

  it('lets a third harness reuse, but a harness only once', async () => {
    const engine = slowEngine(0);
    const { decider } = setup(engine);
    await decider.decide('permission', turnOf('claude-code'), signal());
    assert.equal((await decider.decide('permission', turnOf('orca'), signal())).cached, true);
    assert.equal((await decider.decide('permission', turnOf('codex'), signal())).cached, true);
    assert.equal((await decider.decide('permission', turnOf('orca'), signal())).cached, false);
    assert.equal(engine.requests.length, 2);
  });

  it('does not share across keys or policies', async () => {
    const engine = slowEngine(0);
    const { decider } = setup(engine);
    await decider.decide('permission', turnOf('claude-code'), signal());
    await decider.decide('permission', turnOf('orca', 'pane_2'), signal());
    await decider.decide('other', turnOf('orca'), signal());
    assert.equal(engine.requests.length, 3);
  });

  it('uses the call when a request has both call and turn', async () => {
    const engine = slowEngine(0);
    const { decider } = setup(engine);
    await decider.decide('permission', withCall('claude-code', 'toolu_1'), signal());
    const other = await decider.decide('permission', withCall('orca', 'toolu_2'), signal());
    assert.equal(other.cached, false);
    const same = await decider.decide('permission', withCall('codex', 'toolu_1'), signal());
    assert.equal(same.cached, true);
    assert.equal(engine.requests.length, 2);
  });

  it('does not share without a turn', async () => {
    const engine = slowEngine(0);
    const { decider } = setup(engine);
    await decider.decide('permission', bare('claude-code'), signal());
    await decider.decide('permission', bare('orca'), signal());
    assert.equal(engine.requests.length, 2);
  });
});
