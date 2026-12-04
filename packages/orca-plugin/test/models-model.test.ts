import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ModelsView } from '../src/panel-protocol.ts';
import {
  canDownload,
  canRemove,
  canUseAsDefault,
  canUseAutomatic,
  defaultModelItems,
  downloadBars,
  hasRunningDownload,
  formatSize,
  idleMinutes,
  idleOptions,
  idleValue,
  isModelsAnswer,
  modelState,
  modelTableRows,
  selectedModel,
} from '../src/panel/models-model.ts';

function view(over: Partial<ModelsView> = {}): ModelsView {
  return {
    active: {
      engine: 'strands',
      model: 'kev',
      label: 'Kev 0.8B',
      device: null,
      state: 'ready',
      selectionMode: 'auto',
      lifecycle: 'lazy',
      idleUnloadMinutes: 15,
    },
    switchable: true,
    recommendation: { engine: 'strands', model: 'kev', label: 'Kev 0.8B', reason: 'fits' },
    models: [
      {
        engine: 'strands',
        id: 'kev',
        label: 'Kev 0.8B',
        memoryGb: 1.5,
        installed: true,
        fits: true,
        recommended: true,
      },
      {
        engine: 'strands',
        id: 'two',
        label: 'Two',
        memoryGb: 3,
        installed: true,
        fits: true,
        recommended: false,
      },
      {
        engine: 'llama',
        id: 'new',
        label: 'New',
        memoryGb: 5,
        installed: false,
        fits: true,
        recommended: false,
      },
      {
        engine: 'llama',
        id: 'big',
        label: 'Big',
        memoryGb: null,
        installed: false,
        fits: false,
        recommended: false,
      },
    ],
    engines: [{ id: 'strands', label: 'Strands Decider', devices: [] }],
    downloads: [],
    ...over,
  };
}

describe('models model', () => {
  it('formats sizes', () => {
    assert.equal(formatSize(1.5), '1.5 GB');
    assert.equal(formatSize(3), '3 GB');
    assert.equal(formatSize(null), '—');
  });

  it('labels each row state', () => {
    const v = view();
    assert.deepEqual(
      v.models.map((row) => modelState(v, row)),
      ['In use', 'Downloaded', 'Not downloaded', 'Too big for this machine'],
    );
  });

  it('builds table rows with runtime labels', () => {
    const rows = modelTableRows(view());
    assert.equal(rows[0]?.key, 'strands/kev');
    assert.deepEqual(rows[0]?.cells, {
      model: 'Kev 0.8B',
      runtime: 'Strands Decider',
      size: '1.5 GB',
      state: 'In use',
    });
    assert.equal(rows[2]?.cells['runtime'], 'llama');
  });

  it('lists the default model rows', () => {
    assert.deepEqual(defaultModelItems(view()), [
      { label: 'Model', value: 'Kev 0.8B' },
      { label: 'Runtime', value: 'Strands Decider' },
      { label: 'State', value: 'Ready' },
      { label: 'Selection', value: 'Automatic' },
      { label: 'Recommended', value: 'Kev 0.8B · fits' },
    ]);
    const bare = defaultModelItems(view({ active: null }));
    assert.equal(bare[0]?.value, '—');
    assert.equal(bare[3]?.value, '—');
  });

  it('recognises an answer', () => {
    assert.equal(isModelsAnswer({ unavailable: 'why' }), true);
    assert.equal(isModelsAnswer(view()), true);
    assert.equal(isModelsAnswer(null), false);
    assert.equal(isModelsAnswer({ unavailable: 3 }), false);
  });
});

describe('choosing the default model', () => {
  it('offers Use as default only for an installed model that fits and is not in use', () => {
    const v = view();
    assert.equal(canUseAsDefault(v, selectedModel(v, ['strands/kev'])), false);
    assert.equal(canUseAsDefault(v, selectedModel(v, ['strands/missing'])), false);
    assert.equal(canUseAsDefault(v, selectedModel(v, [])), false);
    const other = v.models.find((m) => m.id !== 'kev');
    assert.equal(canUseAsDefault({ ...v, switchable: false }, other), false);
    assert.equal(
      canUseAsDefault(
        v,
        other === undefined ? undefined : { ...other, installed: true, fits: true },
      ),
      true,
    );
  });

  it('offers Use automatic only when the selection is manual', () => {
    const v = view();
    assert.equal(canUseAutomatic(v), false);
    const manual = {
      ...v,
      active: v.active === null ? null : { ...v.active, selectionMode: 'manual' as const },
    };
    assert.equal(canUseAutomatic(manual), true);
    assert.equal(canUseAutomatic({ ...manual, switchable: false }), false);
  });
});

const lifecycle = (l: 'lazy' | 'eager', m: number): ModelsView => {
  const base = view();
  return { ...base, active: { ...base.active!, lifecycle: l, idleUnloadMinutes: m } };
};

describe('idle unload', () => {
  it('maps the gateway lifecycle to a value', () => {
    assert.equal(idleValue(lifecycle('eager', 15)), 'never');
    assert.equal(idleValue(lifecycle('lazy', 30)), '30');
  });

  it('adds After N min for a custom value only', () => {
    assert.equal(idleOptions(lifecycle('lazy', 30)).length, 6);
    assert.equal(idleOptions(lifecycle('lazy', 7)).at(-1)?.label, 'After 7 min');
  });

  it('turns a value into minutes', () => {
    assert.equal(idleMinutes('never'), null);
    assert.equal(idleMinutes('240'), 240);
  });
});

describe('model files', () => {
  it('downloads what is missing and removes what is idle', () => {
    const v = view();
    const [kev, two, fresh] = v.models;
    assert.equal(canDownload(v, fresh), true);
    assert.equal(canDownload(v, two), false);
    assert.equal(canDownload(v, undefined), false);
    assert.equal(canRemove(v, kev), false);
    assert.equal(canRemove(v, two), true);
    assert.equal(canRemove(v, fresh), false);
  });

  it('draws a bar per running download and blocks a second download', () => {
    const v = view({
      downloads: [
        { engine: 'llama', model: 'new', state: 'running', progress: 0.256, error: null },
        { engine: 'llama', model: 'big', state: 'failed', progress: null, error: 'x' },
      ],
    });
    assert.deepEqual(downloadBars(v), [{ key: 'llama/new', label: 'Downloading New', value: 26 }]);
    assert.equal(canDownload(v, v.models[2]), false);
    assert.equal(hasRunningDownload(v), true);
    assert.equal(hasRunningDownload(view()), false);
    assert.equal(hasRunningDownload(null), false);
    assert.equal(hasRunningDownload({ unavailable: 'no' }), false);
  });

  it('leaves the bar unset when progress is unknown', () => {
    const v = view({
      downloads: [{ engine: 'llama', model: 'new', state: 'running', progress: null, error: null }],
    });
    assert.deepEqual(downloadBars(v), [{ key: 'llama/new', label: 'Downloading New' }]);
  });
});
