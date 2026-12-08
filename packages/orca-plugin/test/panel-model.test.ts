import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { PanelState } from '../src/panel-protocol.ts';
import {
  actionReason,
  controlReason,
  gatewayRows,
  healthBadge,
  INSTALL_HINT,
  modeOptions,
  offlineStart,
  outdatedNotice,
  pickedMode,
  pluginRows,
  statsRows,
  TOKEN_RULE,
  tokenView,
  YOUNG_RELEASE_TEXT,
  YOUNG_RELEASE_TITLE,
  youngRelease,
} from '../src/panel/model.ts';
import type { Health } from '../src/status.ts';

function state(over: Partial<PanelState> = {}): PanelState {
  return {
    health: 'ok',
    mode: 'guard',
    askAction: 'pass',
    gatewayMode: 'shadow',
    routingMode: 'shadow',
    turnOutcomeMode: 'shadow',
    decisions: [],
    url: 'http://127.0.0.1:8765',
    transport: 'tcp',
    control: 'ok',
    cli: { command: 'local-decider' },
    token: { source: 'none', storage: 'unknown', sent: false },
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

function routing(over: Partial<PanelState>): string | undefined {
  return pluginRows(state(over)).find((r) => r.label === 'Routing')?.value;
}

function hooksRow(over: Partial<PanelState>): string | undefined {
  return pluginRows(state(over)).find((r) => r.label === 'Agent hooks')?.value;
}

function endOfTurn(turnOutcome: 'on' | 'off', over: Partial<PanelState> = {}): string | undefined {
  return pluginRows(
    state({
      ...over,
      settings: {
        timeoutMs: 1500,
        autoStart: true,
        autoInstall: false,
        preloadModel: false,
        routing: 'on',
        turnOutcome,
        statusBar: 'problems',
        gatewayUrl: '',
      },
    }),
  ).find((r) => r.label === 'End of turn')?.value;
}

describe('panel model', () => {
  it('maps each health to a badge tone', () => {
    const tones: Record<Health, string> = {
      ok: 'success',
      degraded: 'warning',
      down: 'danger',
      offline: 'warning',
      rejected: 'warning',
      outdated: 'warning',
      unknown: 'neutral',
    };
    for (const [health, tone] of Object.entries(tones)) {
      assert.equal(healthBadge(state({ health: health as Health })).tone, tone, health);
    }
  });

  it('explains why control is unavailable', () => {
    assert.equal(controlReason('ok'), undefined);
    assert.equal(
      controlReason('remote'),
      'Needs a local gateway: run the local-decider CLI on the gateway host.',
    );
    assert.doesNotMatch(controlReason('remote') ?? '', /act/);
    assert.match(controlReason('no-token') ?? '', /control token/);
  });

  it('offers Start only for a gateway this machine can start', () => {
    assert.deepEqual(offlineStart(state({ health: 'offline' })), { canStart: true });
    const remote = offlineStart(state({ health: 'offline', control: 'remote' }));
    assert.equal(remote.canStart, false);
    assert.match(remote.note ?? '', /started on their host/);
  });

  it('offers an install anyway after a release younger than 72 hours', () => {
    const launch = 'too-new: the pinned gateway release is younger than 72 hours';
    assert.equal(youngRelease(state({ health: 'offline', launch })), true);
    assert.equal(youngRelease(state({ health: 'ok', launch })), false);
    assert.equal(youngRelease(state({ health: 'offline', launch: 'failed: boom' })), false);
    assert.equal(youngRelease(state({ health: 'offline' })), false);
    assert.equal(YOUNG_RELEASE_TITLE, 'This gateway release is less than 72 hours old');
    assert.match(YOUNG_RELEASE_TEXT, /at your own risk/);
  });

  it('hints at Install the gateway after a start found no gateway', () => {
    const launch =
      'not-installed: gateway is not installed; run: npm install -g @ziptie-soft/local-decider';
    assert.deepEqual(offlineStart(state({ health: 'offline', launch })), {
      canStart: true,
      note: INSTALL_HINT,
    });
    assert.deepEqual(
      offlineStart(
        state({
          health: 'offline',
          launch,
          settings: { ...state().settings, autoInstall: true },
        }),
      ),
      { canStart: true },
    );
    assert.deepEqual(offlineStart(state({ health: 'offline', launch: 'failed: boom' })), {
      canStart: true,
    });
  });

  it('selects no mode when it is unknown or control is not ok', () => {
    assert.equal(pickedMode(state({ gatewayMode: 'act' }), null), 'act');
    assert.equal(pickedMode(state({ gatewayMode: 'unknown' }), null), undefined);
    assert.equal(pickedMode(state({ control: 'remote', gatewayMode: 'act' }), null), undefined);
    assert.equal(pickedMode(state({ control: 'no-token' }), null), undefined);
    assert.equal(pickedMode(state({ gatewayMode: 'unknown' }), 'off'), 'off');
  });

  it('disables actions with a reason when the gateway is offline', () => {
    assert.equal(actionReason(state()), undefined);
    assert.equal(actionReason(state({ health: 'offline' })), 'gateway offline');
    assert.match(
      actionReason(state({ health: 'offline', control: 'remote' })) ?? '',
      /local gateway/,
    );
  });

  it('offers the three modes with their wording', () => {
    assert.deepEqual(
      modeOptions().map((o) => o.value),
      ['off', 'shadow', 'act'],
    );
  });

  it('leaves out gateway fields that are unknown', () => {
    assert.deepEqual(gatewayRows(state()), [
      { label: 'URL', value: 'http://127.0.0.1:8765 (tcp)' },
    ]);
    const rows = gatewayRows(
      state({
        transport: 'socket',
        gateway: { status: 'ok', version: '3.5.0', engine: 'llama', model: 'm', p95Ms: 480 },
        lastDecision: 'deny (x)',
        lastRoute: 'route:fast → claude/haiku',
      }),
    );
    assert.deepEqual(
      rows.map((r) => r.label),
      ['URL', 'Version', 'Engine', 'Latency', 'Last decision', 'Last route'],
    );
    assert.equal(rows[0]?.value, 'http://127.0.0.1:8765 (unix socket)');
    assert.equal(rows[3]?.value, 'p95 480 ms');
  });

  it('shows an empty state for no stats, and rows for stats', () => {
    assert.deepEqual(statsRows(null).groups, []);
    assert.ok(statsRows(null).empty);
    const view = statsRows({
      commandRisk: { decisions: 4, enforced: 1, actions: { log: 3, deny: 1 }, errors: 1, busy: 1 },
      routing: {
        decisions: 12,
        enforced: 12,
        actions: { 'route:fast': 12 },
        errors: 0,
        busy: 0,
        savedUsd: 1.234,
      },
      turnOutcome: null,
    });
    assert.equal(view.empty, undefined);
    assert.deepEqual(
      view.groups.map((g) => g.title),
      ['Command risk', 'Routing', 'End of turn'],
    );
    const [risk, routed, turn] = view.groups;
    assert.equal(risk?.rows.find((r) => r.label === 'Actions')?.value, 'log 3 · deny 1');
    assert.equal(routed?.rows.find((r) => r.label === 'Actions')?.value, 'route:fast 12');
    assert.equal(routed?.rows.find((r) => r.label === 'Saved')?.value, '$1.23');
    assert.equal(
      routed?.rows.some((r) => r.label === 'Would save'),
      false,
    );
    assert.deepEqual(turn?.rows, []);
    assert.ok(turn?.empty);
  });

  it('shows a row only while launched agents have hidden hooks', () => {
    assert.equal(hooksRow({}), undefined);
    assert.equal(hooksRow({ hooksMissing: 1 }), 'not seen from 1 launched agent');
    assert.equal(hooksRow({ hooksMissing: 2 }), 'not seen from 2 launched agents');
  });

  it('says whether launches get the routed model', () => {
    assert.match(routing({ routingMode: 'act' }) ?? '', /launches get the routed model/);
    assert.match(routing({ routingMode: 'shadow' }) ?? '', /recorded, not applied/);
    assert.equal(routing({ routingMode: 'unknown' }), 'on');
    assert.equal(
      routing({
        settings: {
          timeoutMs: 1500,
          autoStart: true,
          autoInstall: false,
          preloadModel: false,
          routing: 'off',
          turnOutcome: 'on',
          statusBar: 'problems',
          gatewayUrl: '',
        },
      }),
      'off',
    );
  });

  it('shows the end-of-turn setting and the gateway mode behind it', () => {
    assert.equal(endOfTurn('off', { turnOutcomeMode: 'act' }), 'off');
    assert.match(endOfTurn('on', { turnOutcomeMode: 'act' }) ?? '', /^on \(.*act.*shown/);
    assert.match(endOfTurn('on', { turnOutcomeMode: 'shadow' }) ?? '', /^on \(.*shadow.*recorded/);
    assert.equal(endOfTurn('on', { turnOutcomeMode: 'off' }), 'on (gateway turn-outcome off)');
    assert.equal(endOfTurn('on', { turnOutcomeMode: 'unknown' }), 'on');
  });
});

describe('outdated notice', () => {
  const gateway = { status: 'ok', version: '3.4.0' };

  it('shows nothing unless the gateway is outdated', () => {
    assert.equal(outdatedNotice(state({ gateway })), undefined);
    assert.equal(outdatedNotice(state({ health: 'rejected', gateway })), undefined);
  });

  it('names the badge', () => {
    assert.equal(
      healthBadge(state({ health: 'outdated', gateway })).text,
      'Gateway too old for this plugin',
    );
  });

  it('gives the restart command with a found CLI', () => {
    const notice = outdatedNotice(state({ health: 'outdated', gateway }));
    assert.match(notice?.text ?? '', /needs gateway 3\.5\.0 or newer; this one is v3\.4\.0/);
    assert.match(notice?.text ?? '', /update that CLI first/);
    assert.deepEqual(notice?.commands, ['local-decider gateway restart']);
  });

  it('installs the pinned CLI first when none is found', () => {
    const notice = outdatedNotice(
      state({ health: 'outdated', gateway, cli: { missing: { version: '3.6.1' } } }),
    );
    assert.deepEqual(notice?.commands, [
      'npm install --global @ziptie-soft/local-decider@3.6.1',
      'local-decider gateway restart',
    ]);
  });

  it('gives no command for a remote gateway', () => {
    const notice = outdatedNotice(state({ health: 'outdated', gateway, control: 'remote' }));
    assert.match(notice?.text ?? '', /Update and restart the gateway on its host\./);
    assert.deepEqual(notice?.commands, []);
  });
});

describe('gateway token card', () => {
  it('shows no token and allows Save on a key store', () => {
    assert.deepEqual(
      tokenView(state({ token: { source: 'none', storage: 'os-keyring', sent: false } })),
      {
        rows: [
          { label: 'Token', value: 'none' },
          { label: 'Storage', value: 'OS key store' },
        ],
        canSave: true,
        canClear: false,
      },
    );
  });

  it('allows Remove for a stored secret that is sent', () => {
    const view = tokenView(
      state({ token: { source: 'secret', storage: 'os-keyring', sent: true } }),
    );
    assert.equal(view.canClear, true);
    assert.equal(view.note, undefined);
  });

  it('says a token is not sent over plain http', () => {
    const view = tokenView(
      state({ token: { source: 'secret', storage: 'os-keyring', sent: false } }),
    );
    assert.match(view.note ?? '', /plain http/);
  });

  it('disables Save but keeps Remove when storage is unavailable', () => {
    const view = tokenView(
      state({ token: { source: 'secret', storage: 'unavailable', sent: true } }),
    );
    assert.equal(view.canSave, false);
    assert.equal(view.canClear, true);
    assert.match(view.note ?? '', /no OS key store/);
  });

  it('names the env fallback as outside Orca only', () => {
    const view = tokenView(state({ token: { source: 'env', storage: 'unknown', sent: true } }));
    assert.match(view.rows[0]?.value ?? '', /outside Orca only/);
    assert.equal(view.canClear, false);
  });

  it('gives the token rule with its limits', () => {
    assert.match(TOKEN_RULE, /16 to 4096 characters/);
  });

  it('says where the control token is read from', () => {
    assert.match(controlReason('no-token') ?? '', /~\/\.config\/local-decider\/control-token/);
  });
});
