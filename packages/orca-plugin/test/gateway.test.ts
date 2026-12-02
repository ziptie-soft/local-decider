import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createGatewayClient, type GatewayClient } from '../src/gateway.ts';
import { decision } from './fixtures.ts';

interface Seen {
  url: string;
  init: RequestInit;
}

function fetchReturning(status: number, body: unknown, seen: Seen[] = []): typeof fetch {
  return async (url, init) => {
    seen.push({ url: url instanceof Request ? url.url : url.toString(), init: init ?? {} });
    return new Response(JSON.stringify(body), { status });
  };
}

const BODY = { harness: 'orca', input: { tool: 'Bash' } } as const;

const failing: typeof fetch = async () => {
  throw new Error('ECONNREFUSED');
};

function client(url: string, f: typeof fetch, token?: string): GatewayClient {
  return createGatewayClient({
    url,
    defaultEndpoint: false,
    clientId: 'orca/0.1.0',
    env: {},
    token,
    fetch: f,
  });
}

describe('gateway client', () => {
  it('posts the decision request with a budget and the client id', async () => {
    const seen: Seen[] = [];
    const gw = client('http://127.0.0.1:8765/', fetchReturning(200, decision(), seen), 'tkn');
    assert.deepEqual(await gw.decide('command-risk', BODY, 1500), decision());
    const [req] = seen;
    assert.equal(req?.url, 'http://127.0.0.1:8765/v1/decide/command-risk');
    assert.equal(req?.init.method, 'POST');
    assert.equal(req?.init.redirect, 'error');
    const headers = new Headers(req?.init.headers);
    assert.equal(headers.get('x-local-decider-client'), 'orca/0.1.0');
    assert.equal(headers.get('authorization'), 'Bearer tkn');
    assert.deepEqual(JSON.parse(req?.init.body as string), { ...BODY, budgetMs: 1200 });
  });

  it('sends the token only to https or loopback', async () => {
    const seen: Seen[] = [];
    await client('http://gateway.lan:8765', fetchReturning(200, {}, seen), 'tkn').health(100);
    assert.equal(new Headers(seen[0]?.init.headers).get('authorization'), null);
  });

  it('reports a 4xx refusal and treats 408, 429 and 5xx as unreachable', async () => {
    const decide = (status: number): Promise<unknown> =>
      client('http://127.0.0.1:1', fetchReturning(status, { error: 'bad request' })).decide(
        'p',
        BODY,
        100,
      );
    assert.deepEqual(await decide(400), { rejected: 400 });
    assert.deepEqual(await decide(401), { rejected: 401 });
    for (const status of [408, 429, 503]) assert.equal(await decide(status), null);
    assert.equal(await client('http://127.0.0.1:1', fetchReturning(400, {})).health(100), null);
  });

  it('resolves null on errors, bad replies and unusable URLs', async () => {
    assert.equal(await client('http://127.0.0.1:1', failing).decide('p', BODY, 100), null);
    assert.equal(
      await client('http://127.0.0.1:1', fetchReturning(500, decision())).decide('p', BODY, 100),
      null,
    );
    assert.equal(
      await client(
        'http://127.0.0.1:1',
        fetchReturning(200, { ...decision(), decisionId: 'x' }),
      ).decide('p', BODY, 100),
      null,
    );
    let called = false;
    const spy: typeof fetch = async () => {
      called = true;
      return new Response('{}');
    };
    assert.equal(await client('file:///etc/passwd', spy).health(100), null);
    assert.equal(await client('http://u:p@127.0.0.1:1', spy).health(100), null);
    assert.equal(called, false);
  });

  it('reads the health status', async () => {
    assert.equal(
      await client('http://127.0.0.1:1', fetchReturning(200, { status: 'ok' })).health(100),
      'ok',
    );
    assert.equal(await client('http://127.0.0.1:1', fetchReturning(200, [])).health(100), null);
  });
});
