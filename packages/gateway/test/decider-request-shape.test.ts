import {
  buildState,
  parsePolicy,
  policyQuestions,
  policySections,
  redactDeep,
  sortKeysDeep,
  type DecideRequest,
  type Policy,
} from '@ziptie-soft/local-decider-core';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { Decider, renderValue } from '../src/decider.ts';
import { parseEvalCases } from '../src/eval.ts';
import { defaultPolicyDir, loadPolicies, type LoadedPolicy } from '../src/policies.ts';
import { FakeEngine, tempLog, testConfig } from './helpers.ts';

const FIXTURES = join(defaultPolicyDir(), 'fixtures');

/** What the model should read for `input`, computed apart from the decider (facts disabled). */
function expectedRequest(
  policy: Policy,
  input: Record<string, unknown>,
): { state: string; questions: unknown } {
  const modelInput: Record<string, unknown> = { ...redactDeep(input) };
  delete modelInput['subject'];
  delete modelInput['facts'];
  if (policy.precedent !== undefined) {
    delete modelInput[policy.precedent.from];
  }
  const state = buildState(
    policySections(policy, modelInput, renderValue),
    policy.state.maxTokens,
  ).text;
  return { state, questions: sortKeysDeep(policyQuestions(policy)) };
}

function firstCase(id: string): ReturnType<typeof parseEvalCases>[number] {
  const file = join(FIXTURES, `${id}.jsonl`);
  const [first] = parseEvalCases(readFileSync(file, 'utf8'), file);
  assert.ok(first !== undefined, `${id} has no fixture cases`);
  return first;
}

describe('Decider request shape', () => {
  const policies = loadPolicies(testConfig());

  for (const [id, loaded] of policies) {
    it(`sends ${id} the state and questions built from its first fixture`, async () => {
      const testCase = firstCase(id);
      const engine = new FakeEngine();
      const decider = new Decider({
        engine,
        policies,
        log: tempLog(),
        decisionTimeoutMs: 2000,
        facts: [],
      });
      await decider.decide(
        id,
        {
          harness: 'cli',
          input: testCase.input,
          ...(testCase.workspace === undefined ? {} : { workspace: testCase.workspace }),
        },
        new AbortController().signal,
      );
      assert.equal(engine.requests.length, 1);
      const [sent] = engine.requests;
      assert.deepEqual(
        { state: sent?.state, questions: sent?.questions },
        expectedRequest(loaded.policy, testCase.input),
      );
    });
  }
});

function echoRequest(n: number): DecideRequest {
  return { harness: 'cli', input: { tool: 'Bash', request: { command: `echo ${String(n)}` } } };
}

describe('Decider shadow admission', () => {
  it('queues a shadow decision at low priority on a signal detached from its caller', async () => {
    const source = join(defaultPolicyDir(), 'permission.yaml');
    const base = parsePolicy(readFileSync(source, 'utf8'));
    const permission = { ...base, cache: { ttlSeconds: 0 } };
    const policies = new Map<string, LoadedPolicy>([
      ['permission', { policy: permission, mode: 'act', source }],
      ['watch', { policy: { ...permission, id: 'watch' }, mode: 'shadow', source }],
    ]);
    const gate = Promise.withResolvers<void>();
    const engine = new FakeEngine({ allow: 1 });
    const inner = engine.respond;
    const signals: AbortSignal[] = [];
    engine.respond = async (request, signal) => {
      signals.push(signal);
      await gate.promise;
      return inner(request, signal);
    };
    const decider = new Decider({ engine, policies, log: tempLog(), decisionTimeoutMs: 2000 });
    const running = decider.decide('permission', echoRequest(0), new AbortController().signal);
    const caller = new AbortController();
    const shadow = decider.decide('watch', echoRequest(1), caller.signal);
    const act = decider.decide('permission', echoRequest(2), new AbortController().signal);
    caller.abort();
    gate.resolve();
    const [, watched] = await Promise.all([running, shadow, act]);
    // The act decision (policy priority high) overtakes the earlier shadow one (low).
    const commands = engine.requests.map((r) => /echo \d/.exec(JSON.stringify(r.state))?.[0]);
    assert.deepEqual(commands, ['echo 0', 'echo 2', 'echo 1']);
    // The caller hung up before the shadow decision ran; its engine call still went ahead.
    assert.equal(watched?.error, undefined);
    assert.equal(watched?.mode, 'shadow');
    assert.equal(signals[2]?.aborted, false);
  });
});
