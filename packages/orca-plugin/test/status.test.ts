import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { RecentStats } from '../src/panel-protocol.ts';
import {
  isProblem,
  polledHealth,
  replyHealth,
  statusParams,
  statusReport,
  statusView,
} from '../src/status.ts';
import { decision } from './fixtures.ts';

const GATEWAY_URL = 'http://127.0.0.1:8765';
const rejected = {
  mode: 'guard',
  health: 'rejected',
  url: GATEWAY_URL,
  gatewayMode: 'unknown',
} as const;
const healthy = { mode: 'guard', health: 'ok', url: GATEWAY_URL } as const;

describe('replyHealth', () => {
  it('maps replies to a health', () => {
    assert.equal(replyHealth(null, 'ok'), 'offline');
    assert.equal(replyHealth({ rejected: 400 }, 'ok'), 'rejected');
    assert.equal(replyHealth(decision(), 'rejected'), 'ok');
    assert.equal(replyHealth(decision(), 'offline'), 'ok');
    assert.equal(replyHealth(decision(), 'degraded'), 'degraded');
  });
});

describe('polledHealth', () => {
  it('keeps rejected while the gateway answers', () => {
    assert.equal(polledHealth('ok', 'rejected'), 'rejected');
    assert.equal(polledHealth('degraded', 'rejected'), 'rejected');
    assert.equal(polledHealth('offline', 'rejected'), 'offline');
    assert.equal(polledHealth('ok', 'offline'), 'ok');
  });
});

describe('status text', () => {
  it('shows a rejected gateway as a warning', () => {
    const view = statusView(rejected);
    assert.equal(view.text, 'ld: rejected');
    assert.equal(view.tone, 'warning');
    assert.match(view.tooltip, /refuses this plugin's calls/);
  });

  it('adds the hint to the report only when rejected', () => {
    assert.match(statusReport(rejected), /Gateway token card/);
    assert.doesNotMatch(statusReport(rejected), /LOCAL_DECIDER_TOKEN/);
    assert.match(statusReport(rejected), /hint: the gateway refused the call/);
    assert.doesNotMatch(statusReport({ ...rejected, health: 'ok' }), /hint:/);
  });
});

describe('gateway mode', () => {
  it('shows guard+model when the gateway enforces', () => {
    const view = statusView({ ...healthy, gatewayMode: 'act' });
    assert.equal(view.text, 'ld: guard+model');
    assert.equal(
      view.tooltip,
      'local-decider: guard on; command-risk in act (model refuses risky calls)',
    );
    assert.match(statusReport({ ...healthy, gatewayMode: 'act' }), /command-risk: act/);
  });

  it('shows guard and a hint when the gateway only records', () => {
    const state = { ...healthy, gatewayMode: 'shadow' } as const;
    assert.equal(statusView(state).text, 'ld: guard');
    assert.match(statusView(state).tooltip, /command-risk in shadow \(model only records\)/);
    assert.match(statusReport(state), /hint: the model's verdicts are only recorded/);
  });

  it('says unknown when the mode could not be read', () => {
    const view = statusView({ ...healthy, gatewayMode: 'unknown' });
    assert.equal(view.text, 'ld: guard');
    assert.match(view.tooltip, /command-risk in unknown \(unknown\)/);
  });

  it('lists the engine when known', () => {
    const gateway = { status: 'ok', engine: 'llama', model: 'qwen', engineState: 'ready' };
    assert.match(
      statusReport({ ...healthy, gatewayMode: 'act', gateway }),
      /engine: llama · qwen \(ready\)/,
    );
  });
});

describe('statusParams', () => {
  const displays = ['problems', 'always', 'off'] as const;
  const healths = ['ok', 'unknown', 'degraded', 'offline', 'rejected', 'down'] as const;

  it('treats only degraded, offline, rejected and down as problems', () => {
    assert.deepEqual(
      healths.filter((h) => isProblem(h)),
      ['degraded', 'offline', 'rejected', 'down'],
    );
  });

  it('hides, shows an icon, or shows text, per display and health', () => {
    for (const display of displays) {
      for (const health of healths) {
        const state = { mode: 'guard', health, url: GATEWAY_URL, gatewayMode: 'shadow' } as const;
        const params = statusParams('status', state, display);
        const label = `${display}/${health}`;
        if (display === 'off' || (display === 'problems' && !isProblem(health))) {
          assert.deepEqual(params, { id: 'status', visible: false }, label);
        } else {
          assert.equal(params['visible'], true, label);
          assert.equal(params['icon'], 'zap', label);
          assert.equal(params['text'], isProblem(health) ? `ld: ${health}` : '', label);
        }
      }
    }
  });

  it('uses accent for a healthy item in act and success in shadow', () => {
    const base = { mode: 'guard', health: 'ok', url: GATEWAY_URL } as const;
    const act = statusParams('status', { ...base, gatewayMode: 'act' }, 'always');
    assert.equal(act['tone'], 'accent');
    assert.match(String(act['tooltip']), /command-risk in act/);
    assert.equal(
      statusParams('status', { ...base, gatewayMode: 'shadow' }, 'always')['tone'],
      'success',
    );
    const bad = statusParams(
      'status',
      { ...base, health: 'offline', gatewayMode: 'act' },
      'always',
    );
    assert.equal(bad['tone'], 'warning');
  });

  it('hides the item in every display when the plugin mode is off', () => {
    const state = {
      mode: 'off',
      health: 'offline',
      url: GATEWAY_URL,
      gatewayMode: 'unknown',
    } as const;
    for (const display of ['always', 'problems', 'off'] as const) {
      assert.deepEqual(statusParams('status', state, display), { id: 'status', visible: false });
    }
  });
});

function recent(window: RecentStats['window'] = 'last-24h'): RecentStats {
  return {
    stats: { decisions: 12, enforced: 0, actions: { ask: 3, deny: 1 }, errors: 0, busy: 0 },
    window,
    fetchedAt: 0,
  };
}

describe('tooltip counts', () => {
  const act = { ...healthy, gatewayMode: 'act' } as const;
  const shadow = { ...healthy, gatewayMode: 'shadow' } as const;

  it('appends the counts, and none without them', () => {
    const plain = statusView(act).tooltip;
    assert.equal(statusView(act, null).tooltip, plain);
    assert.equal(
      statusView(act, recent()).tooltip,
      `${plain} · 12 decisions, 3 asked, 1 refused in the last 24 h`,
    );
    assert.match(statusView(act, recent('since-yesterday')).tooltip, / 1 refused since yesterday$/);
  });

  it('says would ask and would refuse in shadow', () => {
    assert.match(
      statusView(shadow, recent()).tooltip,
      / · 12 decisions, 3 would ask, 1 would refuse in the last 24 h$/,
    );
  });

  it('clips the tooltip to 256 characters', () => {
    const long = { ...act, health: 'degraded', url: GATEWAY_URL } as const;
    const wide = { ...long, gatewayMode: 'x'.repeat(300) } as unknown as typeof act;
    const tooltip = statusView({ ...wide, health: 'ok' }, recent()).tooltip;
    assert.equal(tooltip.length, 256);
    assert.ok(statusView(long, recent()).tooltip.length <= 256);
  });

  it('adds nothing while the mode is off', () => {
    const view = statusView({ ...act, mode: 'off' }, recent());
    assert.equal(view.tooltip, 'local-decider: off');
  });
});
