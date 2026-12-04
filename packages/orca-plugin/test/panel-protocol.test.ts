import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  isBenchmarkRunInput,
  isDefaultModelInput,
  isLifecycleInput,
  isModelFileInput,
  isPolicyModeInput,
  isPolicyModelInput,
  isModelsInput,
  isInstallYoungInput,
  isRecentInput,
  isRecentStats,
  isVariantInput,
} from '../src/panel-protocol.ts';

describe('isInstallYoungInput', () => {
  it('accepts only undefined, null and {}', () => {
    for (const x of [undefined, null, {}]) assert.equal(isInstallYoungInput(x), true);
    for (const x of [{ force: true }, { allow: true }, [], 1, 'x']) {
      assert.equal(isInstallYoungInput(x), false);
    }
  });
});

describe('isRecentInput', () => {
  it('accepts undefined, null, {} and a boolean force', () => {
    for (const x of [undefined, null, {}, { force: true }, { force: false }]) {
      assert.equal(isRecentInput(x), true);
    }
  });

  it('rejects anything else', () => {
    for (const x of [{ force: 'yes' }, { force: true, x: 1 }, [], 1]) {
      assert.equal(isRecentInput(x), false);
    }
  });
});

describe('isRecentStats', () => {
  const stats = { decisions: 3, enforced: 3, actions: { deny: 1 }, errors: 0, busy: 0 };
  it('accepts a recent answer', () => {
    assert.equal(isRecentStats({ stats, window: 'last-24h', fetchedAt: 1 }), true);
    assert.equal(isRecentStats({ stats, window: 'since-yesterday', fetchedAt: 1 }), true);
  });

  it('rejects a rejection and other shapes', () => {
    for (const x of [
      { ok: false, message: 'invalid request' },
      null,
      undefined,
      { stats, window: 'week' },
      { stats: { decisions: '3', actions: {} }, window: 'last-24h' },
      { stats: { decisions: 3 }, window: 'last-24h' },
    ]) {
      assert.equal(isRecentStats(x), false);
    }
  });
});

describe('isPolicyModeInput', () => {
  it('accepts each decision policy with each mode', () => {
    for (const policy of ['command-risk', 'routing', 'turn-outcome']) {
      for (const mode of ['off', 'shadow', 'act']) {
        assert.equal(isPolicyModeInput({ policy, mode }), true);
      }
    }
  });

  it('rejects an unknown policy, a missing policy and a bad mode', () => {
    for (const x of [
      { policy: 'permission', mode: 'act' },
      { policy: '../engine', mode: 'act' },
      { mode: 'act' },
      { policy: 'routing', mode: 'bogus' },
      { policy: 'routing' },
      null,
    ]) {
      assert.equal(isPolicyModeInput(x), false);
    }
  });
});

describe('isVariantInput', () => {
  it('accepts command-risk and routing with a policy id', () => {
    assert.equal(isVariantInput({ policy: 'routing', variant: 'routing-budget' }), true);
    assert.equal(isVariantInput({ policy: 'command-risk', variant: 'command-risk-binary' }), true);
  });

  it('rejects other policies and malformed ids', () => {
    for (const x of [
      { policy: 'turn-outcome', variant: 'a' },
      { policy: 'routing', variant: '../mode' },
      { policy: 'routing', variant: 'Routing' },
      { policy: 'routing', variant: '' },
      { policy: 'routing', variant: 'a'.repeat(65) },
      { policy: 'routing' },
      null,
    ]) {
      assert.equal(isVariantInput(x), false);
    }
  });
});

describe('isModelsInput', () => {
  it('takes nothing or force, and refuses the rest', () => {
    for (const x of [undefined, null, {}, { force: true }]) assert.equal(isModelsInput(x), true);
    for (const x of [{ force: 1 }, { extra: 1 }, 'x', []]) assert.equal(isModelsInput(x), false);
  });
});

describe('isDefaultModelInput', () => {
  it('accepts automatic, or an engine and a model', () => {
    for (const x of [
      { auto: true },
      { engine: 'strands', model: 'kev' },
      { engine: 'strands', model: 'kev', device: 'gpu' },
    ]) {
      assert.equal(isDefaultModelInput(x), true);
    }
  });

  it('rejects anything else', () => {
    for (const x of [
      null,
      {},
      { auto: false },
      { auto: true, model: 'k' },
      { model: 'k' },
      { engine: 'e', model: '' },
      { engine: 'e', model: 'k', x: 1 },
      { engine: 1, model: 'k' },
      { engine: 'e', model: 'k', device: '' },
    ]) {
      assert.equal(isDefaultModelInput(x), false);
    }
  });
});

describe('isModelFileInput', () => {
  it('takes exactly an action, an engine and a model', () => {
    assert.equal(isModelFileInput({ action: 'download', engine: 'e', model: 'm' }), true);
    assert.equal(isModelFileInput({ action: 'remove', engine: 'e', model: 'm' }), true);
    for (const x of [
      null,
      {},
      { action: 'delete', engine: 'e', model: 'm' },
      { action: 'remove', engine: '', model: 'm' },
      { action: 'remove', engine: 'e', model: 'm', extra: 1 },
    ]) {
      assert.equal(isModelFileInput(x), false);
    }
  });
});

describe('isBenchmarkRunInput', () => {
  it('takes exactly start or cancel', () => {
    assert.equal(isBenchmarkRunInput({ action: 'start' }), true);
    assert.equal(isBenchmarkRunInput({ action: 'cancel' }), true);
    for (const x of [null, {}, { action: 'stop' }, { action: 'start', scope: 'all' }]) {
      assert.equal(isBenchmarkRunInput(x), false);
    }
  });
});

describe('isLifecycleInput', () => {
  it('accepts null or an integer from 1 to 1440', () => {
    for (const minutes of [null, 1, 15, 1440]) assert.equal(isLifecycleInput({ minutes }), true);
  });

  it('rejects anything else', () => {
    for (const x of [
      null,
      {},
      { minutes: 0 },
      { minutes: 1441 },
      { minutes: 1.5 },
      { minutes: '5' },
      { minutes: 5, x: 1 },
    ]) {
      assert.equal(isLifecycleInput(x), false);
    }
  });
});

describe('isPolicyModelInput', () => {
  it('accepts a decision with a model or null', () => {
    assert.equal(isPolicyModelInput({ policy: 'routing', model: null }), true);
    assert.equal(
      isPolicyModelInput({
        policy: 'turn-outcome',
        model: { engine: 'e', model: 'm' },
      }),
      true,
    );
  });

  it('rejects anything else', () => {
    for (const x of [
      null,
      { policy: 'routing' },
      { policy: 'x', model: null },
      { policy: 'routing', model: {} },
      { policy: 'routing', model: { engine: 'e', model: '' } },
      { policy: 'routing', model: { engine: 'e', model: 'm', x: 1 } },
      { policy: 'routing', model: null, x: 1 },
    ]) {
      assert.equal(isPolicyModelInput(x), false);
    }
  });
});
