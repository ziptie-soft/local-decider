import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { modeOf as policyModeOf } from '../src/core/policy-list.ts';
import { createGatewayClient, type ControlResult, type GatewayClient } from '../src/gateway.ts';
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

  it('reports whether the bearer token is sent', () => {
    assert.equal(client('http://127.0.0.1:8765', fetchReturning(200, {}), 'tkn').bearer(), true);
    assert.equal(client('https://gw.example', fetchReturning(200, {}), 'tkn').bearer(), true);
    assert.equal(client('http://gateway.lan:8765', fetchReturning(200, {}), 'tkn').bearer(), false);
    assert.equal(client('http://127.0.0.1:8765', fetchReturning(200, {})).bearer(), false);
    assert.equal(client('http://127.0.0.1:8765', fetchReturning(200, {}), '').bearer(), false);
  });

  it('sends the bearer header exactly when bearer() says so', async () => {
    const cases: [string, string | undefined][] = [
      ['http://127.0.0.1:8765', 'tkn'],
      ['https://gw.example', 'tkn'],
      ['http://gateway.lan:8765', 'tkn'],
      ['http://127.0.0.1:8765', undefined],
      ['http://127.0.0.1:8765', ''],
    ];
    for (const [url, token] of cases) {
      const seen: Seen[] = [];
      const gw = client(url, fetchReturning(200, {}, seen), token);
      await gw.health(100);
      assert.equal(new Headers(seen[0]?.init.headers).has('authorization'), gw.bearer());
    }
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
    assert.deepEqual(
      await client('http://127.0.0.1:1', fetchReturning(200, { status: 'ok' })).health(100),
      { status: 'ok' },
    );
    assert.equal(await client('http://127.0.0.1:1', fetchReturning(200, [])).health(100), null);
  });
});

const TOKEN = 'T'.repeat(43);
const SECRET = 'secret-bearer-0123456789';

function recording(status: number, body: unknown): { f: typeof fetch; reqs: Request[] } {
  const reqs: Request[] = [];
  const f: typeof fetch = async (url, init) => {
    reqs.push(new Request(url, init));
    return new Response(JSON.stringify(body), { status });
  };
  return { f, reqs };
}

const refusing: typeof fetch = async () => {
  throw new Error('refused');
};

function controlClient(
  url: string,
  f: typeof fetch,
  controlToken?: () => string | undefined,
): GatewayClient {
  return createGatewayClient({
    url,
    defaultEndpoint: false,
    clientId: 'orca/0.1.0',
    env: {},
    fetch: f,
    controlToken: controlToken ?? ((): string => TOKEN),
  });
}

function modeOf(status: number, body: unknown): Promise<unknown> {
  return client('http://127.0.0.1:1', fetchReturning(status, body))
    .policies(100)
    .then((rows) => (rows === null ? 'unreachable' : policyModeOf(rows, 'command-risk')));
}

function loadWith(status: number, body: unknown): Promise<ControlResult> {
  return controlClient('http://127.0.0.1:8765', fetchReturning(status, body)).engineLoad(
    'load',
    100,
  );
}

describe('gateway client reads and control', () => {
  it('parses health fields and ignores wrong types', async () => {
    const body = {
      status: 'ok',
      version: '3.5.0',
      engine: 'llama',
      model: 'qwen',
      engineState: 'ready',
      p50Ms: 120,
      p95Ms: 'slow',
    };
    const health = await client('http://127.0.0.1:1', fetchReturning(200, body)).health(100);
    assert.deepEqual(health, {
      status: 'ok',
      version: '3.5.0',
      engine: 'llama',
      model: 'qwen',
      engineState: 'ready',
      p50Ms: 120,
    });
  });

  it('reads a policy mode and falls back to unknown', async () => {
    assert.equal(await modeOf(200, [{ id: 'command-risk', mode: 'act' }]), 'act');
    assert.equal(await modeOf(200, [{ id: 'other', mode: 'act' }]), 'unknown');
    assert.equal(await modeOf(200, [{ id: 'command-risk', mode: 'bogus' }]), 'unknown');
    assert.equal(await modeOf(200, { id: 'command-risk' }), 'unknown');
    assert.equal(await modeOf(500, []), 'unknown');
  });

  it('policies() is one GET', async () => {
    const { f, reqs } = recording(200, [
      { id: 'command-risk', mode: 'act' },
      { id: 'routing', mode: 'shadow' },
    ]);
    const rows = await client('http://127.0.0.1:8765', f).policies(100);
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0]?.method, 'GET');
    assert.equal(reqs[0]?.url, 'http://127.0.0.1:8765/v1/policies');
    assert.deepEqual(rows, [
      { id: 'command-risk', mode: 'act' },
      { id: 'routing', mode: 'shadow' },
    ]);
  });

  it('policies() is null when the gateway is unreachable', async () => {
    assert.equal(await client('http://127.0.0.1:1', refusing).policies(100), null);
  });

  it('sends the control token to a loopback gateway', async () => {
    const { f, reqs } = recording(200, { id: 'command-risk', mode: 'act' });
    const gw = controlClient('http://127.0.0.1:8765', f);
    assert.equal(gw.control(), 'ok');
    assert.deepEqual(await gw.setPolicyMode('command-risk', 'act', 100), { ok: true });
    assert.equal(reqs[0]?.url, 'http://127.0.0.1:8765/v1/policies/command-risk/mode');
    assert.equal(reqs[0]?.headers.get('x-local-decider-control'), TOKEN);
    assert.equal(await reqs[0]?.text(), '{"mode":"act"}');
  });

  it('controlGet sends the control header only to a local gateway', async () => {
    const local = recording(200, { models: [] });
    const ok = await controlClient('http://127.0.0.1:8765', local.f).controlGet('/v1/engines', 100);
    assert.deepEqual(ok, { ok: true, body: { models: [] } });
    assert.equal(local.reqs[0]?.method, 'GET');
    assert.equal(local.reqs[0]?.url, 'http://127.0.0.1:8765/v1/engines');
    assert.equal(local.reqs[0]?.headers.get('x-local-decider-control'), TOKEN);
    const remote = recording(200, {});
    const refused = await controlClient('https://gw.example', remote.f).controlGet(
      '/v1/engines',
      100,
    );
    assert.deepEqual(refused, { ok: false, message: 'needs a local gateway' });
    assert.equal(remote.reqs.length, 0);
  });

  it('never puts the control token in an error message', async () => {
    const { f } = recording(403, { error: `bad token ${TOKEN} and again ${TOKEN}` });
    const gw = controlClient('http://127.0.0.1:8765', f);
    const result = await gw.setPolicyMode('command-risk', 'act', 100);
    assert.equal(result.ok, false);
    assert.equal(JSON.stringify(result).includes(TOKEN), false);
    assert.match(result.ok ? '' : result.message, /bad token \[redacted\] and again \[redacted\]/);
  });

  it('never puts the bearer token in a control error message', async () => {
    const { f } = recording(403, { error: `bearer ${SECRET} control ${TOKEN}` });
    const gw = createGatewayClient({
      url: 'http://127.0.0.1:8765',
      defaultEndpoint: false,
      clientId: 'orca/0.1.0',
      env: {},
      token: SECRET,
      fetch: f,
      controlToken: () => TOKEN,
    });
    const result = await gw.setPolicyMode('command-risk', 'act', 100);
    assert.equal(result.ok, false);
    assert.equal(JSON.stringify(result).includes(SECRET), false);
    assert.equal(JSON.stringify(result).includes(TOKEN), false);
    assert.match(result.ok ? '' : result.message, /bearer \[redacted\] control \[redacted\]/);
  });

  it('sends nothing to a remote gateway', async () => {
    const { f, reqs } = recording(200, {});
    const gw = controlClient('https://gw.example', f);
    assert.equal(gw.control(), 'remote');
    const result = await gw.setPolicyMode('command-risk', 'act', 100);
    assert.deepEqual(result, { ok: false, message: 'needs a local gateway' });
    assert.equal(reqs.length, 0);
  });

  it('needs the token and says so without a request', async () => {
    const { f, reqs } = recording(200, {});
    const gw = controlClient('http://127.0.0.1:8765', f, () => undefined);
    assert.equal(gw.control(), 'no-token');
    assert.deepEqual(await gw.engineLoad('load', 100), {
      ok: false,
      message: 'needs the local control token',
    });
    assert.equal(reqs.length, 0);
  });

  it('treats 202 as ok for engine load and reports refusals and outages', async () => {
    assert.deepEqual(await loadWith(202, { state: 'loading' }), { ok: true });
    const denied = await loadWith(403, { error: 'x'.repeat(500) });
    assert.equal(denied.ok, false);
    assert.equal(denied.ok ? 0 : denied.message.length, 200);
    const down = await controlClient('http://127.0.0.1:8765', failing).engineLoad('unload', 100);
    assert.deepEqual(down, { ok: false, message: 'gateway unreachable' });
  });

  it('reads stats rows and never logs the token', async () => {
    const logged: string[] = [];
    const methods = ['log', 'warn', 'error', 'info', 'debug'] as const;
    const saved = methods.map((m) => console[m]);
    for (const m of methods) console[m] = (...a: unknown[]): void => void logged.push(a.join(' '));
    try {
      const gw = controlClient('http://127.0.0.1:8765', failing);
      assert.equal((await gw.setPolicyMode('command-risk', 'act', 100)).ok, false);
      assert.deepEqual(logged, []);
    } finally {
      methods.forEach((m, i) => {
        console[m] = saved[i] as never;
      });
    }
    const rows = await client('http://127.0.0.1:1', fetchReturning(200, [{ policy: 'x' }])).stats(
      7,
      100,
    );
    assert.deepEqual(rows, [{ policy: 'x' }]);
    assert.equal(await client('http://127.0.0.1:1', fetchReturning(200, {})).stats(7, 100), null);
  });

  it('builds the stats URL with and without an hours window', async () => {
    const seen: Seen[] = [];
    const gw = client('http://127.0.0.1:1', fetchReturning(200, [], seen));
    await gw.stats(1, 100, 24);
    await gw.stats(7, 100);
    assert.deepEqual(
      seen.map((s) => s.url),
      ['http://127.0.0.1:1/v1/stats?days=1&hours=24', 'http://127.0.0.1:1/v1/stats?days=7'],
    );
  });
});
