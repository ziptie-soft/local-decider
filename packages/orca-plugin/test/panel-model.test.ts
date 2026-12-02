import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { PanelState } from '../src/panel-protocol.ts';
import {
  controlReason,
  gatewayRows,
  healthBadge,
  modeOptions,
  pluginRows,
  statsRows,
} from '../src/panel/model.ts';
import type { Health } from '../src/status.ts';

function state(over: Partial<PanelState> = {}): PanelState {
  return {
    health: 'ok',
    mode: 'guard',
    askAction: 'pass',
    gatewayMode: 'shadow',
    url: 'http://127.0.0.1:8765',
    transport: 'tcp',
    control: 'ok',
    settings: { timeoutMs: 1500, autoStart: true, preloadModel: false },
    ...over,
  };
}

describe('panel model', () => {
  it('maps each health to a badge tone', () => {
    const tones: Record<Health, string> = {
      ok: 'success',
      degraded: 'warning',
      down: 'danger',
      offline: 'warning',
      rejected: 'warning',
      unknown: 'neutral',
    };
    for (const [health, tone] of Object.entries(tones)) {
      assert.equal(healthBadge(state({ health: health as Health })).tone, tone, health);
    }
  });

  it('explains why control is unavailable', () => {
    assert.equal(controlReason('ok'), undefined);
    assert.match(controlReason('remote') ?? '', /local gateway/);
    assert.match(controlReason('no-token') ?? '', /control token/);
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
      }),
    );
    assert.deepEqual(
      rows.map((r) => r.label),
      ['URL', 'Version', 'Engine', 'Latency', 'Last decision'],
    );
    assert.equal(rows[0]?.value, 'http://127.0.0.1:8765 (unix socket)');
    assert.equal(rows[3]?.value, 'p95 480 ms');
  });

  it('shows an empty state for no stats, and rows for stats', () => {
    assert.deepEqual(statsRows(null).rows, []);
    assert.ok(statsRows(null).empty);
    const view = statsRows({
      decisions: 4,
      enforced: 1,
      actions: { log: 3, deny: 1 },
      errors: 1,
      busy: 1,
    });
    assert.equal(view.empty, undefined);
    assert.equal(view.rows.find((r) => r.label === 'Actions')?.value, 'log 3 · deny 1');
  });

  it('lists the plugin settings read-only', () => {
    assert.equal(pluginRows(state()).find((r) => r.label === 'Start the gateway')?.value, 'on');
  });
});
