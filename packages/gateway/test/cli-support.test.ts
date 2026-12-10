import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  CLIENT_DEADLINE_GRACE_MS,
  fetchAgentDecision,
  fetchClassification,
  parseClassifyView,
  fetchPolicyList,
  parseAgentDecision,
  parseInputJson,
  runFlmStep,
  startupBanner,
  UsageError,
} from '../src/cli-support.ts';
import { GATEWAY_VERSION } from '../src/version.ts';

describe('parseInputJson', () => {
  it('returns an object and rejects bad JSON and non-objects with UsageError', () => {
    assert.deepEqual(parseInputJson('{"a":1}'), { a: 1 });
    assert.throws(
      () => parseInputJson('{oops'),
      (e) => e instanceof UsageError && /not valid JSON/.test(e.message),
    );
    assert.throws(() => parseInputJson('[1]'), UsageError);
    assert.throws(() => parseInputJson('null'), UsageError);
  });
});

const answer = (status: number, body: unknown) => async () =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as never;

describe('fetchPolicyList', () => {
  it('returns the body of a 200 and requests /v1/policies', async () => {
    const paths: string[] = [];
    const result = await fetchPolicyList(async (path) => {
      paths.push(path);
      return answer(200, { policies: [] })();
    }, 'refused');
    assert.deepEqual(result, { policies: [] });
    assert.deepEqual(paths, ['/v1/policies']);
  });

  it('names a refused token, a bad status and an unreachable gateway', async () => {
    await assert.rejects(fetchPolicyList(answer(401, {}), 'refused: token'), /refused: token/);
    await assert.rejects(fetchPolicyList(answer(500, {}), 'r'), /answered 500 for \/v1\/policies/);
    await assert.rejects(
      fetchPolicyList(async () => Promise.reject(new Error('ECONNREFUSED')), 'r'),
      /unreachable.*ECONNREFUSED/,
    );
  });
});

describe('runFlmStep', () => {
  it('names the step and exit status of a failing flm', () => {
    const fail = (() => {
      throw Object.assign(new Error('Command failed'), { status: 3 });
    }) as never;
    assert.throws(
      () => runFlmStep('/bin/flm', ['validate'], fail),
      /flm validate exited with status 3 \(\/bin\/flm\)/,
    );
    const missing = (() => {
      throw new Error('spawn ENOENT');
    }) as never;
    assert.throws(
      () => runFlmStep('/bin/flm', ['pull', 'm'], missing),
      /flm pull failed to run: spawn ENOENT/,
    );
  });

  it('runs the step with inherited stdio', () => {
    const calls: unknown[][] = [];
    runFlmStep('/bin/flm', ['validate'], ((...a: unknown[]) => calls.push(a)) as never);
    assert.deepEqual(calls, [['/bin/flm', ['validate'], { stdio: 'inherit' }]]);
  });
});

describe('gateway version', () => {
  it('matches package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    assert.equal(GATEWAY_VERSION, pkg.version);
  });
});

const VIEW = {
  decisionId: 'd1',
  policy: 'p',
  action: 'allow',
  enforced: false,
  primary: { question: 'q2', answer: 'yes', confidence: 0.91 },
  failedOpen: false,
  truncated: false,
};

describe('fetchAgentDecision', () => {
  it('posts to ?view=agent and returns only the projection fields', async () => {
    const seen: { path: string; method: string; body: string }[] = [];
    const view = await fetchAgentDecision(
      async (path, init) => {
        seen.push({ path, method: init.method, body: init.body });
        return answer(200, { ...VIEW, answers: { q2: {} }, precedentKey: 'k', rule: 3 })();
      },
      'a b',
      { harness: 'mcp', input: {} },
      1000,
      'refused',
    );
    assert.deepEqual(view, VIEW);
    assert.deepEqual(seen, [
      { path: '/v1/decide/a%20b?view=agent', method: 'POST', body: '{"harness":"mcp","input":{}}' },
    ]);
  });

  it('keeps primary probabilities, and adds no probabilities key when the body has none', () => {
    const probabilities = { yes: 0.91, no: 0.09 };
    const withProbabilities = parseAgentDecision({
      ...VIEW,
      primary: { ...VIEW.primary, probabilities, extra: 1 },
    });
    assert.deepEqual(withProbabilities?.primary, { ...VIEW.primary, probabilities });
    const plain = parseAgentDecision(VIEW)?.primary;
    assert.ok(plain !== undefined);
    assert.equal('probabilities' in plain, false);
    assert.equal(
      parseAgentDecision({ ...VIEW, primary: { ...VIEW.primary, probabilities: { yes: 'x' } } }),
      null,
    );
  });

  it('refuses a full response from a gateway that predates the view', async () => {
    const full = { decisionId: 'd', policy: 'p', action: 'allow', answers: { q1: {} }, rule: 0 };
    await assert.rejects(
      fetchAgentDecision(answer(200, full), 'p', {}, 1000, 'r'),
      /update the gateway/,
    );
    assert.equal(parseAgentDecision({ ...VIEW, primary: { question: 'q' } }), null);
    assert.equal(parseAgentDecision('x'), null);
  });

  it('names a refused token, a closed policy, a bad status and an unreachable gateway', async () => {
    await assert.rejects(
      fetchAgentDecision(answer(401, {}), 'p', {}, 1, 'refused: token'),
      /refused: token/,
    );
    await assert.rejects(
      fetchAgentDecision(answer(403, {}), 'p', {}, 1, 'r'),
      /not available to agents/,
    );
    await assert.rejects(fetchAgentDecision(answer(500, {}), 'p', {}, 1, 'r'), /answered 500/);
    await assert.rejects(
      fetchAgentDecision(async () => Promise.reject(new Error('ECONNREFUSED')), 'p', {}, 1, 'r'),
      /unreachable.*ECONNREFUSED/,
    );
  });
});

describe('startupBanner', () => {
  it('names the engine and model in use, as /health does', () => {
    const decider = { engine: { id: 'llama-vulkan', health: () => ({ model: 'kev-0.8b-q8_0' }) } };
    assert.equal(
      startupBanner('http://127.0.0.1:8765', decider),
      'local-decider gateway on http://127.0.0.1:8765 (engine llama-vulkan, model kev-0.8b-q8_0)',
    );
  });
});

describe('fetchClassification', () => {
  const REQUEST = {
    harness: 'cli' as const,
    question: 'q?',
    options: ['a', 'b'],
    text: 't',
  };
  const VIEW_BODY = {
    decisionId: 'd1',
    answer: 'a',
    confidence: 0.6,
    probabilities: { a: 0.8, b: 0.2 },
    failedOpen: false,
    truncated: false,
  };

  it('posts to /v1/classify with the client deadline grace and the caller signal', async () => {
    const seen: { path: string; timeoutMs: number; signal?: AbortSignal; body: string }[] = [];
    const signal = new AbortController().signal;
    const view = await fetchClassification(
      async (path, init) => {
        seen.push({ path, ...init });
        return answer(200, { ...VIEW_BODY, error: 'secret detail', answers: { label: {} } })();
      },
      REQUEST,
      1000,
      'refused',
      signal,
    );
    assert.deepEqual(view, VIEW_BODY);
    assert.equal(seen[0]?.path, '/v1/classify');
    assert.equal(seen[0]?.timeoutMs, 1000 + CLIENT_DEADLINE_GRACE_MS);
    assert.equal(CLIENT_DEADLINE_GRACE_MS, 5000);
    assert.equal(seen[0]?.signal, signal);
    assert.deepEqual(JSON.parse(seen[0]?.body ?? ''), REQUEST);
  });

  it('maps each refusal status to a fixed message, never the body', async () => {
    const body = { error: 'options.1: SENSITIVE-BODY-TEXT' };
    const cases: [number, RegExp][] = [
      [400, /^the gateway refused the request as invalid; run local-decider classify --help/],
      [401, /^refused: token$/],
      [403, /^classify is off for MCP; set mcp\.classify: true/],
      [404, /^the gateway predates classify; update the gateway$/],
      [503, /^the decider is busy; retry later$/],
    ];
    for (const [status, message] of cases) {
      await assert.rejects(
        fetchClassification(answer(status, body), REQUEST, 1000, 'refused: token'),
        (error: Error) => message.test(error.message) && !error.message.includes('SENSITIVE'),
        String(status),
      );
    }
    await assert.rejects(
      fetchClassification(answer(200, { decisionId: 'd' }), REQUEST, 1000, 'r'),
      /did not answer with the classify view; update the gateway/,
    );
  });
});

describe('parseClassifyView', () => {
  it('keeps only the view fields, dropping error and answers', () => {
    const view = parseClassifyView({
      decisionId: 'd1',
      failedOpen: true,
      truncated: false,
      error: 'engine_error',
      answers: { label: { answer: 'a' } },
    });
    assert.deepEqual(view, { decisionId: 'd1', failedOpen: true, truncated: false });
    assert.equal(parseClassifyView({ decisionId: 'd1' }), null);
  });
});
