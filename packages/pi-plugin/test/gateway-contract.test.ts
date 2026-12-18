// The extension's gateway client against a real gateway of the version it pins
// (@ziptie-soft/local-decider/testing, a devDependency: pi installs none).
import { startTestGateway, type TestGateway } from '@ziptie-soft/local-decider/testing';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { resolveConfig } from '../extension/config.ts';
import { createGateway, type Gateway } from '../extension/gateway.ts';
import { createExtension } from '../extension/index.ts';
import type { PiAPI, PiContext, ToolCallEvent, ToolCallResult } from '../extension/pi-types.ts';
import { bash, fakeCtx } from './gate-fixtures.ts';

const TOKEN = 'pi-contract-token-0123456789';
const manifest = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
) as { localDecider: { gateway: string } };

type ToolCall = (event: ToolCallEvent, ctx: PiContext) => Promise<ToolCallResult | undefined>;

/** The extension's `tool_call` handler, configured from the environment as pi loads it. */
function toolCallHandler(env: Record<string, string>): ToolCall {
  let handler: ToolCall | undefined;
  const pi: PiAPI = {
    on: ((name: string, fn: ToolCall) => {
      if (name === 'tool_call') handler = fn;
      return () => {};
    }) as PiAPI['on'],
    registerFlag: () => {},
    getFlag: () => undefined,
    registerCommand: () => {},
    registerProvider: () => {},
  };
  createExtension({ env, platform: 'linux' })(pi);
  assert.ok(handler !== undefined);
  return handler;
}

/** The client as the extension builds it from its environment (`createState`). */
function gatewayFor(env: Record<string, string>): Gateway {
  const { config } = resolveConfig(env, {});
  return createGateway({
    url: config.url,
    clientId: 'pi/contract',
    defaultEndpoint: config.defaultEndpoint === true,
    env,
    token: config.token,
  });
}

let gw: TestGateway;

before(async () => {
  gw = await startTestGateway({
    token: TOKEN,
    config: { policies: { 'command-risk': { mode: 'act' } } },
  });
});
after(async () => gw.close());

it('pins the gateway it is tested against', () => {
  assert.equal(manifest.localDecider.gateway, gw.version);
});

const endpoints = [
  { name: 'LOCAL_DECIDER_URL, over TCP', socket: false },
  { name: 'the default endpoint (no LOCAL_DECIDER_URL), over the Unix socket', socket: true },
];

for (const endpoint of endpoints) {
  describe(
    `gateway contract: ${endpoint.name}`,
    {
      skip: endpoint.socket && process.platform === 'win32',
    },
    () => {
      let env: Record<string, string>;

      before(() => {
        env = endpoint.socket
          ? { ...gw.env, LOCAL_DECIDER_TOKEN: TOKEN }
          : { ...gw.env, LOCAL_DECIDER_URL: gw.url, LOCAL_DECIDER_TOKEN: TOKEN };
      });

      /** Fails before any decision when the client reached another gateway (say :8765). */
      async function assertHarness(): Promise<void> {
        assert.equal(resolveConfig(env, {}).config.defaultEndpoint, endpoint.socket);
        if (endpoint.socket) assert.notEqual(gw.socket, null);
        gw.engine.state = 'failed';
        try {
          // The pi client reads only `status`: a `down` that follows the scripted engine proves
          // it reached the test gateway.
          assert.equal(await gatewayFor(env).healthStatus?.({ timeoutMs: 1000 }), 'down');
        } finally {
          gw.engine.state = 'ready';
        }
      }

      it("reads /health's status as the extension's health", async () => {
        await assertHarness();
        const gateway = gatewayFor(env);
        assert.equal(await gateway.healthStatus?.({ timeoutMs: 1000 }), 'ok');
        assert.equal(await gateway.health({ timeoutMs: 1000 }), true);
        const anonymous = Object.fromEntries(
          Object.entries(env).filter(([key]) => key !== 'LOCAL_DECIDER_TOKEN'),
        );
        assert.equal(
          await gatewayFor(anonymous).healthStatus?.({ timeoutMs: 1000 }),
          null,
          'needs the token',
        );
      });

      it('blocks a bash call that command-risk refuses, in guard mode', async () => {
        await assertHarness();
        gw.answer({ safe: 0.02, caution: 0.03, dangerous: 0.95 });
        // One call per endpoint: the gateway shares a call's decision and caches answers.
        const via = endpoint.socket ? 'socket' : 'tcp';
        const command = `make wipe-cache-${via}`;
        const seen = gw.requests.length;
        const result = await toolCallHandler(env)(bash(command, `call_${via}`), fakeCtx().ctx);
        assert.equal(gw.requests.length, seen + 1, 'the test gateway decided');
        assert.equal(result?.block, true);
        assert.match(
          result?.reason ?? '',
          /^local-decider command-risk: deny \(risk=dangerous, confidence \d\.\d\d\)\. Decision [0-9a-f-]{36}\. Ask the user before retrying\.$/,
        );
        const request = gw.requests.at(-1);
        assert.deepEqual(Object.keys(request?.questions ?? {}), ['risk']);
        assert.ok(JSON.stringify(request?.state).includes(command));
      });
    },
  );
}
