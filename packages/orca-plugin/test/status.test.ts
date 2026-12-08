import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { RecentStats } from '../src/panel-protocol.ts';
import {
  isProblem,
  outdatedHint,
  pollHealth,
  polledHealth,
  replyHealth,
  statusNotification,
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

  it('keeps outdated on a refusal and clears it on a decision', () => {
    assert.equal(replyHealth({ rejected: 400 }, 'outdated'), 'outdated');
    assert.equal(replyHealth(decision(), 'outdated'), 'ok');
    assert.equal(replyHealth(null, 'outdated'), 'offline');
  });
});

function at(version?: string): { status: string; version?: string } {
  return { status: 'ok', ...(version === undefined ? {} : { version }) };
}

describe('pollHealth', () => {
  it('shows a gateway older than 3.5.0 as outdated', () => {
    assert.equal(pollHealth(at('3.4.0'), 'unknown', undefined), 'outdated');
    assert.equal(pollHealth(at('v3.4.9'), 'ok', undefined), 'outdated');
  });

  it('accepts 3.5.0 and newer, and a missing or odd version', () => {
    assert.equal(pollHealth(at('3.5.0'), 'unknown', undefined), 'ok');
    assert.equal(pollHealth(at('3.6.0'), 'unknown', undefined), 'ok');
    assert.equal(pollHealth(at(), 'unknown', undefined), 'ok');
    assert.equal(pollHealth(at('dev'), 'unknown', undefined), 'ok');
  });

  it('is offline without an answer', () => {
    assert.equal(pollHealth(null, 'outdated', undefined), 'offline');
  });

  it('trusts an old version that already returned a decision', () => {
    assert.equal(pollHealth(at('3.4.0'), 'ok', '3.4.0'), 'ok');
  });

  it('keeps rejected sticky but not outdated', () => {
    assert.equal(pollHealth(at('3.6.0'), 'rejected', undefined), 'rejected');
    assert.equal(pollHealth(at('3.6.0'), 'outdated', undefined), 'ok');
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

describe('outdated gateway', () => {
  const outdated = {
    mode: 'guard',
    health: 'outdated',
    url: GATEWAY_URL,
    gatewayMode: 'shadow',
    gateway: { status: 'ok', version: '3.4.0' },
  } as const;

  it('shows a warning that names the version and the command', () => {
    const view = statusView(outdated);
    assert.equal(view.text, 'ld: outdated');
    assert.equal(view.tone, 'warning');
    assert.ok(view.tooltip.length <= 256);
    assert.match(view.tooltip, /v3\.4\.0/);
    assert.match(view.tooltip, /3\.5\.0/);
    assert.match(view.tooltip, /only the guard is active/);
    assert.match(view.tooltip, /Run "local-decider: Show status"/);
    assert.equal(isProblem('outdated'), true);
  });

  it('reports the restart command with a found CLI', () => {
    const report = statusReport({ ...outdated, cli: { command: 'local-decider' } });
    assert.match(report, /^Gateway too old for this plugin · v3\.4\.0/);
    assert.match(
      report,
      /hint: Orca needs gateway 3\.5\.0 or newer; this one is v3\.4\.0\. Restarting it briefly affects every client of this gateway; if it still reports an older version, update that CLI first\. Run: local-decider gateway restart/,
    );
    assert.doesNotMatch(report, /the gateway refused the call/);
  });

  it('reports an install and a restart without a CLI', () => {
    const report = statusReport({ ...outdated, cli: { missing: { version: '3.6.1' } } });
    assert.match(
      report,
      /Run: npm install --global @ziptie-soft\/local-decider@3\.6\.1 && local-decider gateway restart/,
    );
    assert.doesNotMatch(report, /the gateway refused the call/);
  });

  it('reports no command for a remote gateway', () => {
    const report = statusReport(outdated);
    assert.match(report, /hint: .*Update and restart the gateway on its host\.$/m);
    assert.doesNotMatch(report, /Run:|the gateway refused the call/);
  });

  it('titles the notification', () => {
    const { title, body } = statusNotification(outdated);
    assert.equal(title, 'local-decider: Gateway too old for this plugin');
    assert.match(body, /^Gateway too old for this plugin · v3\.4\.0/);
  });

  it('gives the hint for a remote gateway without commands', () => {
    assert.deepEqual(outdatedHint(undefined, undefined), {
      text: 'Orca needs gateway 3.5.0 or newer; this one is an unknown version. Update and restart the gateway on its host.',
      commands: [],
    });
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
  });

  it('shows guard and a hint when the gateway only records', () => {
    const state = { ...healthy, gatewayMode: 'shadow' } as const;
    assert.equal(statusView(state).text, 'ld: guard');
    assert.match(statusView(state).tooltip, /command-risk in shadow \(model only records\)/);
  });

  it('says unknown when the mode could not be read', () => {
    const view = statusView({ ...healthy, gatewayMode: 'unknown' });
    assert.equal(view.text, 'ld: guard');
    assert.match(view.tooltip, /command-risk in unknown \(unknown\)/);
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

describe('statusReport', () => {
  const gateway = {
    status: 'ok',
    version: '3.5.0',
    model: '/models/qwen3-4b.gguf',
    engineState: 'ready',
    p50Ms: 535,
    p95Ms: 1188,
  };
  const SETTINGS = 'Settings: open the local-decider panel (⚡) in the right sidebar.';

  it('reports ok in act with counts', () => {
    assert.equal(
      statusReport({ ...healthy, gatewayMode: 'act', gateway }, recent()),
      [
        'Gateway ok · v3.5.0',
        'Model: Ready · qwen3-4b',
        'Latency: p50 535 ms · p95 1188 ms',
        'Command risk: act. Asks before risky calls, blocks dangerous ones. Applies to every client.',
        '12 decisions, 3 asked, 1 refused in the last 24 h',
        SETTINGS,
      ].join('\n'),
    );
  });

  it('reports ok in shadow without counts or latency', () => {
    const quiet = { status: 'ok', version: 'v3.5.0', model: 'qwen', engineState: 'loading' };
    assert.equal(
      statusReport({ ...healthy, gatewayMode: 'shadow', gateway: quiet }, null),
      [
        'Gateway ok · v3.5.0',
        'Model: Loading · qwen',
        'Command risk: shadow. Records verdicts only; asks and blocks nothing. Applies to every client.',
        SETTINGS,
      ].join('\n'),
    );
    assert.match(
      statusReport({ ...healthy, gatewayMode: 'shadow', gateway }, recent()),
      /12 decisions, 3 would ask, 1 would refuse in the last 24 h/,
    );
  });

  it('reports offline', () => {
    assert.equal(
      statusReport({ mode: 'guard', health: 'offline', url: GATEWAY_URL, gatewayMode: 'unknown' }),
      [
        'Gateway offline',
        'Command risk: unknown. The gateway did not report its mode.',
        SETTINGS,
      ].join('\n'),
    );
  });

  it('shows the last start only while the gateway is down or offline', () => {
    const launch = 'not-installed: no gateway found';
    const base = { mode: 'guard', url: GATEWAY_URL, gatewayMode: 'unknown', launch } as const;
    for (const health of ['down', 'offline'] as const) {
      const lines = statusReport({ ...base, health }).split('\n');
      assert.equal(lines.at(-2), `Last start: ${launch}`);
      assert.equal(lines.at(-1), SETTINGS);
    }
    assert.doesNotMatch(statusReport({ ...base, health: 'ok' }), /Last start/);
  });

  it('reports rejected with the hint', () => {
    const report = statusReport(rejected);
    assert.equal(
      report,
      [
        'Gateway refuses this plugin',
        'Command risk: unknown. The gateway did not report its mode.',
        REJECTED_HINT_TEXT,
        SETTINGS,
      ].join('\n'),
    );
  });

  it('notification has no URL and fits', () => {
    const state = {
      ...rejected,
      url: 'http://u:p@gateway.example:8765',
      launch: 'failed: see http://x.example/y',
      gateway,
    } as never;
    const { title, body } = statusNotification(state, recent());
    assert.ok(title.length <= 80);
    assert.ok(body.length <= 300);
    assert.ok(body.split('\n').length <= 4);
    assert.doesNotMatch(body, /https?:|u:p|gateway\.example|Last start|Settings:/);
    assert.match(title, /^local-decider: /);
  });

  it('never shows the gateway URL or its userinfo', () => {
    const url = 'http://u:p@gateway.example:8765';
    for (const state of [
      { ...healthy, url, gatewayMode: 'act', gateway },
      { ...rejected, url },
    ]) {
      const report = statusReport(state as never, recent());
      assert.doesNotMatch(report, /u:p|gateway\.example|8765/);
    }
  });
});

const REJECTED_HINT_TEXT =
  'hint: the gateway refused the call. The orca harness needs gateway 3.5.0 or ' +
  'newer (update it, then local-decider gateway ensure); HTTP 401 or 403 means check ' +
  "the token in the panel's Gateway token card and the gateway URL.";
