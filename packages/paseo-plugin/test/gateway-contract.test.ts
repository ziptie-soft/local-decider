// The plugin's gateway client against a real gateway of the version it pins
// (@ziptie-soft/local-decider/testing, a devDependency: Paseo installs none).
import type { PluginHookAgent } from '@getpaseo/plugin/server';
import type { AgentPermissionRequest } from '@getpaseo/protocol/agent-types';
import { startTestGateway, type TestGateway } from '@ziptie-soft/local-decider/testing';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { Background } from '../server/background.ts';
import { gatewaySource } from '../server/gateway-source.ts';
import { createPermissionHandlers } from '../server/permission.ts';
import { createStatusHandler } from '../server/rpc.ts';
import { versionRow } from '../shared/gateway-version.ts';
import type { Gateway } from '../shared/gateway.ts';
import type { DeciderSettings } from '../shared/settings.ts';
import { statusSchema } from '../shared/status.ts';
import { ctx, deps, fakePaseo, settings } from './fakes.ts';

const TOKEN = 'paseo-contract-token-0123456789';
const manifest = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
) as { localDecider: { gateway: string } };
const pinned = manifest.localDecider.gateway;

const agent: PluginHookAgent = {
  id: 'a1',
  workspaceId: 'w1',
  parentAgentId: null,
  provider: 'claude',
  cwd: '/p',
  title: null,
  background: false,
  metadata: {},
};

const request: AgentPermissionRequest = {
  id: 'r1',
  provider: 'claude',
  name: 'Bash',
  kind: 'tool',
  input: { command: 'git status --short' },
};

let gw: TestGateway;

before(async () => {
  gw = await startTestGateway({
    token: TOKEN,
    config: { policies: { permission: { mode: 'act' } } },
  });
});
after(async () => gw.close());

it('pins the gateway it is tested against', () => {
  assert.equal(pinned, gw.version);
});

const endpoints = [
  { name: 'a gateway URL setting, over TCP', socket: false },
  { name: 'the default settings, over the Unix socket', socket: true },
];

for (const endpoint of endpoints) {
  describe(
    `gateway contract: ${endpoint.name}`,
    {
      skip: endpoint.socket && process.platform === 'win32',
    },
    () => {
      let current: DeciderSettings;
      let gateway: Gateway;

      before(() => {
        // The default settings (127.0.0.1:8765, socket on), or a URL setting with the socket off.
        current = settings({
          ...(endpoint.socket ? {} : { gatewayUrl: gw.url, useSocket: false }),
          modes: { 'turn-outcome': 'shadow', 'permission': 'act', 'routing': 'shadow' },
        });
        // As the daemon builds it (index.server.ts): bearer from its environment, local tokens
        // and the socket from the gateway's directories.
        const source = gatewaySource({
          env: { ...gw.env, LOCAL_DECIDER_TOKEN: TOKEN },
          log: () => {},
          clientId: 'paseo/contract',
        });
        const built = source(current.gatewayUrl, current.useSocket);
        assert.ok(built !== null);
        gateway = built;
      });

      /** Fails before any decision when the client reached another gateway (say :8765). */
      async function assertHarness(): Promise<void> {
        if (endpoint.socket) assert.notEqual(gw.socket, null);
        assert.equal((await gateway.health({ timeoutMs: 1000 }))?.engine, 'fake');
      }

      it('reads /health into the status RPC and its version row', async () => {
        await assertHarness();
        const status = createStatusHandler(
          { gateway: async () => gateway, settings: async () => current },
          () => new Date(0),
          () => {},
          undefined,
          pinned,
        );
        const result = statusSchema.parse(await status());
        assert.equal(result.up, true);
        assert.equal(result.status, 'ok');
        assert.equal(result.engineState, 'ready');
        assert.equal(result.model, 'fake-model');
        assert.equal(result.version, gw.version);
        assert.deepEqual(versionRow(result.version, result.pinnedVersion), {
          label: `Gateway ${pinned}`,
          hint: 'Matches the version this plugin is built for.',
        });
      });

      it('auto-allows a Bash permission request that permission allows in act', async () => {
        await assertHarness();
        gw.answer({ allow: 0.97, ask: 0.02, deny: 0.01 });
        // One command per endpoint: the gateway caches answers.
        const command = `git status --short ${endpoint.socket ? 'socket' : 'tcp'}`;
        const seen = gw.requests.length;
        const paseo = fakePaseo([{ item: { type: 'user_message', text: 'Show what changed' } }]);
        const background = new Background();
        const handlers = createPermissionHandlers(deps(current, gateway), background);
        await handlers.before({ agent, request: { ...request, input: { command } } }, ctx(paseo));
        await background.idle();
        assert.equal(gw.requests.length, seen + 1, 'the test gateway decided');
        assert.deepEqual(paseo.agent.responses, [
          { requestId: 'r1', response: { behavior: 'allow' } },
        ]);
        const sent = gw.requests.at(-1);
        assert.deepEqual(Object.keys(sent?.questions ?? {}), ['verdict']);
        assert.ok(JSON.stringify(sent?.state).includes(command));
      });
    },
  );
}
