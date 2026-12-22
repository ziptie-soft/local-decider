import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { fixText } from '../server/core/engine-health.ts';
import { statusDetail } from '../server/engine-issue.ts';
import { createStatusHandler } from '../server/rpc.ts';
import { statusLabel } from '../shared/poll.ts';
import { statusSchema } from '../shared/status.ts';
import { deps, fakeGateway, settings } from './fakes.ts';

const ENGINE_ERROR = {
  kind: 'unknown-option',
  message: 'strands-decider rejected --no-batch-tune, which engine.extraArgs in config.yaml adds',
  hint: 'remove --no-batch-tune from engine.extraArgs in /Users/x/.config/local-decider/config.yaml; or upgrade strands-decider 0.3.1.dev2 -> 0.5.0: local-decider engine install',
  command: 'local-decider engine install',
  flagSource: 'config',
};

const EXPECTED =
  'strands-decider rejected --no-batch-tune, which engine.extraArgs in config.yaml adds. Fix: remove --no-batch-tune from engine.extraArgs in /Users/x/.config/local-decider/config.yaml; or upgrade strands-decider 0.3.1.dev2 -> 0.5.0: local-decider engine install';

function statusFor(health: Record<string, unknown>): ReturnType<typeof createStatusHandler> {
  const gw = fakeGateway(() => null);
  gw.health = async () => health as never;
  return createStatusHandler(deps(settings({ useSocket: false }), gw), () => new Date(0));
}

describe('engine diagnosis in status', () => {
  it('shows the engine error and its fix as the detail of a down gateway', async () => {
    const result = await statusFor({
      status: 'down',
      engineState: 'failed',
      detail: 'engine exited with code 2',
      engineError: ENGINE_ERROR,
    })();
    assert.equal(result.up, true);
    assert.equal(result.status, 'down');
    assert.equal(result.engineState, 'failed');
    assert.equal(result.detail, EXPECTED);
    assert.equal(statusSchema.parse(result).detail, EXPECTED);
  });

  it('shows a warning on an ok gateway without changing its state or label', async () => {
    const result = await statusFor({
      status: 'ok',
      model: 'm',
      p50Ms: 87,
      engineWarnings: [
        {
          kind: 'outdated-engine',
          message: 'strands-decider 0.3.1 is older than 0.5.0',
          command: 'local-decider engine install',
        },
      ],
    })();
    assert.equal(result.status, 'ok');
    assert.equal(
      result.detail,
      'strands-decider 0.3.1 is older than 0.5.0. Fix: run local-decider engine install',
    );
    assert.equal(statusLabel(result), 'm · 87ms');
  });

  it('keeps an older gateway exactly as before', async () => {
    const long = 'x'.repeat(400);
    const down = await statusFor({ status: 'down', engineState: 'failed', detail: long })();
    assert.equal(down.detail, long.slice(0, 300));
    const ok = await statusFor({ status: 'ok' })();
    assert.equal(ok.detail, null);
    const okDetail = await statusFor({ status: 'ok', detail: 'fine' })();
    assert.equal(okDetail.detail, 'fine');
  });

  it('ignores a malformed engineError', () => {
    assert.equal(
      statusDetail({ status: 'down', detail: 'engine exited', engineError: { kind: 'x' } }),
      'engine exited',
    );
    assert.equal(statusDetail(null), null);
  });

  it('adds the command only when the hint does not already name it', () => {
    assert.equal(fixText(null, null), null);
    assert.equal(fixText(null, 'a b'), 'run a b');
    assert.equal(fixText('do it: a b', 'a b'), 'do it: a b');
    assert.equal(fixText('do it', 'a b'), 'do it; run a b');
  });
});
