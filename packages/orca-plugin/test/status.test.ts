import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { polledHealth, replyHealth, statusReport, statusView } from '../src/status.ts';
import { decision } from './fixtures.ts';

const rejected = { mode: 'guard', health: 'rejected', url: 'http://127.0.0.1:8765' } as const;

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
