import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseConfig } from '../src/config.ts';
import type {
  EngineControl,
  EngineRequest,
  EngineSelection,
  SelectionFacts,
} from '../src/engine-control.ts';
import type { ModelDescriptor } from '../src/engines/descriptor.ts';
import type { EngineHealth } from '../src/engines/types.ts';
import {
  IsolatedRefusal,
  type McpModelEntry,
  type McpModelRequest,
} from '../src/isolated-contract.ts';
import {
  eligibleModels,
  isolatedBudgetBytes,
  isolatedModels,
  isolatedRefusal,
} from '../src/isolated-models.ts';
import { catalogModel } from '../src/models.ts';

const T = 32e9;
const TWOB = 'StrandsAgents/strands-decider-2B-qwen3.5-v1-2610';
const HOBSON = 'StrandsAgents/strands-decider-2B-hobson-v21';
const E2B_V1 = 'StrandsAgents/strands-decider-E2B-gemma4-v1-2610';
const E4B = 'StrandsAgents/strands-decider-E4B-gemma4-v1-2610';
const V2 = 'StrandsAgents/strands-decider-E2B-gemma4-v2-2611';

function model(id: string): ModelDescriptor {
  const found = catalogModel(id);
  assert.ok(found, id);
  return found;
}

describe('isolatedBudgetBytes', () => {
  it('reserves a manual seed model', () => {
    const seed = parseConfig({ selection: { engine: 'llama-vulkan', model: 'd3-mini-q8_0' } });
    assert.equal(isolatedBudgetBytes(seed, T), Math.min(0.4 * T, 0.8 * T - 6.5e9));
  });

  it('reserves the engine block model when no selection is set', () => {
    const seed = parseConfig({ engine: { type: 'llama-vulkan', model: 'd3-mini-q8_0' } });
    assert.equal(isolatedBudgetBytes(seed, T), Math.min(0.4 * T, 0.8 * T - 6.5e9));
  });

  it('reserves 40 % for an auto seed', () => {
    const seed = parseConfig({ selection: { mode: 'auto' } });
    assert.equal(isolatedBudgetBytes(seed, T), 0.4 * T);
  });

  it('reserves nothing for an openai-compatible seed', () => {
    const engine = { type: 'openai-compatible', url: 'http://127.0.0.1:8080/v1', model: 'm' };
    assert.equal(isolatedBudgetBytes(parseConfig({ engine }), T), 0.4 * T);
    const withPolicy = parseConfig({
      engine,
      policies: { routing: { selection: { engine: 'strands-decider', model: E2B_V1 } } },
    });
    assert.equal(isolatedBudgetBytes(withPolicy, T), 0.8 * T - 19e9);
  });

  it('reserves 40 % for an attached seed engine', () => {
    const seed = parseConfig({
      engine: { type: 'strands-decider', model: TWOB, url: 'http://127.0.0.1:9000' },
      policies: { routing: { selection: { engine: 'llama-vulkan', model: 'd3-flash-q4_k_m' } } },
    });
    assert.equal(isolatedBudgetBytes(seed, T), 0.8 * T - 0.4 * T - 8e9);
  });

  it('reserves 40 % for a policy selection on an attached local engine', () => {
    const seed = parseConfig({
      selection: { engine: 'strands-decider', model: TWOB },
      engines: { 'llama-vulkan': { url: 'http://127.0.0.1:9000' } },
      policies: { routing: { selection: { engine: 'llama-vulkan', model: 'd3-flash-q4_k_m' } } },
    });
    assert.equal(isolatedBudgetBytes(seed, T), 0.8 * T - 8e9 - 0.4 * T);
  });

  it('reserves the attached engine block that a saved selection cannot switch away from', () => {
    const seed = parseConfig({
      engine: { type: 'strands-decider', model: TWOB, url: 'http://127.0.0.1:9000' },
      selection: { mode: 'manual', engine: 'llama-vulkan', model: 'd3-mini-q8_0' },
      policies: { routing: { selection: { engine: 'llama-vulkan', model: 'd3-flash-q4_k_m' } } },
    });
    assert.equal(isolatedBudgetBytes(seed, T), 0.8 * T - 0.4 * T - 8e9);
  });

  it('reserves the engine block when the saved model is not one the engine knows', () => {
    const seed = parseConfig({
      engine: { type: 'llama-vulkan', model: 'd3-mini-q8_0' },
      selection: { mode: 'manual', engine: 'strands-decider', model: 'someone/unknown' },
    });
    assert.equal(isolatedBudgetBytes(seed, T), Math.min(0.4 * T, 0.8 * T - 6.5e9));
  });

  it('reserves nothing for a remote seed, even with automatic selection saved', () => {
    const seed = parseConfig({
      engine: { type: 'systemone-remote', url: 'https://example.invalid' },
      selection: { mode: 'auto' },
    });
    assert.equal(isolatedBudgetBytes(seed, T), 0.4 * T);
  });

  it('subtracts the seed and every policy selection', () => {
    const seed = parseConfig({
      selection: { engine: 'llama-vulkan', model: 'd3-mini-q8_0' },
      policies: {
        routing: { selection: { engine: 'strands-decider', model: TWOB } },
        bash: { selection: { engine: 'llama-vulkan', model: 'd3-flash-q4_k_m' } },
      },
    });
    assert.equal(isolatedBudgetBytes(seed, T), 0.8 * T - 6.5e9 - 8e9 - 8e9);
  });

  it('never goes below zero', () => {
    const seed = parseConfig({ selection: { engine: 'strands-decider', model: TWOB } });
    assert.equal(isolatedBudgetBytes(seed, 1e9), 0);
  });
});

function facts(overrides: Partial<SelectionFacts> = {}): SelectionFacts {
  return {
    catalog: model(TWOB),
    pinned: true,
    installed: true,
    engineAvailable: true,
    engineSupported: true,
    devices: ['auto', 'cpu', 'mlx'],
    attached: false,
    ...overrides,
  };
}

const STRANDS: EngineSelection = { engine: 'strands-decider', model: TWOB, device: 'auto' };
const BUDGET = 12.8e9;

describe('isolatedRefusal', () => {
  it('refuses engines outside isolated mode', () => {
    for (const engine of ['fastflowlm', 'openai-compatible'] as const) {
      assert.equal(
        isolatedRefusal({ engine, model: 'm', device: null }, facts(), BUDGET),
        `${engine} is not available in isolated mode`,
      );
    }
  });

  it('refuses an attached engine', () => {
    assert.equal(
      isolatedRefusal(STRANDS, facts({ attached: true }), BUDGET),
      'strands-decider is attached to a server; isolated mode runs its own',
    );
  });

  it('refuses an unknown model', () => {
    assert.equal(
      isolatedRefusal(
        { ...STRANDS, model: 'nope' },
        facts({ catalog: undefined, pinned: false, installed: false }),
        BUDGET,
      ),
      'unknown strands-decider model',
    );
  });

  it('refuses an unsupported or unavailable engine', () => {
    for (const bad of [{ engineSupported: false }, { engineAvailable: false }]) {
      assert.equal(
        isolatedRefusal(STRANDS, facts(bad), BUDGET),
        'strands-decider is not available',
      );
    }
  });

  it('refuses a device for llama', () => {
    const llama = model('d3-mini-q8_0');
    assert.equal(
      isolatedRefusal(
        { engine: 'llama-vulkan', model: llama.id, device: 'cpu' },
        facts({ catalog: llama, devices: [] }),
        BUDGET,
      ),
      'device not supported',
    );
    assert.equal(
      isolatedRefusal(
        { engine: 'llama-vulkan', model: llama.id, device: null },
        facts({ catalog: llama, devices: [] }),
        BUDGET,
      ),
      null,
    );
  });

  it('refuses a strands device the host lacks', () => {
    assert.equal(
      isolatedRefusal({ ...STRANDS, device: 'cuda' }, facts(), BUDGET),
      'device not supported',
    );
  });

  it('refuses mlx for a transformers model and allows auto', () => {
    const v2 = facts({ catalog: model(V2) });
    assert.equal(
      isolatedRefusal({ ...STRANDS, model: V2, device: 'mlx' }, v2, 30e9),
      'this model cannot run on mlx',
    );
    assert.equal(isolatedRefusal({ ...STRANDS, model: V2, device: 'auto' }, v2, 30e9), null);
  });

  it('refuses a model of unknown size', () => {
    const unknown = { ...model(TWOB), memoryGb: null };
    assert.equal(
      isolatedRefusal(STRANDS, facts({ catalog: unknown }), BUDGET),
      'memory need unknown',
    );
  });

  it('refuses a model over the budget', () => {
    assert.equal(
      isolatedRefusal(STRANDS, facts(), 6.5e9),
      'needs ~8 GB; isolated mode allows ~6 GB',
    );
  });

  it('refuses an unpinned or missing model', () => {
    for (const bad of [{ pinned: false }, { installed: false }]) {
      assert.equal(isolatedRefusal(STRANDS, facts(bad), BUDGET), 'not downloaded or not verified');
    }
  });

  it('admits an installed, pinned model within the budget', () => {
    assert.equal(isolatedRefusal(STRANDS, facts(), BUDGET), null);
  });
});

/** The listing entry a catalogue model should get. */
function entry(id: string, recommended: boolean): McpModelEntry {
  const m = model(id);
  assert.ok(m.engine === 'strands-decider' || m.engine === 'llama-vulkan');
  return {
    engine: m.engine,
    model: id,
    label: m.label,
    memoryGb: Math.max(m.memoryGb ?? 0, m.gpuMemoryGb ?? 0),
    recommended,
  };
}

describe('eligibleModels', () => {
  it('lists admitted models, sorted, asking strands with auto', async () => {
    const installed = new Set([TWOB, HOBSON, E4B, 'd3-mini-q4_k_m', 'd3-mini-q8_0']);
    const asked: EngineSelection[] = [];
    const control = {
      candidate: async (next: EngineSelection): Promise<SelectionFacts> => {
        asked.push(next);
        const catalog = catalogModel(next.model, next.engine);
        return facts({ catalog, installed: installed.has(next.model), devices: ['auto'] });
      },
    };
    const models = await eligibleModels(control, BUDGET);
    assert.deepEqual(models, [
      entry('d3-mini-q4_k_m', true),
      entry(TWOB, true),
      entry('d3-mini-q8_0', false),
      entry(HOBSON, false),
    ]);
    assert.ok(asked.length > 0);
    for (const next of asked) {
      assert.ok(next.engine === 'strands-decider' || next.engine === 'llama-vulkan');
      assert.equal(next.device, next.engine === 'strands-decider' ? 'auto' : null);
    }
  });
});

type Control = Pick<EngineControl, 'candidate' | 'select' | 'current' | 'activeHealth'>;

interface FakeControl extends Control {
  readonly requests: EngineRequest[];
}

function fakeControl(
  options: {
    readonly current?: EngineSelection | null;
    readonly select?: (request: EngineRequest) => Promise<EngineSelection>;
  } = {},
): FakeControl & { setCurrent(sel: EngineSelection | null): void } {
  let current = options.current ?? null;
  const requests: EngineRequest[] = [];
  const health: EngineHealth = { state: 'ready', model: TWOB };
  return {
    requests,
    setCurrent(sel) {
      current = sel;
    },
    candidate: async () => facts(),
    current: () => current,
    activeHealth: () => health,
    async select(request) {
      requests.push(request);
      if (options.select !== undefined) return options.select(request);
      const engine = request.engine ?? 'strands-decider';
      return {
        engine,
        model: request.model,
        device: engine === 'strands-decider' ? (request.device ?? 'auto') : null,
      };
    },
  };
}

const live = (): AbortSignal => new AbortController().signal;

async function refused(promise: Promise<unknown>, message: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof IsolatedRefusal);
    assert.equal(error.message, message);
    return true;
  });
}

describe('isolatedModels', () => {
  it('lists the active model and the eligible ones', async () => {
    const control = fakeControl({ current: STRANDS });
    const view = await isolatedModels(control, BUDGET).list();
    assert.deepEqual(view.active, {
      engine: 'strands-decider',
      model: TWOB,
      device: 'auto',
      state: 'ready',
    });
    assert.ok(view.models.some((listed) => listed.model === TWOB));
    assert.equal(
      (await isolatedModels(fakeControl(), BUDGET).list()).active,
      null,
      'no selection, no active model',
    );
  });

  it('refuses a device for llama before selecting', async () => {
    const control = fakeControl();
    await refused(
      isolatedModels(control, BUDGET).select(
        { engine: 'llama-vulkan', model: 'd3-mini-q8_0', device: 'cpu' },
        live(),
      ),
      'device not supported',
    );
    assert.equal(control.requests.length, 0);
  });

  it('refuses malformed requests before selecting', async () => {
    const control = fakeControl();
    const models = isolatedModels(control, BUDGET);
    const cases: [unknown, string][] = [
      [{ engine: 'fastflowlm', model: 'm' }, 'fastflowlm is not available in isolated mode'],
      [{ engine: 'x'.repeat(50), model: 'm' }, 'unknown engine'],
      [{ engine: 'strands-decider', model: 'a b' }, 'unknown model'],
      [{ engine: 'strands-decider', model: 'a'.repeat(301) }, 'unknown model'],
      [{ engine: 'strands-decider', model: 7 }, 'unknown model'],
      [{ engine: 'strands-decider', model: TWOB, device: 'tpu' }, 'device not supported'],
    ];
    for (const [request, message] of cases) {
      await refused(models.select(request as McpModelRequest, live()), message);
    }
    assert.equal(control.requests.length, 0);
  });

  it('sends an omitted strands device as auto', async () => {
    const control = fakeControl({ current: { ...STRANDS, device: 'mlx' } });
    const result = await isolatedModels(control, BUDGET).select(
      { engine: 'strands-decider', model: HOBSON },
      live(),
    );
    assert.deepEqual(control.requests, [
      { engine: 'strands-decider', model: HOBSON, device: 'auto' },
    ]);
    assert.deepEqual(result, {
      selected: { engine: 'strands-decider', model: HOBSON, device: 'auto' },
      state: 'selected',
    });
  });

  it('sends llama without a device', async () => {
    const control = fakeControl();
    const result = await isolatedModels(control, BUDGET).select(
      { engine: 'llama-vulkan', model: 'd3-mini-q8_0' },
      live(),
    );
    assert.deepEqual(control.requests, [{ engine: 'llama-vulkan', model: 'd3-mini-q8_0' }]);
    assert.deepEqual(result.selected, {
      engine: 'llama-vulkan',
      model: 'd3-mini-q8_0',
      device: null,
    });
  });

  it('refuses once the signal is aborted', async () => {
    const control = fakeControl();
    const aborted = new AbortController();
    aborted.abort();
    await refused(
      isolatedModels(control, BUDGET).select(
        { engine: 'strands-decider', model: TWOB },
        aborted.signal,
      ),
      'shutting down',
    );
    assert.equal(control.requests.length, 0);
  });

  it('refuses a second switch while one is running', async () => {
    const gate = Promise.withResolvers<EngineSelection>();
    const control = fakeControl({ select: () => gate.promise });
    const models = isolatedModels(control, BUDGET);
    const first = models.select({ engine: 'strands-decider', model: TWOB }, live());
    await refused(
      models.select({ engine: 'strands-decider', model: HOBSON }, live()),
      'a model switch is already running',
    );
    gate.resolve(STRANDS);
    await first;
    assert.equal(control.requests.length, 1);
  });

  it('refuses a switch within the cooldown of the last success', async () => {
    let clock = 1000;
    const control = fakeControl();
    const models = isolatedModels(control, BUDGET, () => clock);
    await models.select({ engine: 'strands-decider', model: TWOB }, live());
    clock += 4999;
    await refused(
      models.select({ engine: 'strands-decider', model: HOBSON }, live()),
      'switched less than 5 s ago; retry later',
    );
    clock += 1;
    await models.select({ engine: 'strands-decider', model: HOBSON }, live());
    assert.equal(control.requests.length, 2);
  });

  it('does not start the cooldown after a failed switch', async () => {
    let fail = true;
    const control = fakeControl({
      select: async (request) => {
        if (fail) throw new Error('boom');
        return { engine: 'strands-decider', model: request.model, device: 'auto' };
      },
    });
    const models = isolatedModels(control, BUDGET, () => 1000);
    await assert.rejects(models.select({ engine: 'strands-decider', model: TWOB }, live()), /boom/);
    fail = false;
    await models.select({ engine: 'strands-decider', model: TWOB }, live());
    assert.equal(control.requests.length, 2);
  });

  it('reports the resolved selection, not a later current()', async () => {
    const later: EngineSelection = { engine: 'strands-decider', model: E4B, device: 'mlx' };
    const holder: { control?: FakeControl & { setCurrent(sel: EngineSelection | null): void } } =
      {};
    const control = fakeControl({
      current: STRANDS,
      select: async (request) => {
        // From here on current() reports another model than the one this switch resolved with.
        holder.control?.setCurrent(later);
        return { engine: 'strands-decider', model: request.model, device: 'cpu' };
      },
    });
    holder.control = control;
    const result = await isolatedModels(control, BUDGET).select(
      { engine: 'strands-decider', model: HOBSON, device: 'cpu' },
      live(),
    );
    assert.deepEqual(control.current(), later);
    assert.deepEqual(result.selected, { engine: 'strands-decider', model: HOBSON, device: 'cpu' });
  });
});
