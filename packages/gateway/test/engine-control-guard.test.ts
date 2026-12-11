import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { BenchmarkError, parseBenchmarkRequest } from '../src/benchmark-job.ts';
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
import { catalogModel } from '../src/models.ts';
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

/** The fake `flm`'s log of every invocation. */
const flmCalls = (paths: Paths): string => join(paths.data, 'flm-calls.log');

/** A fake `flm` on the test PATH that records each `flm validate` in `marker`. */
function fakeFlm(paths: Paths, marker: string): void {
  const dir = binDir(paths);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'flm');
  writeFileSync(
    file,
    [
      `#!${process.execPath}`,
      `require('node:fs').appendFileSync(${JSON.stringify(flmCalls(paths))}, process.argv.slice(2).join(' ') + '\\n');`,
      `if (process.argv[2] === 'validate') require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'validate\\n');`,
      "console.log('FLM v1.0.12');",
      '',
    ].join('\n'),
  );
  chmodSync(file, 0o755);
}

/** A fake `llama-server` on the test PATH that records every invocation in `marker`. */
function fakeLlama(paths: Paths, marker: string): void {
  const file = join(binDir(paths), 'llama-server');
  writeFileSync(
    file,
    [
      `#!${process.execPath}`,
      `require('node:fs').appendFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' ') + '\\n');`,
      "console.error('version: 1 (fake)');",
      '',
    ].join('\n'),
  );
  chmodSync(file, 0o755);
}

/** Puts every artifact of a strands catalogue model into the test's Hugging Face cache. */
function cacheStrandsModel(paths: Paths, model: string): string[] {
  const descriptor = catalogModel(model, 'strands-decider');
  const dirs: string[] = [];
  for (const artifact of descriptor?.artifacts ?? []) {
    const repo = join(paths.data, 'hf', `models--${artifact.replace('/', '--')}`);
    const snapshot = join(repo, 'snapshots', descriptor?.revisions?.[artifact] ?? 'main');
    mkdirSync(snapshot, { recursive: true });
    writeFileSync(join(snapshot, 'config.json'), '{}');
    dirs.push(repo);
  }
  assert.ok(dirs.length > 0, `${model} has artifacts`);
  return dirs;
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
  /** Ask the engines' own presence checks (the Hugging Face cache) instead of a fake. */
  readonly realPresence?: boolean;
  /** Put a recording `llama-server` on PATH. */
  readonly llamaServer?: boolean;
  readonly bind?: boolean;
}

interface GuardSetup {
  readonly control: EngineControl;
  readonly decider: Decider;
  readonly paths: Paths;
  readonly marker: string;
  /** Where the fake `llama-server` records its invocations. */
  readonly llamaMarker: string;
}

function setup(options: GuardSetupOptions = {}): GuardSetup {
  const paths = tempPaths();
  const marker = join(paths.data, 'flm-validate.log');
  const llamaMarker = join(paths.data, 'llama-server.log');
  fakeFlm(paths, marker);
  if (options.llamaServer === true) fakeLlama(paths, llamaMarker);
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
    ...(options.realPresence === true
      ? {}
      : {
          installed: async (ids: readonly string[]) =>
            new Map(ids.map((id) => [id, options.downloaded?.(id) ?? true])),
        }),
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
  return { control, decider, paths, marker, llamaMarker };
}

const readMarker = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '');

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

  it('refuses model downloads', () => {
    const { control } = setup({ selectGuard: () => undefined, downloaded: () => false });
    assert.throws(() => control.download('strands-decider', HOBSON), forbidden);
  });

  it('refuses model removals and keeps the files', async () => {
    const { control, paths } = setup({ realPresence: true, selectGuard: () => undefined });
    const cached = cacheStrandsModel(paths, HOBSON);
    await assert.rejects(control.removeModel('strands-decider', HOBSON), forbidden);
    for (const dir of cached) assert.ok(existsSync(dir), dir);
  });

  it('never runs flm validate on bind under a guard', async () => {
    const unguarded = setup();
    assert.ok(await waitFor(() => existsSync(unguarded.marker), 5000), 'the fixture records it');

    const { marker } = setup({ selectGuard: () => undefined });
    await sleep(500);
    assert.equal(existsSync(marker) ? readFileSync(marker, 'utf8') : '', '');
  });
});

const refusedBenchmark = (error: unknown): boolean =>
  error instanceof BenchmarkError && error.status === 409;

describe('benchmark jobs under a guard', () => {
  it('refuses scoped and explicit jobs before the inventory or a lease', async (t) => {
    const { control } = setup({ selectGuard: () => undefined });
    const inventory = t.mock.method(control, 'benchmarkInventory');
    const requests = [
      parseBenchmarkRequest({ scope: 'active' }),
      parseBenchmarkRequest({}),
      parseBenchmarkRequest({
        targets: [{ engine: 'strands-decider', model: TWOB, device: 'cpu' }],
      }),
    ];
    assert.equal(requests[1]?.scope, 'installed');
    for (const request of requests) {
      await assert.rejects(control.benchmark.start(request), refusedBenchmark);
    }
    assert.equal(inventory.mock.callCount(), 0);
    assert.equal(control.benchmark.progress(), null);
    assert.throws(() => control.beginBenchmark(), refusedBenchmark);
  });
});

describe('admission facts', () => {
  it('start no engine version probe, unlike the status listing', async () => {
    const unguarded = setup({ llamaServer: true });
    await unguarded.control.status();
    assert.ok(
      await waitFor(() => readMarker(unguarded.llamaMarker).includes('--version'), 5000),
      'the fixture records a version probe',
    );

    const { control, llamaMarker } = setup({
      llamaServer: true,
      selectGuard: () => undefined,
      downloaded: (id) => id !== HOBSON,
    });
    await control.candidate(strands(HOBSON));
    const llama = LLAMA_MODELS[0]?.id ?? 'd3-lite-q8_0';
    await control.candidate({ engine: 'llama-vulkan', model: llama, device: null });
    // The guard lets it through to the selectable check, which refuses the missing download.
    await assert.rejects(
      control.select({ model: HOBSON }),
      (error) => error instanceof EngineSwitchError && /not downloaded/.test(error.message),
    );
    await sleep(500);
    assert.equal(readMarker(llamaMarker), '');
  });

  it('refuse a FastFlowLM model without asking flm whether it is installed', async () => {
    const flmModel: EngineSelection = { engine: 'fastflowlm', model: 'd3:mini', device: null };
    const unguarded = setup({ realPresence: true, bind: false });
    await unguarded.control.candidate(flmModel);
    assert.match(readMarker(flmCalls(unguarded.paths)), /^list$/m, 'the fixture records a probe');

    const refusal = new Error('not downloaded');
    const { control, paths } = setup({
      realPresence: true,
      selectGuard: (_next, facts) => {
        if (!facts.installed) throw refusal;
      },
    });
    assert.equal((await control.candidate(flmModel)).installed, false);
    const before = control.current();
    await assert.rejects(
      control.select({ engine: 'fastflowlm', model: 'd3:mini' }),
      (error) => error === refusal,
    );
    assert.deepEqual(control.current(), before);
    await sleep(500);
    assert.equal(readMarker(flmCalls(paths)), '');
  });

  it('see a shared model removed after a listing', async () => {
    const refusal = new Error('not downloaded');
    const { control, paths } = setup({
      realPresence: true,
      selectGuard: (_next, facts) => {
        if (!facts.installed) throw refusal;
      },
    });
    const cached = cacheStrandsModel(paths, HOBSON);
    assert.equal((await control.candidate(strands(HOBSON))).installed, true);
    for (const dir of cached) rmSync(dir, { recursive: true, force: true });
    assert.equal((await control.candidate(strands(HOBSON))).installed, false);
    const before = control.current();
    await assert.rejects(control.select({ model: HOBSON }), (error) => error === refusal);
    assert.deepEqual(control.current(), before);
  });
});
