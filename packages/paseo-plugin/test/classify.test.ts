import { parseClassifyRequest } from '@ziptie-soft/local-decider-core';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { classifyDiagnostics, classifyRefusal } from '../shared/classify.ts';

/** The gateway's own 400 text for `body`, from the real parser. */
function gatewayError(body: unknown): string {
  const parsed = parseClassifyRequest(body);
  assert.equal(parsed.ok, false);
  return parsed.ok ? '' : parsed.error;
}

const VALID = {
  harness: 'mcp',
  question: 'What is the sentiment?',
  options: ['positive', 'negative'],
  text: 'Great.',
};

describe('classifyDiagnostics', () => {
  it('reads every diagnostic the real gateway parser emits, up to three at once', () => {
    const bodies: unknown[] = [
      { ...VALID, options: ['A', 'B', 'C'] },
      { ...VALID, options: ['ok', 'ok'] },
      { ...VALID, options: ['positive', 'AKIAIOSFODNN7EXAMPLE'] },
      { ...VALID, options: ['a'] },
      { ...VALID, criteria: { other: 'x' } },
      { ...VALID, criteria: { positive: 'x'.repeat(201) } },
      { ...VALID, question: ' ', text: ' ' },
      { ...VALID, context: 'x'.repeat(4001) },
      { ...VALID, extra: 1 },
      { ...VALID, harness: 'paseo' },
      {},
    ];
    for (const body of bodies) {
      const error = gatewayError(body);
      const issues = classifyDiagnostics(error);
      assert.ok(issues !== null, error);
      assert.equal(issues.join('; '), error);
      assert.ok(issues.length <= 3);
    }
    const three = classifyDiagnostics(gatewayError({ ...VALID, options: ['A', 'B', 'C'] }));
    assert.equal(three?.length, 3);
    assert.ok(gatewayError({ ...VALID, options: ['A', 'B', 'C'] }).length > 160);
  });

  it('refuses anything outside the fixed set, so nothing upstream is relayed', () => {
    for (const error of [
      'question: UPSTREAM-MARKER',
      'options.1: repeats an earlier option; text: echo of the text',
      'options.123: repeats an earlier option',
      'options.1: repeats an earlier option;text: must be a string of 1..32000 characters with non-whitespace',
      'options: must be a list of 2..10 option ids; options: must be a list of 2..10 option ids; options: must be a list of 2..10 option ids; options: must be a list of 2..10 option ids',
      '',
    ]) {
      assert.equal(classifyDiagnostics(error), null, error);
    }
    assert.equal(classifyRefusal(400, { error: 'x: UPSTREAM-MARKER' }), 'invalid classify request');
  });

  it('shows a real multi-issue message in full', () => {
    const error = gatewayError({ ...VALID, options: ['A', 'B', 'C'] });
    assert.equal(classifyRefusal(400, { error }), `invalid classify request: ${error}`);
  });
});
