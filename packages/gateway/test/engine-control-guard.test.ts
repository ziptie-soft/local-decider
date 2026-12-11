import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { BenchmarkError } from '../src/benchmark-job.ts';
import { MemoryConfigStore } from '../src/config-file.ts';
import { parseConfig, type EngineConfig } from '../src/config.ts';
import { Decider } from '../src/decider.ts';
import {
  EngineControl,
  EngineSwitchError,
  type EngineSelection,
  type SelectGuard,
  type SelectionFacts,
} from '../src/engine-control.ts';
import { LLAMA_MODELS } from '../src/engines/llama/models.ts';
import type { Engine, EngineHealth } from '../src/engines/types.ts';
import type { Paths } from '../src/paths.ts';
import { loadPolicies, policyDirs } from '../src/policies.ts';
import { stubCapabilities, tempLog, tempPaths } from './helpers.ts';

const TWOB = 'StrandsAgents/strands-decider-2B-qwen3.5-v1-2610';
const HOBSON = 'StrandsAgents/strands-decider-2B-hobson-v21';

class StubEngine implements Engine {
  readonly id: string;
  readonly model: string;
  readonly config: EngineConfig;
  constructor(config: EngineConfig) {
    this.config = config;
    this.id = config.type;
    this.model = config.model;
  }
  async start(): Promise<void> {}
  health(): EngineHealth {
    return { state: 'starting', model: this.model };
  }
  async decide(): Promise<never> {
    throw new Error('not used');
  }
  async stop(): Promise<void> {}
}

function binDir(paths: Paths): string {
  return join(paths.data, 'bin');
}

/** A fake `flm` on the test PATH that records each `flm validate` in `marker`. */
function fakeFlm(paths: Paths, marker: string): void {
  const dir = binDir(paths);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'flm');
  writeFileSync(
    file,
    [
      `#!${process.execPath}`,
      `if (process.argv[2] === 'validate') require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'validate\\n');`,
      "console.log('FLM v1.0.12');",
      '',
    ].join('\n'),
  );
  chmodSync(file, 0o755);
}

function fakeStrands(paths: Paths): void {
  const dir = join(paths.venvs, 'strands-decider', 'bin');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'strands-decider'), `#!${process.execPath}\n`);
  chmodSync(join(dir, 'strands-decider'), 0o755);
}

interface GuardSetupOptions {
  readonly selectGuard?: SelectGuard;
  readonly engines?: Record<string, unknown>;
  readonly downloaded?: (id: string) => boolean;
  readonly bind?: boolean;
}

interface GuardSetup {
  readonly control: EngineControl;
  readonly decider: Decider;
  readonly marker: string;
}

function setup(options: GuardSetupOptions = {}): GuardSetup {
  const paths = tempPaths();
  const marker = join(paths.data, 'flm-validate.log');
  fakeFlm(paths, marker);
  fakeStrands(paths);
  const store = new MemoryConfigStore(parseConfig({ engine: { type: 'strands-decider' } }));
  if (options.engines !== undefined) {
    store.update(
      Object.entries(options.engines).map(([id, value]) => ({ path: ['engines', id], value })),
    );
  }
  const config = store.current;
  const control = new EngineControl({
    store,
    paths,
    env: { PATH: binDir(paths), HF_HUB_CACHE: join(paths.data, 'hf') },
    capabilities: stubCapabilities,
    totalMemory: 1e12,
    installed: async (ids) => new Map(ids.map((id) => [id, options.downloaded?.(id) ?? true])),
    create: (c) => new StubEngine(c),
    ...(options.selectGuard === undefined ? {} : { selectGuard: options.selectGuard }),
  });
  const decider = new Decider({
    engine: control.engine,
    policies: loadPolicies(config, policyDirs(config, paths)),
    log: tempLog(),
    decisionTimeoutMs: 1000,
  });
  if (options.bind !== false) control.bind(decider);
  return { control, decider, marker };
}

const strands = (model: string): EngineSelection => ({
  engine: 'strands-decider',
  model,
  device: 'auto',
});

const forbidden = (error: unknown): boolean =>
  error instanceof EngineSwitchError && error.status === 403;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(25);
  }
  return check();
}

describe('EngineControl.candidate', () => {
  it('reports a model the cache lacks as not installed, even when it is the current one', async () => {
    const { control } = setup({ downloaded: (id) => id !== TWOB });
    assert.equal(control.current()?.model, TWOB);
    const facts = await control.candidate(strands(TWOB));
    assert.equal(facts.catalog?.id, TWOB);
    assert.equal(facts.installed, false);
    assert.equal(facts.attached, false);
    assert.equal(facts.engineAvailable, true);
    assert.equal(facts.engineSupported, true);
    assert.ok(facts.devices.includes('cpu'));
  });

  it('pins strands models with revisions and every llama model, and nothing unknown', async () => {
    const { control } = setup();
    assert.equal((await control.candidate(strands(TWOB))).pinned, true);
    for (const { id } of LLAMA_MODELS) {
      const facts = await control.candidate({ engine: 'llama-vulkan', model: id, device: null });
      assert.equal(facts.pinned, true, id);
    }
    const unknown = await control.candidate(strands('someone/unknown-model'));
    assert.deepEqual(
      [unknown.catalog, unknown.pinned, unknown.installed],
      [undefined, false, false],
    );
  });

  it('marks llama-vulkan attached when engines.llama-vulkan.url is set', async () => {
    const { control } = setup({ engines: { 'llama-vulkan': { url: 'http://127.0.0.1:1234' } } });
    const facts = await control.candidate({
      engine: 'llama-vulkan',
      model: 'd3-lite-q8_0',
      device: null,
    });
    assert.equal(facts.attached, true);
  });

  it('marks engines it cannot vet as attached', async () => {
    const { control } = setup();
    const facts = await control.candidate({ engine: 'fastflowlm', model: 'd3:mini', device: null });
    assert.equal(facts.attached, true);
  });
});

describe('EngineControl select guard', () => {
  it('rejects select with the guard error and keeps the current model', async () => {
    const refusal = new Error('refused by guard');
    const { control } = setup({
      selectGuard: () => {
        throw refusal;
      },
    });
    const before = control.current();
    await assert.rejects(control.select({ model: HOBSON }), (error) => error === refusal);
    assert.deepEqual(control.current(), before);
  });

  it('lets select proceed when the guard returns, after giving it the facts', async () => {
    const seen: [EngineSelection, SelectionFacts][] = [];
    const { control } = setup({ selectGuard: (next, facts) => void seen.push([next, facts]) });
    const selected = await control.select({ model: HOBSON });
    assert.equal(selected.model, HOBSON);
    assert.equal(control.current()?.model, HOBSON);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0]?.[0], strands(HOBSON));
    assert.equal(seen[0]?.[1].catalog?.id, HOBSON);
    assert.equal(seen[0]?.[1].installed, true);
  });

  it('refuses mode, policy selection, reload and benchmark changes', async () => {
    const { control } = setup({ selectGuard: () => undefined });
    await assert.rejects(control.setSelectionMode('auto'), forbidden);
    await assert.rejects(
      control.setPolicySelection('command-risk', {
        engine: 'llama-vulkan',
        model: 'd3-lite-q8_0',
        fallback: 'default',
      }),
      forbidden,
    );
    await assert.rejects(control.reloadConfig(), forbidden);
    await assert.rejects(
      control.checkBenchmarkTarget({ engine: 'strands-decider', model: TWOB, device: 'cpu' }),
      (error) => error instanceof BenchmarkError && error.status === 409,
    );
  });

  it('never runs flm validate on bind under a guard', async () => {
    const unguarded = setup();
    assert.ok(await waitFor(() => existsSync(unguarded.marker), 5000), 'the fixture records it');

    const { marker } = setup({ selectGuard: () => undefined });
    await sleep(500);
    assert.equal(existsSync(marker) ? readFileSync(marker, 'utf8') : '', '');
  });
});
