import { parsePolicy, type DecideRequest, type Policy } from '@ziptie-soft/local-decider-core';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ClosedToAgentsError, Decider } from '../src/decider.ts';
import { defaultPolicyDir, type LoadedPolicy } from '../src/policies.ts';
import { FakeEngine, tempLog } from './helpers.ts';

function shipped(id: string): { policy: Policy; source: string } {
  const source = join(defaultPolicyDir(), `${id}.yaml`);
  return { policy: parsePolicy(readFileSync(source, 'utf8')), source };
}

/** `routing` (open) with `routing-budget` as a variant whose `mcp` flag is `variantMcp`. */
function routingPolicies(variantMcp: boolean): Map<string, LoadedPolicy> {
  const routing = shipped('routing');
  const budget = shipped('routing-budget');
  const permission = shipped('permission');
  return new Map<string, LoadedPolicy>([
    ['routing', { ...routing, mode: 'shadow' }],
    [
      'routing-budget',
      { ...budget, policy: { ...budget.policy, mcp: variantMcp }, mode: 'shadow' },
    ],
    ['permission', { ...permission, mode: 'shadow' }],
  ]);
}

function deciderWith(
  policies: Map<string, LoadedPolicy>,
  engine = new FakeEngine({ cheap: 1 }),
): Decider {
  const decider = new Decider({ engine, policies, log: tempLog(), decisionTimeoutMs: 2000 });
  assert.equal(decider.setVariant('routing', 'routing-budget'), true);
  return decider;
}

function request(harness: DecideRequest['harness']): DecideRequest {
  return { harness, input: { project: '/p', prompt: 'Fix the typo in README.' } };
}

const signal = (): AbortSignal => new AbortController().signal;

describe('Decider agent guard', () => {
  it('refuses harness mcp when the active variant is closed, other harnesses unaffected', async () => {
    const decider = deciderWith(routingPolicies(false));
    assert.equal(decider.agentOpen('routing'), false);
    await assert.rejects(decider.decide('routing', request('mcp'), signal()), ClosedToAgentsError);
    await assert.rejects(
      decider.decideForAgent('routing', request('mcp'), signal()),
      ClosedToAgentsError,
    );
    const hook = await decider.decide('routing', request('claude-code'), signal());
    assert.equal(hook.variant, 'routing-budget');
    assert.equal(hook.error, undefined);
  });

  it('refuses harness mcp on a closed base policy', async () => {
    const decider = deciderWith(routingPolicies(true));
    assert.equal(decider.agentOpen('permission'), false);
    await assert.rejects(
      decider.decide('permission', request('mcp'), signal()),
      (error: unknown) =>
        error instanceof ClosedToAgentsError && error.message === 'policy not available to agents',
    );
  });

  it('reports an open base and variant as open, answered by the variant', async () => {
    const decider = deciderWith(routingPolicies(true));
    assert.equal(decider.agentOpen('routing'), true);
    assert.equal(decider.agentOpen('nope'), false);
    const result = await decider.decideForAgent('routing', request('mcp'), signal());
    assert.equal(result.agentOpen, true);
    assert.equal(result.answering.id, 'routing-budget');
    assert.equal(result.response.variant, 'routing-budget');
    assert.equal(result.response.mode, 'shadow');
  });

  it('keeps the snapshot taken at resolution when policies reload mid-decision', async () => {
    const gate = Promise.withResolvers<void>();
    const engine = new FakeEngine({ cheap: 1 });
    const inner = engine.respond;
    const called = Promise.withResolvers<void>();
    engine.respond = async (r, s) => {
      called.resolve();
      await gate.promise;
      return inner(r, s);
    };
    const decider = deciderWith(routingPolicies(true), engine);
    const pending = decider.decideForAgent('routing', request('mcp'), signal());
    await called.promise;
    decider.replacePolicies(routingPolicies(false));
    assert.equal(decider.activeVariant('routing'), 'routing-budget');
    assert.equal(decider.agentOpen('routing'), false);
    gate.resolve();
    const result = await pending;
    assert.equal(result.agentOpen, true);
    assert.equal(result.answering.id, 'routing-budget');
    assert.equal(result.answering.mcp, true);
    assert.equal(result.response.error, undefined);
    await assert.rejects(decider.decide('routing', request('mcp'), signal()), ClosedToAgentsError);
  });
});
