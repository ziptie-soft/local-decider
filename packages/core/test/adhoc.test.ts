import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  CLASSIFY_QUESTION_ID,
  CLASSIFY_SCHEMA_ID,
  classifyInput,
  classifyPolicy,
  classifyToolSchema,
  parseClassifyRequest,
  type ClassifyRequest,
} from '../src/index.ts';

const VALID = {
  question: 'What is the sentiment of this review?',
  options: ['positive', 'negative', 'neutral'],
  text: 'The keyboard is great.',
};

function parsed(body: unknown): ClassifyRequest {
  const result = parseClassifyRequest(body);
  assert.ok(result.ok, result.ok ? '' : result.error);
  return result.value;
}

function refused(body: unknown): string {
  const result = parseClassifyRequest(body);
  assert.ok(!result.ok, 'expected the request to be refused');
  return result.error;
}

function issueCount(error: string): number {
  return error.split('; ').length;
}

describe('parseClassifyRequest', () => {
  it('accepts a valid request with the mcp harness by default', () => {
    const value = parsed(VALID);
    assert.equal(value.harness, 'mcp');
    assert.deepEqual(value.options, VALID.options);
    assert.equal(value.criteria, undefined);
    assert.equal(value.budgetMs, undefined);
  });

  it('accepts cli and refuses other harnesses', () => {
    assert.equal(parsed({ ...VALID, harness: 'cli' }).harness, 'cli');
    assert.match(refused({ ...VALID, harness: 'claude-code' }), /^harness: /);
  });

  it('refuses a body that is not a plain object', () => {
    for (const body of [null, 'x', [VALID], 3]) {
      assert.match(refused(body), /^body: /);
    }
  });

  it('refuses too few or too many options', () => {
    assert.match(refused({ ...VALID, options: ['a'] }), /^options: /);
    const eleven = Array.from({ length: 11 }, (_, i) => `o${String(i)}`);
    assert.match(refused({ ...VALID, options: eleven }), /^options: /);
    assert.match(refused({ ...VALID, options: 'positive' }), /^options: /);
  });

  it('refuses duplicate, uppercase and over-long option ids', () => {
    assert.match(refused({ ...VALID, options: ['a', 'b', 'a'] }), /^options\.2: repeats/);
    assert.match(refused({ ...VALID, options: ['a', 'Bad'] }), /^options\.1: /);
    const long = `a${'b'.repeat(40)}`;
    const error = refused({ ...VALID, options: ['a', long] });
    assert.match(error, /^options\.1: /);
    assert.ok(!error.includes(long));
    assert.ok(parsed({ ...VALID, options: ['a', `a${'b'.repeat(39)}`] }));
  });

  it('refuses a secret-shaped option id without echoing it', () => {
    const token = `ghp_${'a1b2c3d4e5f6'.repeat(3)}`;
    const error = refused({ ...VALID, options: ['positive', token] });
    assert.match(error, /^options\.1: looks like a secret/);
    assert.ok(!error.includes(token));
  });

  it('refuses a criteria key that is not an option without echoing it', () => {
    const error = refused({ ...VALID, criteria: { positive: 'Praise.', bogus_key: 'Other.' } });
    assert.match(error, /^criteria: keys must be option ids/);
    assert.ok(!error.includes('bogus_key'));
  });

  it('refuses a __proto__ criteria key', () => {
    const body: unknown = JSON.parse(
      `{"question":"q?","options":["a","b"],"text":"t","criteria":{"__proto__":"x"}}`,
    );
    assert.match(refused(body), /^criteria: keys must be option ids/);
  });

  it('refuses more than 10 criteria keys in the pre-check without echoing them', () => {
    const keys = Array.from({ length: 11 }, (_, i) => `AKIA${String(i).padStart(16, 'Q')}`);
    const error = refused({ ...VALID, criteria: Object.fromEntries(keys.map((k) => [k, 'x'])) });
    assert.match(error, /^criteria: /);
    for (const key of keys) {
      assert.ok(!error.includes(key));
    }
  });

  it('refuses an over-long criterion and an over-long criteria total', () => {
    assert.match(refused({ ...VALID, criteria: { positive: 'x'.repeat(201) } }), /^criteria: /);
    const options = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const criteria = Object.fromEntries(options.map((o) => [o, 'x'.repeat(171)]));
    assert.equal(Object.values(criteria).join('').length, 1197);
    assert.ok(parsed({ ...VALID, options, criteria }));
    criteria['g'] = 'x'.repeat(175);
    assert.match(refused({ ...VALID, options, criteria }), /^criteria: must total at most 1200/);
  });

  it('refuses a blank criterion', () => {
    assert.match(refused({ ...VALID, criteria: { positive: '   ' } }), /^criteria: /);
  });

  it('refuses a blank question or text and an over-long text', () => {
    assert.match(refused({ ...VALID, question: ' \n ' }), /^question: /);
    assert.match(refused({ ...VALID, question: '' }), /^question: /);
    assert.match(refused({ ...VALID, text: '\t' }), /^text: /);
    assert.match(refused({ ...VALID, text: 'x'.repeat(32_001) }), /^text: /);
    assert.ok(parsed({ ...VALID, text: 'x'.repeat(32_000) }));
  });

  it('refuses a question whose redaction outgrows the policy limit', () => {
    const question = 'token=a '.repeat(37);
    assert.ok(question.length <= 300);
    assert.match(refused({ ...VALID, question }), /^question: holds too many secret-like/);
  });

  it('refuses unknown keys such as sessionId and policy without naming them', () => {
    for (const key of ['sessionId', 'policy']) {
      const error = refused({ ...VALID, [key]: 'x' });
      assert.match(error, /^body: /);
      assert.ok(!error.includes(key));
    }
  });

  it('reports at most 3 issues', () => {
    const error = refused({
      ...VALID,
      question: 'q'.repeat(301),
      text: 't'.repeat(32_001),
      context: 'c'.repeat(4001),
      options: Array.from({ length: 11 }, (_, i) => `o${String(i)}`),
      criteria: { positive: 'x'.repeat(201) },
      harness: 'paseo',
    });
    assert.equal(issueCount(error), 3);
  });

  it('keeps a valid budgetMs and drops any other', () => {
    assert.equal(parsed({ ...VALID, budgetMs: 1500 }).budgetMs, 1500);
    for (const budgetMs of [0, -1, 1.5, 600_001, '100', null]) {
      const value = parsed({ ...VALID, budgetMs });
      assert.equal(value.budgetMs, undefined);
      assert.ok(!('budgetMs' in value));
    }
  });
});

describe('classifyPolicy', () => {
  it('builds a shadow choice policy with no rules', () => {
    const policy = classifyPolicy(
      parsed({ ...VALID, criteria: { positive: 'Praise.', negative: 'Complaint.' } }),
    );
    assert.equal(policy.id, CLASSIFY_SCHEMA_ID);
    assert.equal(policy.mode, 'shadow');
    assert.equal(policy.priority, 'low');
    assert.equal(policy.mcp, true);
    assert.deepEqual(policy.rules, []);
    assert.equal(policy.default, 'log');
    assert.deepEqual(policy.cache, { ttlSeconds: 0 });
    assert.deepEqual(policy.state, {
      maxTokens: 2000,
      sections: [
        { label: 'Context', from: 'context', keep: 'tail', critical: false },
        { label: 'Text', from: 'text', keep: 'ends', critical: false },
      ],
    });
    assert.deepEqual(policy.questions, {
      [CLASSIFY_QUESTION_ID]: {
        type: 'choice',
        instructions: VALID.question,
        criteria: { positive: 'Praise.', negative: 'Complaint.', neutral: null },
      },
    });
  });

  it('redacts secrets in the question and the criteria', () => {
    const key = 'AKIAIOSFODNN7EXAMPLE';
    const policy = classifyPolicy(
      parsed({
        ...VALID,
        question: `Does this mention ${key}?`,
        criteria: { positive: `Uses ${key}.` },
      }),
    );
    const question = policy.questions[CLASSIFY_QUESTION_ID];
    assert.ok(question?.type === 'choice');
    assert.ok(!question.instructions.includes(key));
    assert.match(question.instructions, /\[REDACTED:/);
    assert.ok(!(question.criteria['positive'] ?? '').includes(key));
    assert.match(question.criteria['positive'] ?? '', /\[REDACTED:/);
  });

  it('never picks up an inherited criterion for an option named like a prototype member', () => {
    const request = parsed({
      ...VALID,
      options: ['constructor', 'positive'],
      criteria: { positive: 'Praise.' },
    });
    const question = classifyPolicy(request).questions[CLASSIFY_QUESTION_ID];
    assert.ok(question?.type === 'choice');
    assert.deepEqual(question.criteria, { constructor: null, positive: 'Praise.' });
  });
});

describe('classifyToolSchema', () => {
  it('keeps extra keys so the bounded parser can refuse them', () => {
    const result = classifyToolSchema.safeParse({ ...VALID, extra: 1 });
    assert.ok(result.success);
    assert.equal(result.data['extra'], 1);
  });
});

describe('classifyInput', () => {
  it('omits a blank context', () => {
    assert.deepEqual(classifyInput(parsed({ ...VALID, context: '  ' })), { text: VALID.text });
    assert.deepEqual(classifyInput(parsed(VALID)), { text: VALID.text });
  });

  it('keeps a context with content', () => {
    assert.deepEqual(classifyInput(parsed({ ...VALID, context: 'Support ticket.' })), {
      context: 'Support ticket.',
      text: VALID.text,
    });
  });
});
