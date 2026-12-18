// The plugin's gateway client against a real gateway of the version it pins
// (@ziptie-soft/local-decider/testing, a devDependency: Orca installs nothing).
import { startTestGateway, type TestGateway } from '@ziptie-soft/local-decider/testing';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createGate } from '../src/gate.ts';
import {
  createGatewayClient,
  isDecision,
  type DecideReply,
  type GatewayClient,
} from '../src/gateway.ts';
import { DEFAULT_SETTINGS, parseSettings, type Settings } from '../src/settings.ts';
import { pollHealth } from '../src/status.ts';
import { event } from './fixtures.ts';

const TOKEN = 'orca-contract-token-0123456789';
const manifest = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
) as { localDecider: { gateway: string } };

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

/** The client as the worker builds it from the plugin settings (`makeClient`). */
function clientFor(settings: Settings): GatewayClient {
  return createGatewayClient({
    url: settings.url,
    defaultEndpoint: settings.defaultEndpoint,
    clientId: 'orca/contract',
    env: gw.env,
    token: TOKEN,
  });
}

const endpoints = [
  { name: 'a gateway URL setting, over TCP', socket: false },
  { name: 'the default endpoint (no URL setting), over the Unix socket', socket: true },
];

for (const endpoint of endpoints) {
  describe(
    `gateway contract: ${endpoint.name}`,
    {
      skip: endpoint.socket && process.platform === 'win32',
    },
    () => {
      let settings: Settings;
      let client: GatewayClient;

      before(() => {
        settings = parseSettings(endpoint.socket ? {} : { gatewayUrl: gw.url });
        client = clientFor(settings);
      });

      /** Fails before any decision when the client reached another gateway (say :8765). */
      async function assertHarness(): Promise<void> {
        assert.equal(settings.defaultEndpoint, endpoint.socket);
        if (endpoint.socket) assert.notEqual(gw.socket, null);
        assert.equal((await client.health(1000))?.engine, 'fake');
      }

      it('reads /health into the status it shows', async () => {
        await assertHarness();
        const health = await client.health(1000);
        assert.equal(health?.version, gw.version);
        assert.equal(health?.engineState, 'ready');
        assert.equal(health?.model, 'fake-model');
        assert.equal(pollHealth(health, 'unknown', undefined), 'ok');
        gw.engine.state = 'starting';
        try {
          assert.equal(pollHealth(await client.health(1000), 'ok', undefined), 'degraded');
        } finally {
          gw.engine.state = 'ready';
        }
      });

      it("reads command-risk's mode with the control token from the gateway's config directory", async () => {
        await assertHarness();
        assert.equal(client.control(), 'ok');
        const rows = await client.policies(1000);
        assert.equal(rows?.find((row) => row.id === 'command-risk')?.mode, 'act');
      });

      it('denies a Claude Code Bash call that command-risk refuses', async () => {
        await assertHarness();
        gw.answer({ safe: 0.02, caution: 0.03, dangerous: 0.95 });
        const seen = gw.requests.length;
        const replies: DecideReply[] = [];
        const gate = createGate({
          settings: () => ({ ...DEFAULT_SETTINGS, ...settings }),
          gateway: () => client,
          cwdFor: async () => '/home/u/proj',
          now: () => Date.now(),
          onReply: (reply) => replies.push(reply),
        });
        // One call per endpoint: the gateway shares a call's decision and caches answers.
        const via = endpoint.socket ? 'socket' : 'tcp';
        const command = `make wipe-cache-${via}`;
        const result = await gate.check(event({ input: { command }, callId: `toolu_${via}` }));
        assert.equal(gw.requests.length, seen + 1, 'the test gateway decided');
        assert.match(
          result?.deny ?? '',
          /^local-decider command-risk: deny \(risk=dangerous, confidence \d\.\d\d\)\. Decision [0-9a-f-]{36}\. Ask the user before retrying\.$/,
        );
        assert.equal(replies.length, 1);
        assert.ok(isDecision(replies[0] ?? null));
        const request = gw.requests.at(-1);
        assert.deepEqual(Object.keys(request?.questions ?? {}), ['risk']);
        assert.ok(JSON.stringify(request?.state).includes(command));
      });
    },
  );
}
