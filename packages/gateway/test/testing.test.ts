import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { startTestGateway, type TestGateway } from '../src/testing.ts';
import { GATEWAY_VERSION } from '../src/version.ts';

const TOKEN = 'contract-test-token-0123456789';

describe('startTestGateway', () => {
  let gw: TestGateway;
  const auth = { authorization: `Bearer ${TOKEN}` };

  before(async () => {
    gw = await startTestGateway({
      token: TOKEN,
      config: { policies: { 'command-risk': { mode: 'act' } } },
      answer: { safe: 0.02, caution: 0.03, dangerous: 0.95 },
    });
  });
  after(async () => gw.close());

  it('is the package subpath export', async () => {
    const exported = await import('@ziptie-soft/local-decider/testing');
    assert.equal(exported.startTestGateway, startTestGateway);
  });

  it('listens on loopback and needs the bearer token', async () => {
    assert.match(gw.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal((await fetch(`${gw.url}/health`)).status, 401);
    const res = await fetch(`${gw.url}/health`, { headers: auth });
    assert.equal(res.status, 200);
    const health = (await res.json()) as Record<string, unknown>;
    assert.equal(health['version'], GATEWAY_VERSION);
    assert.equal(gw.version, GATEWAY_VERSION);
    assert.equal(health['status'], 'ok');
    assert.equal(health['engineState'], 'ready');
  });

  it(
    'serves the Unix socket a default-endpoint client finds from its env',
    { skip: process.platform === 'win32' },
    async () => {
      assert.equal(gw.socket, join(gw.env['LOCAL_DECIDER_HOME'] ?? '', 'run', 'gateway.sock'));
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = request(
          { socketPath: gw.socket ?? '', path: '/health', headers: auth },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(status, 200);
    },
  );

  it('reports the engine state it is given', async () => {
    gw.engine.state = 'starting';
    try {
      const res = await fetch(`${gw.url}/health`, { headers: auth });
      assert.equal(((await res.json()) as Record<string, unknown>)['status'], 'degraded');
    } finally {
      gw.engine.state = 'ready';
    }
  });

  it('decides with the bundled policies, the config and the scripted answers', async () => {
    const decide = async (): Promise<Record<string, unknown>> => {
      const res = await fetch(`${gw.url}/v1/decide/command-risk`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ harness: 'pi', input: { tool: 'bash', command: 'make wipe' } }),
      });
      assert.equal(res.status, 200);
      return (await res.json()) as Record<string, unknown>;
    };
    const denied = await decide();
    assert.equal(denied['action'], 'deny');
    assert.equal(denied['mode'], 'act');
    assert.equal(denied['enforced'], true);
    assert.equal(gw.requests.length, 1);
    assert.deepEqual(Object.keys(gw.requests[0]?.questions ?? {}), ['risk']);
    gw.answer({ safe: 0.97, caution: 0.02, dangerous: 0.01 });
    assert.equal((await decide())['action'], 'log');
    assert.equal(gw.requests.length, 2);
  });

  it('points clients at its config directory, where the control token is', () => {
    const file = join(gw.env['LOCAL_DECIDER_CONFIG_DIR'] ?? '', 'control-token');
    assert.equal(gw.paths.config, gw.env['LOCAL_DECIDER_CONFIG_DIR']);
    assert.match(readFileSync(file, 'utf8').trim(), /^[A-Za-z0-9_-]{43}$/);
  });
});

describe('TestGateway.close', () => {
  it('stops the gateway and removes its directories', async () => {
    const gw = await startTestGateway();
    assert.equal((await fetch(`${gw.url}/health`)).status, 200, 'no token: loopback open');
    await gw.close();
    assert.equal(existsSync(gw.paths.data), false);
    assert.equal(existsSync(gw.paths.config), false);
    await assert.rejects(fetch(`${gw.url}/health`));
  });
});
