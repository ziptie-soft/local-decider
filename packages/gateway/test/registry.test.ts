import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { RemoteEngineConfig } from '../src/config.ts';
import { isOpenAILike } from '../src/engine-discovery.ts';
import { DEVICES, type HostInfo } from '../src/engines/descriptor.ts';
import {
  allModels,
  engineDefaults,
  engineDescriptor,
  ENGINES,
  isSelectableEngine,
  SELECTABLE_IDS,
} from '../src/engines/registry.ts';
import { strandsEngine } from '../src/engines/strands/index.ts';

const linuxHost: HostInfo = {
  platform: 'linux',
  arch: 'x64',
  totalMemoryBytes: 16 * 1024 ** 3,
};

describe('engine registry', () => {
  it('has unique ids and selectable engines in the existing order', () => {
    const ids = ENGINES.map((engine) => engine.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(SELECTABLE_IDS, [
      'strands-decider',
      'fastflowlm',
      'llama-vulkan',
      'openai-compatible',
      'lmstudio',
    ]);
    assert.equal(engineDescriptor('fastflowlm')?.id, 'fastflowlm');
    assert.equal(engineDescriptor('openai-compatible')?.selectable, true);
    assert.equal(engineDescriptor('missing'), undefined);
    assert.ok(isSelectableEngine('strands-decider'));
    assert.ok(!isSelectableEngine('systemone-remote'));
    assert.ok(isSelectableEngine('openai-compatible'));
  });

  it('parses default model configs for every engine', () => {
    for (const engine of ENGINES) {
      // Attach-only engines need their target; OpenAI-compatible also needs a server model id.
      const config = engineDefaults(
        engine.id,
        isOpenAILike(engine.id) ? 'test-model' : undefined,
        engine.id === 'systemone-remote' ? { url: 'http://127.0.0.1:8765' } : {},
      );
      assert.equal(config.type, engine.id);
      assert.ok(config.model.length > 0, `${engine.id} has a default model`);
    }
  });

  it('gives lmstudio its own defaults and leaves openai-compatible alone', () => {
    const lm = engineDefaults('lmstudio', 'qwen');
    const generic = engineDefaults('openai-compatible', 'qwen');
    assert.ok(lm.type === 'lmstudio' && generic.type === 'openai-compatible');
    assert.deepEqual(
      [lm.url, lm.api, lm.maxTokens, lm.promptSuffix],
      ['http://127.0.0.1:1234/v1', 'chat', 8, '/no_think'],
    );
    assert.deepEqual([generic.maxTokens, generic.promptSuffix], [1, undefined]);
    assert.throws(() => engineDefaults('lmstudio'), /model/);
    const descriptor = engineDescriptor('lmstudio');
    assert.equal(descriptor?.calibrated, false);
    assert.equal(descriptor?.tag({} as never, linuxHost), 'LM Studio');
    assert.ok(descriptor?.supports(linuxHost).ok);
    assert.ok(descriptor?.supports({ ...linuxHost, platform: 'darwin' }).ok);
    assert.ok(!descriptor?.supports({ ...linuxHost, platform: 'win32' }).ok);
  });

  it('re-exports the remote config shape from config.ts', () => {
    const config: RemoteEngineConfig = {
      type: 'systemone-remote',
      url: 'http://127.0.0.1:8765',
      model: 'remote',
    };
    assert.equal(config.type, 'systemone-remote');
  });

  it('offers host-compatible Strands devices and accepts all existing config values', () => {
    const strands = strandsEngine;
    const darwinHost: HostInfo = {
      platform: 'darwin',
      arch: 'arm64',
      totalMemoryBytes: linuxHost.totalMemoryBytes,
    };
    const otherHost: HostInfo = {
      platform: 'win32',
      arch: 'x64',
      totalMemoryBytes: linuxHost.totalMemoryBytes,
    };

    assert.deepEqual(strands.devices?.(darwinHost), ['auto', 'cpu', 'mlx', 'mps']);
    assert.deepEqual(strands.devices?.(linuxHost), ['auto', 'cpu', 'cuda']);
    assert.deepEqual(strands.devices?.(otherHost), ['auto', 'cpu']);
    for (const device of DEVICES) {
      assert.equal(strands.configSchema.parse({ type: 'strands-decider', device }).device, device);
    }
    for (const engine of ENGINES.filter((candidate) => candidate.selectable)) {
      assert.deepEqual(engine.supports(linuxHost), { ok: true }, engine.id);
    }
  });

  it('keeps model ids unique per engine and matches each model to its descriptor', () => {
    for (const engine of ENGINES) {
      const models = engine.models;
      const ids = models.map((model) => model.id);
      assert.equal(new Set(ids).size, ids.length, `${engine.id} model ids are unique`);
      for (const model of models) {
        assert.equal(model.engine, engine.id, `${model.id} belongs to ${engine.id}`);
      }
    }
    assert.equal(
      allModels().length,
      ENGINES.reduce((count, engine) => count + engine.models.length, 0),
    );
  });
});

describe('Kev catalogue entry', () => {
  it('lists Kev 0.8B Q8_0 on llama-vulkan without recommending it', () => {
    const kev = allModels().find((m) => m.id === 'kev-0.8b-q8_0');
    assert.equal(kev?.engine, 'llama-vulkan');
    assert.ok(kev?.recommended !== true);
  });
});

describe('Nemotron catalogue entries', () => {
  it('lists both Nemotron 3.5 Decision 8B GGUFs on llama-vulkan without recommending them', () => {
    for (const id of ['nemotron-decision-8b-q4_k_m', 'nemotron-decision-8b-q8_0']) {
      const model = allModels().find((m) => m.id === id);
      assert.equal(model?.engine, 'llama-vulkan', id);
      assert.equal(model.recommended, false, id);
      assert.equal(model.latencyHint, null, id);
      assert.equal(model.quality, undefined, id);
    }
  });
});

describe('Strands E2B measurements', () => {
  it('records the MLX latency and GPU memory measured on the M5 Pro', () => {
    const e2b = allModels().find(
      (m) => m.id === 'StrandsAgents/strands-decider-E2B-gemma4-v1-2610',
    );
    assert.equal(e2b?.gpuMemoryGb, 10);
    assert.match(e2b?.latencyHint ?? '', /~250 ms MLX \(M5 Pro, warm p50\)/);
  });
});
