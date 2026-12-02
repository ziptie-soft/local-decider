import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { polledHealth, replyHealth, statusReport, statusView } from '../src/status.ts';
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
