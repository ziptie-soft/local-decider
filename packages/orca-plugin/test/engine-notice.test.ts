import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createGatewayClient, type GatewayHealth } from '../src/gateway.ts';
import { isEngineInput, type PanelState } from '../src/panel-protocol.ts';
import { engineNotice, healthBadge } from '../src/panel/model.ts';
import { statusParams, statusReport, statusView, type StatusState } from '../src/status.ts';

const GATEWAY_URL = 'http://127.0.0.1:8765';

const ENGINE_ERROR = {
  kind: 'unknown-option',
  message: 'strands-decider rejected --no-batch-tune, which engine.extraArgs in config.yaml adds',
  hint: 'remove --no-batch-tune from engine.extraArgs in /Users/x/.config/local-decider/config.yaml; or upgrade strands-decider 0.3.1.dev2 -> 0.5.0: local-decider engine install',
  command: 'local-decider engine install',
  flag: '--no-batch-tune',
  flagSource: 'config',
  restarts: 2,
  exitCode: 2,
} as const;

function healthClient(body: unknown): ReturnType<typeof createGatewayClient> {
  return createGatewayClient({
    url: GATEWAY_URL,
    defaultEndpoint: false,
    clientId: 'orca/0.1.0',
    env: {},
    fetch: async () => new Response(JSON.stringify(body)),
    controlToken: () => 'control-token',
  });
}

function status(gateway: GatewayHealth, over: Partial<StatusState> = {}): StatusState {
  const health = gateway.status === 'ok' ? 'ok' : 'degraded';
  return { mode: 'guard', health, url: GATEWAY_URL, gatewayMode: 'act', gateway, ...over };
}

function panel(gateway: GatewayHealth, over: Partial<PanelState> = {}): PanelState {
  return {
    health: gateway.status === 'ok' ? 'ok' : 'degraded',
    mode: 'guard',
    askAction: 'pass',
    gatewayMode: 'act',
    routingMode: 'shadow',
    turnOutcomeMode: 'shadow',
    decisions: [],
    url: GATEWAY_URL,
    transport: 'tcp',
    control: 'ok',
    cli: { command: 'local-decider' },
    token: { source: 'none', storage: 'unknown', sent: false },
    gateway,
    settings: {
      timeoutMs: 1500,
      autoStart: true,
      autoInstall: false,
      preloadModel: false,
      routing: 'on',
      turnOutcome: 'on',
      statusBar: 'problems',
      gatewayUrl: '',
    },
    ...over,
  };
}

const degraded: GatewayHealth = {
  status: 'degraded',
  version: '3.9.0',
  engine: 'strands',
  engineState: 'stopped',
  detail: 'engine exited with code 2',
  engineError: ENGINE_ERROR,
};

const outdatedWarning: GatewayHealth = {
  status: 'ok',
  version: '3.9.0',
  engineWarnings: [
    {
      kind: 'outdated-engine',
      message: 'strands-decider 0.3.1 is older than 0.5.0',
      hint: 'upgrade it: local-decider engine install',
      command: 'local-decider engine install',
    },
  ],
};

describe('gateway health with engine diagnosis', () => {
  it('parses engineError, engineWarnings, engineUpgrade and detail', async () => {
    const health = await healthClient({
      status: 'degraded',
      detail: 'engine exited',
      engineError: ENGINE_ERROR,
      engineWarnings: [{ kind: 'redundant-arg', message: 'm' }, { kind: 1 }],
      engineUpgrade: { state: 'running', from: '0.3.1', to: '0.5.0', extra: true },
    }).health(100);
    assert.deepEqual(health, {
      status: 'degraded',
      detail: 'engine exited',
      engineError: ENGINE_ERROR,
      engineWarnings: [{ kind: 'redundant-arg', message: 'm' }],
      engineUpgrade: { state: 'running', from: '0.3.1', to: '0.5.0' },
    });
  });

  it('drops malformed engine fields and bounds text', async () => {
    const health = await healthClient({
      status: 'ok',
      detail: 'x'.repeat(500),
      engineError: { kind: 'crashed' },
      engineWarnings: 'nope',
      engineUpgrade: { state: 'exploded' },
    }).health(100);
    assert.deepEqual(health, { status: 'ok', detail: 'x'.repeat(200) });
  });

  it('posts the upgrade and reads its status', async () => {
    const seen: string[] = [];
    const gw = createGatewayClient({
      url: GATEWAY_URL,
      defaultEndpoint: false,
      clientId: 'orca/0.1.0',
      env: {},
      controlToken: () => 'control-token',
      fetch: async (url, init) => {
        seen.push(
          `${url instanceof Request ? url.url : url.toString()} ${typeof init?.body === 'string' ? init.body : ''}`,
        );
        return new Response(JSON.stringify({ status: 'running' }), { status: 202 });
      },
    });
    assert.deepEqual(await gw.engineUpgrade(100), { ok: true, status: 'running' });
    assert.deepEqual(seen, [`${GATEWAY_URL}/v1/engine/upgrade {}`]);
    const refused = createGatewayClient({
      url: GATEWAY_URL,
      defaultEndpoint: false,
      clientId: 'orca/0.1.0',
      env: {},
      controlToken: () => 'control-token',
      fetch: async () =>
        new Response(JSON.stringify({ error: 'not the managed venv' }), { status: 409 }),
    });
    assert.deepEqual(await refused.engineUpgrade(100), {
      ok: false,
      status: 409,
      message: 'not the managed venv',
    });
  });

  it('accepts upgrade as an engine action', () => {
    assert.equal(isEngineInput({ action: 'upgrade' }), true);
    assert.equal(isEngineInput({ action: 'reinstall' }), false);
  });
});

describe('status with an engine error', () => {
  it('shows the reason and the fix in the tooltip, keeping the bar text short', () => {
    const view = statusView(status(degraded));
    assert.equal(view.text, 'ld: degraded');
    assert.equal(view.tone, 'warning');
    assert.match(view.tooltip, /gateway degraded — strands-decider rejected --no-batch-tune/);
    assert.match(view.tooltip, /Fix: remove --no-batch-tune from engine.extraArgs/);
    assert.ok(view.tooltip.length <= 256);
  });

  it('shows the reason, fix and command in the status report', () => {
    const lines = statusReport(status(degraded)).split('\n');
    assert.equal(lines[0], `Gateway degraded · v3.9.0 — ${ENGINE_ERROR.message}`);
    assert.equal(lines[1], `Fix: ${ENGINE_ERROR.hint}`);
    assert.equal(lines[2], 'Run: local-decider engine install');
  });

  it('shows a running upgrade', () => {
    const upgrading = {
      ...degraded,
      engineUpgrade: { state: 'running', from: '0.3.1', to: '0.5.0' },
    } as const;
    assert.match(
      statusReport(status(upgrading)),
      /\nEngine upgrade: running \(0\.3\.1 -> 0\.5\.0\)\n/,
    );
  });

  it('says nothing while the plugin is off', () => {
    assert.equal(statusView(status(degraded, { mode: 'off' })).tooltip, 'local-decider: off');
  });
});

describe('status with an engine warning on an ok gateway', () => {
  it('shows the warning without changing the health', () => {
    const state = status(outdatedWarning);
    const view = statusView(state);
    assert.equal(view.tone, 'success');
    assert.equal(view.text, 'ld: guard+model');
    assert.match(view.tooltip, /— warning: strands-decider 0\.3\.1 is older than 0\.5\.0\. Fix: /);
    const report = statusReport(state).split('\n');
    assert.equal(report[0], 'Gateway ok · v3.9.0');
    assert.equal(report[1], 'Warning: strands-decider 0.3.1 is older than 0.5.0');
    assert.deepEqual(statusParams('id', state, 'problems'), { id: 'id', visible: false });
    assert.equal(healthBadge(panel(outdatedWarning)).tone, 'success');
  });
});

describe('older gateways render unchanged', () => {
  it('ignores detail without engineError or engineWarnings', () => {
    const old: GatewayHealth = { status: 'degraded', version: '3.8.0', detail: 'engine exited' };
    const { detail: _, ...bare } = old;
    for (const recentless of [undefined, null]) {
      assert.deepEqual(statusView(status(old), recentless), statusView(status(bare), recentless));
      assert.equal(statusReport(status(old)), statusReport(status(bare)));
    }
    assert.equal(
      statusView(status(old)).tooltip,
      'local-decider: guarding Claude Code tool calls, gateway degraded',
    );
    assert.equal(engineNotice(panel(old)), undefined);
  });
});

describe('panel engine notice', () => {
  it('shows the reason, hint and command, without an upgrade for unknown-option', () => {
    assert.deepEqual(engineNotice(panel(degraded)), {
      tone: 'danger',
      title: 'Engine not running',
      reason: ENGINE_ERROR.message,
      hint: ENGINE_ERROR.hint,
      command: ENGINE_ERROR.command,
    });
  });

  it('offers the gateway engineActions as buttons; Upgrading engine… while one runs', () => {
    const upgrade = { id: 'upgrade-engine', label: 'Upgrade engine', description: 'pip upgrade' };
    const offered = { ...outdatedWarning, engineActions: [upgrade] };
    assert.deepEqual(engineNotice(panel(offered))?.actions, [
      { id: 'upgrade-engine', label: 'Upgrade engine', tooltip: 'pip upgrade', disabled: false },
    ]);
    const running = {
      ...offered,
      engineUpgrade: { state: 'running', from: '0.3.1', to: '0.5.0' },
    } as const;
    const notice = engineNotice(panel(running));
    assert.deepEqual(notice?.actions, [
      { id: 'upgrade-engine', label: 'Upgrading engine…', tooltip: 'pip upgrade', disabled: true },
    ]);
    assert.equal(notice?.upgradeStatus, 'Engine upgrade: running (0.3.1 -> 0.5.0)');
    assert.equal(engineNotice(panel(offered, { control: 'remote' }))?.actions?.[0]?.disabled, true);
    assert.equal(engineNotice(panel(outdatedWarning))?.actions, undefined);
  });

  it('shows nothing while offline', () => {
    assert.equal(engineNotice(panel(degraded, { health: 'offline' })), undefined);
  });
});
