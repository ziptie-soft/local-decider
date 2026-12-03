import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { readGatewayToken, tokenFromEnv } from '../src/gateway-token.ts';
import type { HostCall } from '../src/workspaces.ts';

const SECRET = 'secret-bearer-0123456789';
const ENV_TOKEN = 'env-bearer-0123456789abc';

function host(
  replies: Record<string, () => Promise<unknown>>,
  asked: [string, unknown][] = [],
): HostCall {
  return (method, params) => {
    asked.push([method, params]);
    return replies[method]?.() ?? Promise.resolve({});
  };
}

function protection(status = 'os-keyring'): () => Promise<unknown> {
  return async () => ({ status });
}

describe('gateway token', () => {
  it('prefers a valid stored secret over LOCAL_DECIDER_TOKEN', async () => {
    const token = await readGatewayToken(
      host({
        'secrets.get': async () => ({ value: SECRET }),
        'secrets.protection': protection(),
      }),
      { LOCAL_DECIDER_TOKEN: ENV_TOKEN },
    );
    assert.deepEqual(token, { value: SECRET, source: 'secret', storage: 'os-keyring' });
  });

  it('falls back to LOCAL_DECIDER_TOKEN when nothing is stored', async () => {
    const token = await readGatewayToken(
      host({
        'secrets.get': async () => ({ value: null }),
        'secrets.protection': protection(),
      }),
      { LOCAL_DECIDER_TOKEN: ENV_TOKEN },
    );
    assert.deepEqual(token, { value: ENV_TOKEN, source: 'env', storage: 'os-keyring' });
  });

  it('has no token when neither is set', async () => {
    const token = await readGatewayToken(host({ 'secrets.protection': protection() }), {});
    assert.deepEqual(token, { value: undefined, source: 'none', storage: 'os-keyring' });
  });

  it('ignores an invalid stored value', async () => {
    for (const value of ['short', 'has a space 0123456789', 'x'.repeat(4097), 42]) {
      const token = await readGatewayToken(
        host({
          'secrets.get': async () => ({ value }),
          'secrets.protection': protection(),
        }),
        { LOCAL_DECIDER_TOKEN: ENV_TOKEN },
      );
      assert.equal(token.source, 'env');
      assert.equal(token.value, ENV_TOKEN);
    }
  });

  it('validates LOCAL_DECIDER_TOKEN too', () => {
    assert.equal(tokenFromEnv({ LOCAL_DECIDER_TOKEN: 'x'.repeat(15) }).source, 'none');
    assert.equal(tokenFromEnv({ LOCAL_DECIDER_TOKEN: 'x'.repeat(16) }).source, 'env');
    assert.equal(tokenFromEnv({ LOCAL_DECIDER_TOKEN: 'x'.repeat(4096) }).source, 'env');
    assert.equal(tokenFromEnv({ LOCAL_DECIDER_TOKEN: 'x'.repeat(4097) }).source, 'none');
    assert.equal(tokenFromEnv({ LOCAL_DECIDER_TOKEN: 'tab\tinside-0123456789' }).source, 'none');
    assert.equal(tokenFromEnv({ LOCAL_DECIDER_TOKEN: '' }).source, 'none');
    for (const value of ['x'.repeat(15), 'x'.repeat(4097), 'tab\tinside-0123456789', '']) {
      assert.equal(tokenFromEnv({ LOCAL_DECIDER_TOKEN: value }).value, undefined);
    }
  });

  it('checks the length boundaries of a stored value', async () => {
    for (const [value, source] of [
      ['x'.repeat(15), 'none'],
      ['x'.repeat(16), 'secret'],
      ['x'.repeat(4096), 'secret'],
      ['x'.repeat(4097), 'none'],
    ] as const) {
      const token = await readGatewayToken(
        host({
          'secrets.get': async () => ({ value }),
          'secrets.protection': protection(),
        }),
        {},
      );
      assert.equal(token.source, source);
    }
  });

  it('keeps using a stored secret while protection reads unavailable', async () => {
    const token = await readGatewayToken(
      host({
        'secrets.get': async () => ({ value: SECRET }),
        'secrets.protection': protection('unavailable'),
      }),
      {},
    );
    assert.deepEqual(token, { value: SECRET, source: 'secret', storage: 'unavailable' });
  });

  it('gives up on a slow or failing store within its budget', async () => {
    const started = Date.now();
    const token = await readGatewayToken(
      host({
        'secrets.get': () => Promise.reject(new Error(SECRET)),
        'secrets.protection': () => new Promise(() => {}),
      }),
      { LOCAL_DECIDER_TOKEN: ENV_TOKEN },
    );
    assert.deepEqual(token, { value: ENV_TOKEN, source: 'env', storage: 'unknown' });
    assert.ok(Date.now() - started < 1500);
  });

  it('asks for the gatewayToken secret', async () => {
    const asked: [string, unknown][] = [];
    await readGatewayToken(host({}, asked), {});
    assert.deepEqual(asked, [
      ['secrets.get', { key: 'gatewayToken' }],
      ['secrets.protection', {}],
    ]);
  });
});
