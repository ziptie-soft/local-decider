import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MAX_MODEL_ROWS, parseEngineSummary } from '../src/engine-summary.ts';

describe('parseEngineSummary', () => {
  it('trims to 200, drops bad rows', () => {
    const models = [
      ...Array.from({ length: 250 }, (_, i) => ({ engine: 'e', id: `m${i}`, label: `M${i}` })),
      { engine: 'e' },
      7,
    ];
    const summary = parseEngineSummary({ models });
    assert.equal(summary.models.length, MAX_MODEL_ROWS);
    const bad = parseEngineSummary({
      models: [{ engine: 'e' }, null, 'x', { engine: 'e', id: 'ok' }],
      engines: [{ label: 'no id' }, { id: 'e', devices: ['cpu', 3] }],
      downloads: [
        { engine: 'e', model: 'ok', state: 'bogus' },
        { engine: 'e', model: 'ok', state: 'running', progress: 4 },
      ],
    });
    assert.deepEqual(bad.models, [
      {
        engine: 'e',
        id: 'ok',
        label: 'ok',
        memoryGb: null,
        installed: false,
        fits: true,
        recommended: false,
      },
    ]);
    assert.deepEqual(bad.engines, [{ id: 'e', label: 'e', devices: ['cpu'] }]);
    assert.deepEqual(bad.downloads, [
      { engine: 'e', model: 'ok', state: 'running', progress: 1, error: null },
    ]);
  });

  it('reads the active model, labels and the recommendation', () => {
    const summary = parseEngineSummary({
      switchable: true,
      active: {
        engine: 'e',
        model: 'm',
        device: 'cpu',
        state: 'ready',
        selectionMode: 'auto',
        lifecycle: 'lazy',
        idleUnloadMinutes: 15,
      },
      recommendation: { recommended: { engine: 'e', model: 'm', reason: 'fast' } },
      models: [{ engine: 'e', id: 'm', label: 'Kev', memoryGb: 1.5, installed: true }],
    });
    assert.equal(summary.switchable, true);
    assert.equal(summary.active?.label, 'Kev');
    assert.equal(summary.active?.selectionMode, 'auto');
    assert.equal(summary.active?.idleUnloadMinutes, 15);
    assert.deepEqual(summary.recommendation, {
      engine: 'e',
      model: 'm',
      label: 'Kev',
      reason: 'fast',
    });
  });

  it('gives an empty summary for a body that is not an object', () => {
    for (const body of [null, 'x', [], 3]) {
      const summary = parseEngineSummary(body);
      assert.equal(summary.active, null);
      assert.equal(summary.switchable, false);
      assert.deepEqual(summary.models, []);
      assert.equal(summary.recommendation, undefined);
    }
  });
});
