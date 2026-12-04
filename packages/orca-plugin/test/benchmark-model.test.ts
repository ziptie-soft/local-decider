import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { BenchmarkSummary, BenchmarkTarget } from '../src/core/benchmark-summary.ts';
import type { ModelsView } from '../src/panel-protocol.ts';
import {
  benchmarkLines,
  benchmarkRows,
  canRun,
  canUseTarget,
  etaLine,
  fastest,
  isBenchmarkAnswer,
  isBenchmarkRunning,
  progressLabel,
  progressValue,
  selectedTarget,
  useInput,
} from '../src/panel/benchmark-model.ts';

function target(over: Partial<BenchmarkTarget> = {}): BenchmarkTarget {
  return {
    engine: 'strands',
    model: 'kev',
    device: 'cpu',
    label: 'kev',
    p50Ms: 200,
    error: null,
    ...over,
  };
}

function view(over: Partial<BenchmarkSummary> = {}): BenchmarkSummary {
  return {
    state: 'idle',
    total: 0,
    completed: 0,
    etaSeconds: null,
    current: null,
    targets: [],
    restoredOk: null,
    restoreError: null,
    preview: { total: 6, etaSeconds: 240 },
    ...over,
  };
}

const models = {
  switchable: true,
  engines: [{ id: 'strands', label: 'Strands', devices: ['cpu', 'gpu'] }],
} as unknown as ModelsView;

describe('benchmark card', () => {
  it('words the estimate and the progress', () => {
    assert.equal(etaLine(view()), 'About 4 min for 6 runs.');
    assert.equal(
      etaLine(view({ preview: { total: 1, etaSeconds: 10 } })),
      'About 1 min for 1 run.',
    );
    assert.equal(etaLine(view({ preview: null })), undefined);
    const running = view({ state: 'running', total: 6, completed: 3, etaSeconds: 120 });
    assert.equal(etaLine(running), 'About 2 min for 6 runs.');
    assert.equal(progressLabel(running), 'Benchmark 3 of 6');
    assert.equal(progressValue(running), 50);
    assert.equal(progressValue(view()), undefined);
  });

  it('runs only when idle with something to measure', () => {
    assert.equal(canRun(view()), true);
    assert.equal(canRun(view({ state: 'running' })), false);
    assert.equal(canRun(view({ preview: { total: 0, etaSeconds: null } })), false);
    assert.equal(isBenchmarkRunning(view({ state: 'cancelling' })), true);
    assert.equal(isBenchmarkRunning({ unavailable: 'x' }), false);
  });

  it('draws one row per target and picks the fastest', () => {
    const targets = [
      target(),
      target({ device: 'gpu', p50Ms: 95.4 }),
      target({ model: 'x', p50Ms: null, error: 'boom' }),
    ];
    const v = view({ targets });
    const rows = benchmarkRows(v, models);
    assert.deepEqual(rows[1], {
      key: 'strands/kev/gpu',
      cells: { model: 'kev', runtime: 'Strands', format: 'gpu', typical: '95' },
    });
    assert.equal(rows[2]?.cells['typical'], 'boom');
    assert.equal(fastest(targets)?.device, 'gpu');
    assert.equal(selectedTarget(v, ['strands/kev/gpu'])?.p50Ms, 95.4);
  });

  it('uses a measured target with its device', () => {
    const v = view();
    assert.equal(canUseTarget(models, v, target()), true);
    assert.equal(canUseTarget(models, v, target({ p50Ms: null })), false);
    assert.equal(canUseTarget(models, v, undefined), false);
    assert.equal(canUseTarget(null, v, target()), false);
    assert.deepEqual(useInput(target()), { engine: 'strands', model: 'kev', device: 'cpu' });
    assert.deepEqual(useInput(target({ device: null })), { engine: 'strands', model: 'kev' });
  });

  it('reports the end and a failed restore', () => {
    const targets = [target({ p50Ms: 120.4 })];
    assert.deepEqual(benchmarkLines(view({ state: 'done', targets }), models), [
      'Finished. Fastest here: kev on Strands (120 ms).',
    ]);
    assert.deepEqual(
      benchmarkLines(view({ state: 'cancelled', restoredOk: false, restoreError: 'no' }), models),
      ["Couldn't restore your model: no"],
    );
    assert.deepEqual(benchmarkLines(view({ state: 'running', targets }), models), []);
  });

  it('recognises answers', () => {
    assert.equal(isBenchmarkAnswer(view()), true);
    assert.equal(isBenchmarkAnswer({ unavailable: 'x' }), true);
    assert.equal(isBenchmarkAnswer({ ok: true }), false);
  });
});
