import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { readControlToken, readReportToken } from '../server/deps.ts';
import { createGateway } from '../shared/gateway.ts';
import { bearerAllowed, loopbackUrl, normaliseBaseUrl, originOf } from '../shared/url.ts';
import { response, tempDir } from './fakes.ts';

function gatewayWithPin(tokenOrigin: string | undefined): {
  gateway: ReturnType<typeof createGateway>;
  headers: () => Headers;
} {
  let headers = new Headers();
  const gateway = createGateway({
    baseUrl: 'https://gw.example/path',
    token: 'bearer-secret',
    tokenOrigin,
    fetch: async (_input, init) => {
      headers = new Headers(init?.headers);
      return Response.json({ status: 'ok' });
    },
  });
  return { gateway, headers: () => headers };
}

describe('normaliseBaseUrl', () => {
  it('accepts http(s) URLs and strips trailing slashes', () => {
    assert.equal(normaliseBaseUrl('http://127.0.0.1:8765/'), 'http://127.0.0.1:8765');
    assert.equal(
      normaliseBaseUrl(' HTTPS://Decider.example/api// '),
      'https://decider.example/api',
    );
    assert.equal(normaliseBaseUrl('http://[::1]:8765'), 'http://[::1]:8765');
  });

  it('defaults an empty value', () => {
    assert.equal(normaliseBaseUrl(''), 'http://127.0.0.1:8765');
    assert.equal(normaliseBaseUrl(undefined), 'http://127.0.0.1:8765');
  });

  it('reads the report token with gateway config path precedence', () => {
    const root = tempDir('paseo-token');
    const explicit = join(root, 'explicit');
    const xdg = join(root, 'xdg', 'local-decider');
    mkdirSync(explicit, { recursive: true });
    mkdirSync(xdg, { recursive: true });
    const explicitToken = 'E'.repeat(43);
    const xdgToken = 'X'.repeat(43);
    writeFileSync(join(explicit, 'report-token'), explicitToken);
    writeFileSync(join(xdg, 'report-token'), xdgToken);
    writeFileSync(join(explicit, 'control-token'), 'C'.repeat(43));
    assert.equal(
      readReportToken({ LOCAL_DECIDER_CONFIG_DIR: explicit, XDG_CONFIG_HOME: join(root, 'xdg') }),
      explicitToken,
    );
    assert.equal(readReportToken({ XDG_CONFIG_HOME: join(root, 'xdg') }), xdgToken);
    assert.equal(readReportToken({ LOCAL_DECIDER_CONFIG_DIR: join(root, 'missing') }), undefined);
    assert.equal(
      readControlToken({ LOCAL_DECIDER_CONFIG_DIR: explicit, XDG_CONFIG_HOME: join(root, 'xdg') }),
      'C'.repeat(43),
    );
    writeFileSync(join(explicit, 'control-token'), 'truncated');
    assert.equal(readControlToken({ LOCAL_DECIDER_CONFIG_DIR: explicit }), undefined);
    for (const invalid of ['', 'truncated', `${'P'.repeat(43)}=`]) {
      writeFileSync(join(explicit, 'control-token'), invalid);
      assert.equal(readControlToken({ LOCAL_DECIDER_CONFIG_DIR: explicit }), undefined);
    }
  });

  it('rejects other schemes, credentials, queries and bad ports', () => {
    for (const bad of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'http://user:pw@host',
      'http://host/?q=1',
      'http://host#x',
      'http://host:99999',
      'not a url',
    ]) {
      assert.equal(normaliseBaseUrl(bad), null, bad);
    }
  });
});

describe('createGateway (fail open)', () => {
  let server: Server;
  let redirectServer: Server;
  let url = '';
  let redirectUrl = '';
  let redirected = 0;
  const seen: {
    path: string;
    auth: string | undefined;
    report: string | string[] | undefined;
    control: string | string[] | undefined;
    body: string;
  }[] = [];

  before(async () => {
    redirectServer = createServer((_req, res) => {
      redirected += 1;
      res.end('{}');
    });
    await new Promise<void>((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));
    redirectUrl = `http://127.0.0.1:${(redirectServer.address() as AddressInfo).port}`;
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        seen.push({
          path: req.url ?? '',
          auth: req.headers.authorization,
          report: req.headers['x-local-decider-report'],
          control: req.headers['x-local-decider-control'],
          body,
        });
        const routes: Record<string, () => void> = {
          '/v1/decide/turn-outcome': () => res.end(JSON.stringify(response())),
          '/v1/decide/garbage': () => res.end('{not json'),
          '/v1/decide/wrong-shape': () => res.end('{"hello":1}'),
          '/v1/decide/slow': () => {},
          '/v1/decide/redirect': () => {
            res.statusCode = 302;
            res.setHeader('location', `${redirectUrl}/hit`);
            res.end();
          },
          '/v1/decide/unauthorised': () => {
            res.statusCode = 401;
            res.end('{}');
          },
          '/health': () => res.end('{"status":"ok","model":"m","p50Ms":90}'),
          '/v1/outcomes': () => res.end('{}'),
          '/v1/policies/command-risk/selection': () => {
            res.statusCode = 409;
            res.end(JSON.stringify({ error: 'too many decisions with their own model (max 3)' }));
          },
        };
        const route = routes[req.url ?? ''];
        if (route === undefined) {
          res.statusCode = 500;
          res.end('{"error":"boom"}');
          return;
        }
        route();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
    redirectServer.closeAllConnections();
    redirectServer.close();
  });

  it('returns the decision and sends the request body', async () => {
    const gw = createGateway({ baseUrl: url });
    const res = await gw?.decide('turn-outcome', {
      harness: 'paseo',
      sessionId: 'a1',
      input: { task: 't' },
    });
    assert.equal(res?.decisionId, 'd-1');
    const last = seen.at(-1);
    assert.deepEqual(JSON.parse(last?.body ?? ''), {
      harness: 'paseo',
      sessionId: 'a1',
      input: { task: 't' },
      budgetMs: 1500,
    });
    assert.equal(last?.auth, undefined);
  });

  it('sends budgetMs from the call timeout minus a margin, unless the request has one', async () => {
    const gw = createGateway({ baseUrl: url });
    const req = { harness: 'paseo' as const, input: {} };
    await gw?.decide('turn-outcome', req, { timeoutMs: 1200 });
    assert.equal(JSON.parse(seen.at(-1)?.body ?? '')['budgetMs'], 700);
    await gw?.decide('turn-outcome', { ...req, budgetMs: 40 }, { timeoutMs: 1200 });
    assert.equal(JSON.parse(seen.at(-1)?.body ?? '')['budgetMs'], 40);
    await gw?.decide('turn-outcome', req, { timeoutMs: 400 });
    assert.equal('budgetMs' in JSON.parse(seen.at(-1)?.body ?? ''), false);
  });

  it('returns null on 5xx, bad JSON, a wrong shape and timeouts', async () => {
    const gw = createGateway({ baseUrl: url, timeoutMs: 200 });
    const req = { harness: 'paseo' as const, input: {} };
    assert.equal(await gw?.decide('unknown', req), null);
    assert.equal(await gw?.decide('garbage', req), null);
    assert.equal(await gw?.decide('wrong-shape', req), null);
    const started = Date.now();
    assert.equal(await gw?.decide('slow', req), null);
    assert.ok(Date.now() - started < 2000);
  });

  it('honours a caller abort signal', async () => {
    const gw = createGateway({ baseUrl: url, timeoutMs: 10_000 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const res = await gw?.decide(
      'slow',
      { harness: 'paseo', input: {} },
      { signal: controller.signal },
    );
    assert.equal(res, null);
  });

  it('refuses redirects and notifies the gateway source after a 401', async () => {
    const req = { harness: 'paseo' as const, input: {} };
    const gw = createGateway({ baseUrl: url });
    redirected = 0;
    assert.equal(await gw?.decide('redirect', req), null);
    assert.equal(redirected, 0);
    let unauthorised = 0;
    const protectedGateway = createGateway({
      baseUrl: url,
      onUnauthorised: () => {
        unauthorised += 1;
      },
    });
    assert.equal(await protectedGateway?.decide('unauthorised', req), null);
    assert.equal(unauthorised, 1);
  });

  it('sets redirect:error on injected fetches', async () => {
    let redirect: RequestInit['redirect'];
    const gw = createGateway({
      baseUrl: url,
      fetch: async (_input, init) => {
        redirect = init?.redirect;
        return Response.json({ status: 'ok' });
      },
    });
    await gw?.health();
    assert.equal(redirect, 'error');
  });

  it('returns null when nothing listens', async () => {
    const gw = createGateway({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 500 });
    assert.equal(await gw?.health(), null);
    assert.equal(await gw?.reportOutcome('d', 'allow', 'user'), false);
  });

  it('sends the bearer token to loopback and local tokens to every loopback call', async () => {
    const gw = createGateway({ baseUrl: url, token: 'sekrit', reportToken: 'report-secret' });
    const withControl = createGateway({
      baseUrl: url,
      token: 'sekrit',
      reportToken: 'report-secret',
      controlToken: 'control-secret',
    });
    assert.deepEqual(await gw?.health(), { status: 'ok', model: 'm', p50Ms: 90 });
    assert.equal(gw?.bearer, true);
    assert.equal(seen.at(-1)?.auth, 'Bearer sekrit');
    assert.equal(seen.at(-1)?.control, undefined);
    await withControl?.health();
    assert.equal(seen.at(-1)?.control, 'control-secret');
    assert.equal(await gw?.reportOutcome('d-1', 'allow', 'user'), true);
    assert.deepEqual(JSON.parse(seen.at(-1)?.body ?? ''), {
      decisionId: 'd-1',
      outcome: 'allow',
      source: 'user',
    });
    assert.equal(seen.at(-1)?.report, 'report-secret');
    assert.equal(await gw?.reportOutcome('d-2', 'deny', 'supervised'), true);
    assert.deepEqual(JSON.parse(seen.at(-1)?.body ?? ''), {
      decisionId: 'd-2',
      outcome: 'deny',
      source: 'supervised',
    });
  });

  it('sends the control token on every gateway method to loopback', async () => {
    const gw = createGateway({
      baseUrl: url,
      controlToken: 'control-secret',
      reportToken: 'report-secret',
    });
    const first = seen.length;
    await Promise.all([
      gw?.decide('turn-outcome', { harness: 'paseo', input: {} }),
      gw?.reportOutcome('d', 'allow', 'user'),
      gw?.reportUsage({
        decisionId: 'd',
        inputTokens: 1,
        cachedInputTokens: 0,
        outputTokens: 1,
      }),
      gw?.health(),
      gw?.engines(),
      gw?.stats(),
      gw?.selectEngine({ model: 'm' }),
      gw?.setSelectionMode('auto'),
      gw?.downloadModel({ engine: 'e', model: 'm' }),
      gw?.removeModel({ engine: 'e', model: 'm' }),
      gw?.validateEngine('e'),
      gw?.saveEngineConnection({}),
      gw?.discoverServers({}),
      gw?.setPath('tools.flm', null),
      gw?.engineLoad('load'),
      gw?.engineFix('upgrade-engine'),
      gw?.doctor(),
      gw?.setLifecycle({ lifecycle: 'lazy' }),
      gw?.setPolicyMode('permission', 'shadow'),
      gw?.setPolicySelection('permission', { clear: true }),
      gw?.policies(),
      gw?.setPolicyVariant('permission', 'base'),
      gw?.setPolicyThresholds('permission', {}),
      gw?.reloadPolicies(),
      gw?.config(),
      gw?.setRoutingPreset({ harness: 'paseo', preset: 'fast' }),
      gw?.policyPrompt('routing'),
      gw?.benchmark(),
      gw?.benchmarkStart({}),
      gw?.benchmarkCancel(),
      gw?.review(1, 5),
    ]);
    const requests = seen.slice(first);
    assert.equal(requests.length, 31);
    assert.ok(requests.every((request) => request.control === 'control-secret'));
  });

  it('returns the gateway text of a refused selection, as it is', async () => {
    const gw = createGateway({ baseUrl: url, controlToken: 'control-secret' });
    const selection = { engine: 'llama-vulkan', model: 'm', fallback: 'open' as const };
    assert.deepEqual(await gw?.setPolicySelection('command-risk', selection), {
      ok: false,
      error: 'too many decisions with their own model (max 3)',
    });
    assert.deepEqual(JSON.parse(seen.at(-1)?.body ?? ''), selection);
    const other = await gw?.setPolicySelection('routing', selection);
    assert.deepEqual(other, { ok: false, error: 'boom' });
  });

  it("posts a decision's own model, or a clear, to its selection route", async () => {
    const gw = createGateway({ baseUrl: url, controlToken: 'control-secret' });
    const first = seen.length;
    await gw?.setPolicySelection('command-risk', {
      engine: 'llama-vulkan',
      model: 'd3-lite-q8_0',
      device: 'auto',
    });
    await gw?.setPolicySelection('turn-outcome', { clear: true });
    await gw?.setPolicySelection('a/b', { clear: true });
    const [set, clear, escaped] = seen.slice(first);
    assert.equal(set?.path, '/v1/policies/command-risk/selection');
    assert.deepEqual(JSON.parse(set?.body ?? ''), {
      engine: 'llama-vulkan',
      model: 'd3-lite-q8_0',
      device: 'auto',
    });
    assert.equal(set?.control, 'control-secret');
    assert.equal(clear?.path, '/v1/policies/turn-outcome/selection');
    assert.deepEqual(JSON.parse(clear?.body ?? ''), { clear: true });
    assert.equal(clear?.control, 'control-secret');
    assert.equal(escaped?.path, '/v1/policies/a%2Fb/selection');
  });

  it('reads the review with whole-number bounds, and gets null when it cannot', async () => {
    const gw = createGateway({ baseUrl: url, controlToken: 'control-secret' });
    const first = seen.length;
    await gw?.review(1.9, 5.2);
    assert.equal(seen[first]?.path, '/v1/review?days=1&limit=5');
    assert.equal(seen[first]?.control, 'control-secret');
    const down = createGateway({
      baseUrl: 'http://127.0.0.1:1',
      controlToken: 'control-secret',
    });
    assert.equal(await down?.review(1, 5), null);
  });

  it('sends no local tokens to an https gateway, even when its origin is pinned', async () => {
    let sentHeaders = new Headers();
    const gw = createGateway({
      baseUrl: 'https://gateway.example',
      reportToken: 'private-report-token',
      controlToken: 'private-control-token',
      token: 'bearer-secret',
      tokenOrigin: 'https://gateway.example',
      fetch: async (_input, init) => {
        sentHeaders = new Headers(init?.headers);
        return Response.json({ ok: true });
      },
    });
    assert.equal(await gw?.reportOutcome('d', 'allow', 'user'), true);
    assert.equal(sentHeaders.get('x-local-decider-report'), null);
    assert.equal(sentHeaders.get('x-local-decider-control'), null);
    assert.equal(sentHeaders.get('authorization'), 'Bearer bearer-secret');
    assert.equal(gw?.bearer, true);
  });

  it('does not send local tokens to a plain HTTP remote gateway', async () => {
    let sentHeaders = new Headers();
    const gw = createGateway({
      baseUrl: 'http://gateway.example',
      reportToken: 'private-report-token',
      controlToken: 'private-control-token',
      token: 'bearer-secret',
      tokenOrigin: 'https://gateway.example',
      fetch: async (_input, init) => {
        sentHeaders = new Headers(init?.headers);
        return Response.json({ ok: true });
      },
    });
    await gw?.reportOutcome('d', 'allow', 'user');
    assert.equal(sentHeaders.get('x-local-decider-report'), null);
    assert.equal(sentHeaders.get('x-local-decider-control'), null);
    assert.equal(sentHeaders.get('authorization'), null);
    assert.equal(gw?.bearer, false);
  });

  it('pins the bearer to an exact https origin and reports whether it is sent', async () => {
    const unpinned = gatewayWithPin(undefined);
    await unpinned.gateway?.health();
    assert.equal(unpinned.gateway?.bearer, false);
    assert.equal(unpinned.headers().get('authorization'), null);
    const pinned = gatewayWithPin('https://GW.example/path/');
    await pinned.gateway?.health();
    assert.equal(pinned.gateway?.bearer, true);
    assert.equal(pinned.headers().get('authorization'), 'Bearer bearer-secret');
  });

  it('is null for an unusable URL', () => {
    assert.equal(createGateway({ baseUrl: 'ftp://x' }), null);
  });

  it('never throws when fetch itself throws', async () => {
    const gw = createGateway({
      baseUrl: url,
      fetch: async () => {
        throw new TypeError('network down');
      },
    });
    assert.equal(await gw?.stats(), null);
  });
});

function recording(
  status: number,
  body: unknown,
): {
  gateway: ReturnType<typeof createGateway>;
  sent: { url: string; body: unknown; type: string | undefined }[];
} {
  const sent: { url: string; body: unknown; type: string | undefined }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    sent.push({ url, body: JSON.parse(init.body as string), type: headers['content-type'] });
    return new Response(JSON.stringify(body), { status });
  }) as typeof globalThis.fetch;
  return { gateway: createGateway({ fetch }), sent };
}

describe('createGateway engine calls', () => {
  it('omits device auto so the gateway keeps its own, and sends JSON', async () => {
    const { gateway, sent } = recording(200, { state: 'starting' });
    assert.deepEqual(await gateway?.selectEngine({ model: 'm', device: 'auto' }), {
      ok: true,
      body: { state: 'starting' },
    });
    await gateway?.selectEngine({ engine: 'fastflowlm', model: 'd3:nano', device: 'cpu' });
    assert.deepEqual(
      sent.map((s) => s.body),
      [{ model: 'm' }, { engine: 'fastflowlm', model: 'd3:nano', device: 'cpu' }],
    );
    assert.ok(sent.every((s) => s.type === 'application/json'));
  });

  it('posts the selection mode to its own endpoint', async () => {
    const { gateway, sent } = recording(200, { mode: 'auto' });
    await gateway?.setSelectionMode('auto');
    assert.deepEqual(sent, [
      { url: sent[0]?.url ?? '', body: { mode: 'auto' }, type: 'application/json' },
    ]);
    assert.match(sent[0]?.url ?? '', /\/v1\/engine\/mode$/);
  });

  it('sends the family with the selection mode only when given', async () => {
    const { gateway, sent } = recording(200, {});
    await gateway?.setSelectionMode('auto', 'vllm-sr/d3-lite');
    await gateway?.setSelectionMode('manual');
    assert.deepEqual(
      sent.map((s) => s.body),
      [{ mode: 'auto', family: 'vllm-sr/d3-lite' }, { mode: 'manual' }],
    );
  });

  it('reads, starts and cancels a benchmark with the right paths, methods and timeouts', async () => {
    const seen: { url: string; method: string | undefined; body: unknown }[] = [];
    const gateway = createGateway({
      controlToken: 'control-secret',
      fetch: (async (url: string, init: RequestInit) => {
        seen.push({
          url: new URL(url).pathname,
          method: init.method,
          body: init.body === undefined ? undefined : JSON.parse(init.body as string),
        });
        return new Response(JSON.stringify({ state: 'running' }), { status: 202 });
      }) as typeof globalThis.fetch,
    });
    assert.deepEqual(await gateway?.benchmark(), { state: 'running' });
    await gateway?.benchmarkStart({ scope: 'family', family: 'f', client: 'cli' });
    await gateway?.benchmarkStart({});
    await gateway?.benchmarkCancel();
    assert.deepEqual(
      seen.map((s) => [s.method, s.url, s.body]),
      [
        ['GET', '/v1/benchmark', undefined],
        ['POST', '/v1/benchmark', { scope: 'family', family: 'f', client: 'paseo' }],
        ['POST', '/v1/benchmark', { client: 'paseo' }],
        ['POST', '/v1/benchmark/cancel', {}],
      ],
    );
  });

  it('uses 3 s to read a benchmark and 10 s to start or cancel one', async () => {
    const timeouts: number[] = [];
    const real = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = (ms: number) => {
      timeouts.push(ms);
      return real(ms);
    };
    try {
      const gateway = createGateway({
        fetch: (async () => Response.json({})) as unknown as typeof globalThis.fetch,
      });
      await gateway?.benchmark();
      await gateway?.benchmarkStart({});
      await gateway?.benchmarkCancel();
    } finally {
      AbortSignal.timeout = real;
    }
    assert.deepEqual(timeouts, [3000, 10_000, 10_000]);
  });

  it('reports a benchmark 409 or 400 as the gateway error message', async () => {
    const busy = recording(409, { error: 'a benchmark is already running' });
    assert.deepEqual(await busy.gateway?.benchmarkStart({}), {
      ok: false,
      error: 'a benchmark is already running',
    });
    const none = recording(409, { error: 'no benchmark is running' });
    assert.deepEqual(await none.gateway?.benchmarkCancel(), {
      ok: false,
      error: 'no benchmark is running',
    });
    const bad = recording(400, { error: 'unknown model family "x"' });
    assert.deepEqual(await bad.gateway?.setSelectionMode('auto', 'x'), {
      ok: false,
      error: 'unknown model family "x"',
    });
  });

  it('posts downloads, validation, paths, load and lifecycle to their endpoints', async () => {
    const { gateway, sent } = recording(202, { download: { id: 'dl-1' } });
    await gateway?.downloadModel({ engine: 'fastflowlm', model: 'd3:mini' });
    await gateway?.removeModel({ engine: 'fastflowlm', model: 'd3:mini' });
    await gateway?.validateEngine('fastflowlm');
    await gateway?.setPath('tools.flm', null);
    await gateway?.engineLoad('load');
    await gateway?.engineLoad('unload');
    await gateway?.setLifecycle({ lifecycle: 'lazy', idleUnloadMinutes: 30 });
    assert.deepEqual(
      sent.map((s) => [new URL(s.url).pathname, s.body]),
      [
        ['/v1/models/download', { engine: 'fastflowlm', model: 'd3:mini' }],
        ['/v1/models/remove', { engine: 'fastflowlm', model: 'd3:mini' }],
        ['/v1/engines/validate', { engine: 'fastflowlm' }],
        ['/v1/paths', { key: 'tools.flm', value: null }],
        ['/v1/engine/load', {}],
        ['/v1/engine/unload', {}],
        ['/v1/engine/lifecycle', { lifecycle: 'lazy', idleUnloadMinutes: 30 }],
      ],
    );
    assert.ok(sent.every((s) => s.type === 'application/json'));
  });

  it("reports the gateway's error message, or the status without one", async () => {
    const { gateway } = recording(409, { error: 'd3:mini needs ~12 GB' });
    assert.deepEqual(await gateway?.selectEngine({ model: 'x' }), {
      ok: false,
      error: 'd3:mini needs ~12 GB',
    });
    const bare = recording(500, 'boom');
    assert.deepEqual(await bare.gateway?.downloadModel({ engine: 'e', model: 'm' }), {
      ok: false,
      error: 'HTTP 500',
    });
  });

  it('reports an unreachable gateway without throwing', async () => {
    const gateway = createGateway({
      fetch: async () => {
        throw new TypeError('network down');
      },
    });
    assert.deepEqual(await gateway?.validateEngine('fastflowlm'), {
      ok: false,
      error: 'network down',
    });
  });
});

describe('token URL scoping (plugin)', () => {
  it('classifies loopback hosts', () => {
    for (const yes of [
      'http://127.0.0.1:1',
      'http://127.9.9.9',
      'http://localhost',
      'http://[::1]:8765',
    ]) {
      assert.equal(loopbackUrl(yes), true, yes);
    }
    for (const no of [
      'http://127.0.0.1.evil.test',
      'http://localhost.evil.test',
      'https://example.com',
      'not a url',
    ]) {
      assert.equal(loopbackUrl(no), false, no);
    }
  });

  it('derives validated origins without defaulting or normalising false negatives', () => {
    assert.equal(originOf(''), null);
    assert.equal(originOf('   '), null);
    for (const bad of ['https://u:p@h', 'https://h\\x', 'https://h:99999', 'https://h\n/path']) {
      assert.equal(originOf(bad), null, bad);
    }
    assert.equal(originOf('HTTPS://GW.Example:8443/x/'), 'https://gw.example:8443');
    assert.equal(originOf('  HTTPS://GW.Example:8443/x/\n '), 'https://gw.example:8443');
    assert.equal(originOf('https://[2001:db8::1]:8443'), 'https://[2001:db8::1]:8443');
    assert.equal(bearerAllowed('http://127.0.0.1:1', undefined), true);
    assert.equal(bearerAllowed('https://gw.example', undefined), false);
    assert.equal(bearerAllowed('https://gw.example/path', 'https://gw.example'), true);
    assert.equal(bearerAllowed('https://gw.example', 'HTTPS://GW.EXAMPLE/'), true);
    assert.equal(bearerAllowed('https://gw.example', 'https://elsewhere'), false);
    assert.equal(bearerAllowed('http://gw.example', 'http://gw.example'), false);
    assert.equal(bearerAllowed('https://[2001:db8::1]:8443', 'https://[2001:db8::1]:8443'), true);
    assert.equal(bearerAllowed('https://gw.example.', 'https://gw.example'), false);
    assert.equal(bearerAllowed('https://h', 'https://h:443'), false);
    assert.equal(bearerAllowed('invalid', 'invalid'), false);
    assert.equal(bearerAllowed('https://h', ''), false);
  });
});

describe('agent reads', () => {
  const CONTROL = 'C'.repeat(43);
  const VIEW = {
    decisionId: '11111111-1111-4111-8111-111111111111',
    policy: 'turn-outcome',
    action: 'log',
    enforced: false,
    primary: { question: 'outcome', answer: 'done', confidence: 0.91 },
    failedOpen: false,
    truncated: false,
  };

  interface Seen {
    url: string;
    method: string;
    headers: Headers;
    redirect: string | undefined;
    body: unknown;
  }

  function seeing(
    baseUrl: string,
    reply: () => Response,
    extra: { controlToken?: string } = {},
  ): { gateway: NonNullable<ReturnType<typeof createGateway>>; seen: Seen[] } {
    const seen: Seen[] = [];
    const gateway = createGateway({
      baseUrl,
      controlToken: CONTROL,
      ...extra,
      fetch: async (input, init) => {
        seen.push({
          url: input instanceof Request ? input.url : String(input),
          method: init?.method ?? 'GET',
          headers: new Headers(init?.headers),
          redirect: init?.redirect,
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        });
        return reply();
      },
    });
    assert.ok(gateway);
    return { gateway, seen };
  }

  const request = { harness: 'mcp' as const, input: { request: 'x' }, sessionId: 'a-1' };

  it('decideAgent posts with ?view=agent, no redirects, and returns the projection', async () => {
    const { gateway, seen } = seeing('http://127.0.0.1:8765', () => Response.json(VIEW));
    const result = await gateway.decideAgent('turn-outcome', request);
    assert.deepEqual(result, { ok: true, value: VIEW });
    assert.equal(seen[0]?.url, 'http://127.0.0.1:8765/v1/decide/turn-outcome?view=agent');
    assert.equal(seen[0]?.redirect, 'error');
    assert.deepEqual(seen[0]?.body, { ...request, budgetMs: 1500 });
  });

  it('drops any field outside the projection, and rejects a full decision', async () => {
    const leaky = { ...VIEW, answers: { q: {} }, rule: 1, engine: 'e', precedentKey: 'k' };
    const { gateway } = seeing('http://127.0.0.1:8765', () => Response.json(leaky));
    const result = await gateway.decideAgent('turn-outcome', request);
    assert.deepEqual(result, { ok: true, value: VIEW });
    const { failedOpen: _omitted, ...old } = VIEW;
    const older = seeing('http://127.0.0.1:8765', () => Response.json({ ...old, answers: {} }));
    assert.deepEqual(await older.gateway.decideAgent('turn-outcome', request), {
      ok: false,
      error: 'unexpected gateway response',
    });
  });

  it('turns 403, a network error and a timeout into errors without throwing', async () => {
    const forbidden = seeing('http://127.0.0.1:8765', () =>
      Response.json({ error: 'policy not available to agents' }, { status: 403 }),
    );
    assert.deepEqual(await forbidden.gateway.decideAgent('permission', request), {
      ok: false,
      error: 'policy not available to agents',
    });
    const down = createGateway({
      baseUrl: 'http://127.0.0.1:8765',
      fetch: async () => {
        throw new TypeError('fetch failed\nsecond line');
      },
    });
    assert.ok(down);
    const failed = await down.decideAgent('turn-outcome', request);
    assert.equal(failed.ok, false);
    assert.ok(!/[\n\r]/.test((failed as { error: string }).error));
    const slow = createGateway({
      baseUrl: 'http://127.0.0.1:8765',
      fetch: async (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    assert.ok(slow);
    const timedOut = await slow.decideAgent('turn-outcome', request, { timeoutMs: 20 });
    assert.equal(timedOut.ok, false);
  });

  it('decision sends the control token to loopback only, encoded, with ?view=agent', async () => {
    const { gateway, seen } = seeing('http://127.0.0.1:8765', () => Response.json(VIEW));
    assert.deepEqual(await gateway.decision('a/b'), { ok: true, value: VIEW });
    assert.equal(seen[0]?.url, 'http://127.0.0.1:8765/v1/decisions/a%2Fb?view=agent');
    assert.equal(seen[0]?.headers.get('x-local-decider-control'), CONTROL);
    assert.equal(seen[0]?.redirect, 'error');
  });

  it('decision refuses a remote gateway before any fetch', async () => {
    const { gateway, seen } = seeing('https://gw.example', () => Response.json(VIEW));
    assert.deepEqual(await gateway.decision('id'), {
      ok: false,
      error: 'explain needs a loopback gateway',
    });
    assert.equal(seen.length, 0);
    const bare = createGateway({ baseUrl: 'http://127.0.0.1:8765' });
    assert.equal((await bare?.decision('id'))?.ok, false);
  });

  it('decision maps 404 to unknown decision', async () => {
    const { gateway } = seeing('http://127.0.0.1:8765', () =>
      Response.json({ error: 'unknown decision' }, { status: 404 }),
    );
    assert.deepEqual(await gateway.decision('x'), { ok: false, error: 'unknown decision' });
  });

  it('agentPolicies reads and validates the trimmed list', async () => {
    const list = [
      {
        id: 'turn-outcome',
        description: 'd',
        inputKeys: ['request'],
        questions: { q: { instructions: 'i', options: ['a', 'b'] } },
      },
    ];
    const { gateway, seen } = seeing('http://127.0.0.1:8765', () => Response.json(list));
    assert.deepEqual(await gateway.agentPolicies(), { ok: true, value: list });
    assert.equal(seen[0]?.url, 'http://127.0.0.1:8765/v1/policies?view=agent');
    const bad = seeing('http://127.0.0.1:8765', () => Response.json([{ id: 1 }]));
    assert.equal((await bad.gateway.agentPolicies()).ok, false);
  });

  it('keeps primary probabilities, accepts a view without them, and rejects bad ones', async () => {
    const probabilities = { done: 0.91, stuck: 0.09 };
    const withP = { ...VIEW, primary: { ...VIEW.primary, probabilities } };
    const live = seeing('http://127.0.0.1:8765', () => Response.json(withP));
    assert.deepEqual(await live.gateway.decideAgent('turn-outcome', request), {
      ok: true,
      value: withP,
    });
    const older = seeing('http://127.0.0.1:8765', () => Response.json(VIEW));
    const plain = await older.gateway.decideAgent('turn-outcome', request);
    assert.ok(plain.ok && plain.value.primary !== undefined);
    assert.equal('probabilities' in plain.value.primary, false);
    const bad = seeing('http://127.0.0.1:8765', () =>
      Response.json({ ...VIEW, primary: { ...VIEW.primary, probabilities: { done: 'x' } } }),
    );
    assert.equal((await bad.gateway.decideAgent('turn-outcome', request)).ok, false);
  });
});

function replying(reply: () => Response): {
  gateway: NonNullable<ReturnType<typeof createGateway>>;
  seen: { url: string; body: unknown }[];
} {
  const seen: { url: string; body: unknown }[] = [];
  const gateway = createGateway({
    baseUrl: 'http://127.0.0.1:8765',
    fetch: async (input, init) => {
      seen.push({
        url: input instanceof Request ? input.url : input.toString(),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return reply();
    },
  });
  assert.ok(gateway);
  return { gateway, seen };
}

describe('classify', () => {
  const CLASSIFY = {
    decisionId: '22222222-2222-4222-8222-222222222222',
    answer: 'positive',
    confidence: 0.87,
    probabilities: { positive: 0.87, negative: 0.13 },
    failedOpen: false,
    truncated: false,
  };
  const ask = {
    question: 'Sentiment?',
    options: ['positive', 'negative'],
    text: 'Great.',
  };

  it('posts harness mcp with only the classify fields, never sessionId or workspace', async () => {
    const { gateway, seen } = replying(() => Response.json(CLASSIFY));
    const leaky = {
      ...ask,
      criteria: { positive: 'Praise.' },
      sessionId: 's',
      workspace: { cwd: '/' },
    };
    assert.deepEqual(await gateway.classify(leaky, { timeoutMs: 20_000 }), {
      ok: true,
      value: CLASSIFY,
    });
    assert.equal(seen[0]?.url, 'http://127.0.0.1:8765/v1/classify');
    assert.deepEqual(seen[0]?.body, {
      harness: 'mcp',
      ...ask,
      criteria: { positive: 'Praise.' },
      budgetMs: 19_500,
    });
    await gateway.classify({ ...ask, context: 'c', budgetMs: 15_000 });
    assert.deepEqual(seen[1]?.body, { harness: 'mcp', ...ask, context: 'c', budgetMs: 15_000 });
  });

  it('accepts a failed-open view and fails closed on a mismatched body', async () => {
    const open = { decisionId: 'd', failedOpen: true, truncated: false };
    assert.deepEqual(await replying(() => Response.json(open)).gateway.classify(ask), {
      ok: true,
      value: open,
    });
    for (const body of [
      { ...open, confidence: 0.5 },
      { ...CLASSIFY, failedOpen: true },
      { decisionId: 'd', failedOpen: false, truncated: false },
      { ...CLASSIFY, answer: 'sarcastic', probabilities: { sarcastic: 0.9, positive: 0.1 } },
      { ...CLASSIFY, probabilities: { positive: 0.87, sarcastic: 0.13 } },
      { ...CLASSIFY, probabilities: { negative: 1 } },
      { ...CLASSIFY, confidence: 2 },
      { ...CLASSIFY, confidence: Number.NaN },
      { ...CLASSIFY, probabilities: { positive: 1.2, negative: -0.2 } },
      { ...CLASSIFY, probabilities: undefined },
      { ...CLASSIFY, probabilities: { positive: '1' } },
      { ...CLASSIFY, failedOpen: 'no' },
      { policy: 'p', action: 'log', answers: {} },
    ]) {
      assert.deepEqual(
        await replying(() => Response.json(body)).gateway.classify(ask),
        { ok: false, error: 'unexpected gateway response' },
        JSON.stringify(body),
      );
    }
    const extra = await replying(() =>
      Response.json({ ...CLASSIFY, error: 'engine text', answers: {} }),
    ).gateway.classify(ask);
    assert.deepEqual(extra, { ok: true, value: CLASSIFY });
  });

  it('maps each refusal to a fixed message', async () => {
    const cases: [number, unknown, string][] = [
      [
        400,
        {
          error:
            'options: must be a list of 2..10 option ids; text: must be a string of 1..32000 characters with non-whitespace',
        },
        'invalid classify request: options: must be a list of 2..10 option ids; text: must be a string of 1..32000 characters with non-whitespace',
      ],
      [400, { error: 'question: UPSTREAM-MARKER reflected' }, 'invalid classify request'],
      [400, { error: 'invalid JSON' }, 'invalid classify request'],
      [400, { error: `x: ${'y'.repeat(300)}` }, 'invalid classify request'],
      [400, null, 'invalid classify request'],
      [
        403,
        { error: 'whatever the gateway says' },
        'classify is off for agents; turn it on with: local-decider config mcp-classify on',
      ],
      [404, { error: 'not found' }, 'gateway too old for classify; update local-decider'],
      [503, { error: 'too many classifications; retry later' }, 'decider busy, retry later'],
      [401, { error: 'UPSTREAM-MARKER token' }, 'the gateway refused the plugin token'],
      [413, { error: 'UPSTREAM-MARKER size' }, 'classify request too large'],
      [502, { error: 'UPSTREAM-MARKER engine error' }, 'classify failed (gateway HTTP 502)'],
    ];
    for (const [status, body, error] of cases) {
      const { gateway } = replying(() => Response.json(body, { status }));
      assert.deepEqual(await gateway.classify(ask), { ok: false, error }, String(status));
    }
  });

  it('never relays a thrown request or a non-JSON body', async () => {
    const thrown = createGateway({
      baseUrl: 'http://127.0.0.1:8765',
      fetch: async () => {
        throw new TypeError('TRANSPORT-MARKER connect ECONNREFUSED');
      },
    });
    assert.deepEqual(await thrown?.classify(ask), {
      ok: false,
      error: 'local-decider gateway unreachable or too slow',
    });
    const html = replying(() => new Response('<html>UPSTREAM-MARKER</html>', { status: 200 }));
    assert.deepEqual(await html.gateway.classify(ask), {
      ok: false,
      error: 'unexpected gateway response',
    });
  });
});
