import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createAgentTerminals, type AgentTerminals } from '../src/agent-terminals.ts';

interface Rig {
  readonly terminals: AgentTerminals;
  readonly calls: { method: string; params: unknown }[];
  readonly timers: (() => void)[];
  readonly cleared: unknown[];
}

function rig(reply: () => Promise<unknown>): Rig {
  const calls: Rig['calls'] = [];
  const timers: (() => void)[] = [];
  const cleared: unknown[] = [];
  const terminals = createAgentTerminals(
    async (method, params) => {
      calls.push({ method, params });
      return reply();
    },
    {
      setTimer: (fn) => timers.push(fn),
      clearTimer: (handle) => cleared.push(handle),
    },
  );
  return { terminals, calls, timers, cleared };
}

const listing =
  (...ids: string[]) =>
  async () => ({ agents: ids.map((terminalId) => ({ terminalId })) });

describe('agent terminals', () => {
  it('skips a terminal that agents.list shows', async () => {
    const r = rig(listing('t1', 't2'));
    r.terminals.remember('t1', undefined);
    assert.equal(await r.terminals.isAgent('t1'), true);
    assert.equal(await r.terminals.isAgent('t1'), true);
    assert.equal(r.cleared.length, 2);
  });

  it('forgets a terminal that agents.list no longer shows', async () => {
    const r = rig(listing('t2'));
    r.terminals.remember('t1', undefined);
    assert.equal(await r.terminals.isAgent('t1'), false);
    assert.equal(await r.terminals.isAgent('t1'), false);
    assert.equal(r.calls.length, 1);
  });

  it('calls nothing for an unknown terminal', async () => {
    const r = rig(listing('t1'));
    assert.equal(await r.terminals.isAgent('t1'), false);
    assert.deepEqual(r.calls, []);
  });

  it('passes the workspace it knows, and none otherwise', async () => {
    const r = rig(listing('t1', 't2', 't3', 't4'));
    r.terminals.remember('t1', 'ws-1');
    r.terminals.remember('t2', undefined);
    r.terminals.remember('t3', '');
    r.terminals.remember('t4', 42);
    r.terminals.remember('t1', null);
    for (const id of ['t1', 't2', 't3', 't4']) await r.terminals.isAgent(id);
    assert.deepEqual(
      r.calls.map((c) => c.params),
      [{ workspaceId: 'ws-1' }, undefined, undefined, undefined],
    );
    assert.ok(r.calls.every((c) => c.method === 'agents.list'));
  });

  it('keeps the skip when agents.list fails', async () => {
    const r = rig(async () => {
      throw new Error('boom');
    });
    r.terminals.remember('t1', undefined);
    assert.equal(await r.terminals.isAgent('t1'), true);
    assert.equal(await r.terminals.isAgent('t1'), true);
  });

  it('keeps the skip when agents.list is slow', async () => {
    const r = rig(() => new Promise(() => {}));
    r.terminals.remember('t1', undefined);
    const answer = r.terminals.isAgent('t1');
    await new Promise((resolve) => setImmediate(resolve));
    r.timers[0]?.();
    assert.equal(await answer, true);
    assert.equal(r.cleared.length, 1);
  });

  it('keeps the skip when the reply has an unexpected shape', async () => {
    for (const reply of [null, 'x', [], {}, { agents: 'x' }, { agents: {} }]) {
      const r = rig(async () => reply);
      r.terminals.remember('t1', undefined);
      assert.equal(await r.terminals.isAgent('t1'), true);
    }
  });

  it('keeps a terminal whose agent reported again during the lookup', async () => {
    const pending: { release: (value: unknown) => void } = { release: () => {} };
    const r = rig(() => new Promise((resolve) => (pending.release = resolve)));
    r.terminals.remember('t1', undefined);
    const answer = r.terminals.isAgent('t1');
    r.terminals.remember('t1', undefined);
    pending.release({ agents: [] });
    assert.equal(await answer, true);
  });
});
