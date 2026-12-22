import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { doctorText, NO_DOCTOR } from '../src/doctor.ts';
import { createGatewayClient, type GatewayHealth } from '../src/gateway.ts';
import { isDoctorAnswer, isEngineInput, type PanelState } from '../src/panel-protocol.ts';
import { doctorView, engineNotice, fixButtons } from '../src/panel/model.ts';

const GATEWAY_URL = 'http://127.0.0.1:8765';

function client(
  reply: (path: string, init: RequestInit | undefined) => Response,
  seen: string[] = [],
  controlToken: () => string | undefined = () => 'control-token',
): ReturnType<typeof createGatewayClient> {
  return createGatewayClient({
    url: GATEWAY_URL,
    defaultEndpoint: false,
    clientId: 'orca/0.1.0',
    env: {},
    controlToken,
    fetch: async (url, init) => {
      const path = new URL(url instanceof Request ? url.url : url.toString()).pathname;
      const control = new Headers(init?.headers).get('x-local-decider-control') ?? '-';
      seen.push(
        `${init?.method ?? 'GET'} ${path} ${control} ${typeof init?.body === 'string' ? init.body : ''}`,
      );
      return reply(path, init);
    },
  });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

const RESTART = { id: 'restart-engine', label: 'Restart engine', description: 'restart it' };
const USE_MPS = { id: 'set-device:mps', label: 'Use mps' };

const degraded: GatewayHealth = {
  status: 'degraded',
  version: '3.9.0',
  engineState: 'stopped',
  engineError: { kind: 'crashed', message: 'engine exited with code 2' },
  engineActions: [RESTART, USE_MPS],
};

function panel(gateway: GatewayHealth, over: Partial<PanelState> = {}): PanelState {
  return {
    health: 'degraded',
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

describe('gateway client engine actions', () => {
  it('carries engineActions from /health, dropping malformed ids', async () => {
    const health = await client(() =>
      json({
        status: 'degraded',
        engineActions: [RESTART, { id: 'Bad id', label: 'x' }, { id: 'no-label' }],
      }),
    ).health(100);
    assert.deepEqual(health, { status: 'degraded', engineActions: [RESTART] });
    const none = await client(() => json({ status: 'ok', engineActions: [] })).health(100);
    assert.deepEqual(none, { status: 'ok' });
  });

  it('posts {action} to /v1/engine/fix with the control token', async () => {
    const seen: string[] = [];
    const gw = client(() => json({ message: 'engine restarting' }), seen);
    assert.deepEqual(await gw.engineFix('restart-engine', 100), {
      ok: true,
      message: 'engine restarting',
    });
    assert.deepEqual(seen, ['POST /v1/engine/fix control-token {"action":"restart-engine"}']);
  });

  it("surfaces a 409's error text", async () => {
    const gw = client(() => json({ error: 'restart-engine is not offered now' }, 409));
    assert.deepEqual(await gw.engineFix('restart-engine', 100), {
      ok: false,
      status: 409,
      message: 'restart-engine is not offered now',
    });
  });

  it('reads /v1/doctor, and reports its status otherwise', async () => {
    const seen: string[] = [];
    const report = {
      findings: [{ level: 'error', message: 'engine exited', fix: 'remove --x' }],
      log: ['a', 'b'],
      actions: [RESTART],
    };
    assert.deepEqual(await client(() => json(report), seen).doctor(100), { ok: true, report });
    assert.deepEqual(seen, ['GET /v1/doctor control-token ']);
    const old = await client(() => json({ error: 'not found' }, 404)).doctor(100);
    assert.equal(old.ok ? 200 : old.status, 404);
    assert.deepEqual(await client(() => json({ nope: true })).doctor(100), {
      ok: false,
      message: 'the gateway sent no diagnostics',
    });
  });

  it('sends nothing without the control token', async () => {
    const seen: string[] = [];
    const gw = client(
      () => json({}),
      seen,
      () => undefined,
    );
    assert.equal((await gw.engineFix('restart-engine', 100)).ok, false);
    assert.equal((await gw.doctor(100)).ok, false);
    assert.deepEqual(seen, []);
  });
});

describe('panel protocol for fixes and diagnostics', () => {
  it('accepts fix ids of the gateway form only', () => {
    for (const id of ['restart-engine', 'set-device:mps', 'remove-extra-arg:--no-batch-tune']) {
      assert.equal(isEngineInput({ action: 'fix', id }), true, id);
    }
    for (const id of ['', 'Restart', 'set-device:', 'a:b c', 'x:' + 'y'.repeat(61), 1]) {
      assert.equal(isEngineInput({ action: 'fix', id }), false, String(id));
    }
    assert.equal(isEngineInput({ action: 'fix' }), false);
  });

  it('recognises doctor answers', () => {
    assert.equal(isDoctorAnswer({ unavailable: 'x' }), true);
    assert.equal(isDoctorAnswer({ report: { findings: [], log: [], actions: [] } }), true);
    assert.equal(isDoctorAnswer({ report: { findings: [] } }), false);
    assert.equal(isDoctorAnswer(null), false);
  });
});

describe('panel engine action buttons', () => {
  it('renders one button per offered action in the engine callout', () => {
    assert.deepEqual(engineNotice(panel(degraded))?.actions, [
      { id: 'restart-engine', label: 'Restart engine', tooltip: 'restart it', disabled: false },
      { id: 'set-device:mps', label: 'Use mps', disabled: false },
    ]);
  });

  it('disables them without control', () => {
    for (const over of [
      { control: 'remote' },
      { control: 'no-token' },
      { health: 'offline' },
    ] as const) {
      assert.ok(fixButtons(panel(degraded, over), [RESTART, USE_MPS]).every((b) => b.disabled));
    }
  });

  it('shows no buttons for an older gateway', () => {
    const { engineActions: _, ...old } = degraded;
    assert.equal(engineNotice(panel(old))?.actions, undefined);
  });
});

describe('panel diagnostics view', () => {
  it('shows findings, the log and the actions', () => {
    const view = doctorView(panel(degraded), {
      report: {
        findings: [
          { level: 'error', message: 'engine exited', fix: 'remove --x' },
          { level: 'warn', message: 'slow device' },
        ],
        log: ['one', 'two'],
        actions: [USE_MPS],
      },
    });
    assert.deepEqual(view, {
      findings: [
        { tone: 'danger', text: 'error: engine exited', fix: 'remove --x' },
        { tone: 'warning', text: 'warn: slow device' },
      ],
      logTitle: 'Engine log (last 2 lines)',
      log: 'one\ntwo',
      actions: [{ id: 'set-device:mps', label: 'Use mps', disabled: false }],
    });
  });

  it('says ok when nothing is found', () => {
    const view = doctorView(panel(degraded), { report: { findings: [], log: [], actions: [] } });
    assert.equal(view.ok, 'ok: no engine problems found');
    assert.equal(view.logTitle, undefined);
    assert.deepEqual(view.findings, []);
  });

  it('names the CLI on an older gateway', () => {
    assert.deepEqual(doctorView(panel(degraded), { unavailable: NO_DOCTOR }), {
      unavailable:
        'This gateway version has no diagnostics; run `local-decider doctor` in a terminal',
      findings: [],
      log: '',
      actions: [],
    });
  });

  it('prints the same for the command', () => {
    assert.equal(
      doctorText({ report: { findings: [], log: [], actions: [] } }),
      'local-decider diagnostics\nok: no engine problems found',
    );
    assert.equal(doctorText({ unavailable: NO_DOCTOR }), `local-decider diagnostics: ${NO_DOCTOR}`);
  });
});
