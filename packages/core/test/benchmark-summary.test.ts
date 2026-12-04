import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseBenchmarkSummary } from '../src/benchmark-summary.ts';

describe('parseBenchmarkSummary', () => {
  it('reads a running job', () => {
    const summary = parseBenchmarkSummary({
      state: 'running',
      total: 6,
      completed: 2,
      etaSeconds: 240.4,
      current: { engine: 'e', model: 'm' },
      targets: [
        {
          engine: 'e',
          model: 'm',
          device: 'cpu',
          error: null,
          sizes: [
            { targetTokens: 256, p50Ms: 10 },
            { targetTokens: 1024, p50Ms: 40 },
          ],
        },
        { engine: 'e', model: 'x', sizes: [{ targetTokens: 256, p50Ms: 7 }], error: 'boom' },
        { engine: 'e', model: 'pending', sizes: [] },
        { model: 'no engine' },
        7,
      ],
      restoredOk: false,
      restoreError: 'gone',
    });
    assert.equal(summary.state, 'running');
    assert.equal(summary.etaSeconds, 240);
    assert.equal(summary.current, 'm');
    assert.deepEqual(
      summary.targets.map((t) => [t.model, t.device, t.p50Ms, t.error]),
      [
        ['m', 'cpu', 40, null],
        ['x', null, 7, 'boom'],
        ['pending', null, null, null],
      ],
    );
    assert.equal(summary.restoredOk, false);
    assert.equal(summary.restoreError, 'gone');
  });

  it('reads anything else leniently', () => {
    for (const body of [null, 'x', [], { state: 'bogus', total: -3, preview: 5 }]) {
      const summary = parseBenchmarkSummary(body);
      assert.equal(summary.state, 'idle');
      assert.equal(summary.total, 0);
      assert.equal(summary.preview, null);
      assert.deepEqual(summary.targets, []);
    }
    assert.deepEqual(parseBenchmarkSummary({ preview: { total: 6, etaSeconds: 240 } }).preview, {
      total: 6,
      etaSeconds: 240,
    });
  });
});
