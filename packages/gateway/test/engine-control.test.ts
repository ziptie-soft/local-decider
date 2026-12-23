import type { SystemOneResponse } from '@ziptie-soft/local-decider-core';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { describe, it, type Mock, type TestContext } from 'node:test';
import { stringify } from 'yaml';

import {
  BenchmarkError,
  parseBenchmarkRequest,
  type BenchSelection,
  type BenchmarkHost,
  type BenchmarkLease,
} from '../src/benchmark-job.ts';
import {
  BENCH_VERSION,
  MemoryBenchmarkStore,
  type BenchmarkRecord,
  type BenchmarkStore,
} from '../src/benchmark-store.ts';
import { ConfigFile, MemoryConfigStore } from '../src/config-file.ts';
import { parseConfig, type EngineConfig } from '../src/config.ts';
import { Decider, UnknownPolicyError } from '../src/decider.ts';
import { EngineBusyError } from '../src/engine-busy.ts';
import {
  EngineControl,
  EngineSwitchError,
  parseLifecycle,
  parseMode,
  parsePathUpdate,
  policiesKey,
  policySelectionsKey,
  parseSelection,
  parseThresholds,
} from '../src/engine-control.ts';
import { FallbackPolicy } from '../src/engine-fallback.ts';
import type { HostInfo } from '../src/engines/descriptor.ts';
import { hardwareFingerprint } from '../src/engines/fingerprint.ts';
import type { HostCapabilities } from '../src/engines/host-capabilities.ts';
import type { Engine, EngineHealth } from '../src/engines/types.ts';
import type { Paths } from '../src/paths.ts';
import { defaultPolicyDir, loadPolicies, policyDirs } from '../src/policies.ts';
import { PolicyEngines } from '../src/policy-engines.ts';
import { startGateway } from '../src/runtime.ts';
import {
  FakeEngine,
  controlHeaders,
  NO_CAPABILITIES,
  stubCapabilities,
  tempLog,
  tempPaths,
  testConfig,
} from './helpers.ts';

/** Shared switches of the fake engines: report `failed`, report `ready`, fail on the next decision. */
interface Flags {
  on: boolean;
  ready?: boolean;
  breakOnDecide?: boolean;
  /** Answer decisions with a choice, once `gate` (when set) has settled. */
  answers?: boolean;
  gate?: Promise<void>;
}

class ModelEngine implements Engine {
  readonly id: string;
  readonly model: string;
  readonly config: EngineConfig;
  started = 0;
  stopped = 0;
  /** Reports `failed` on its own, whatever the shared flags say. */
  broken = false;
  readonly #failing: Flags | undefined;
  readonly #events: string[] | undefined;
  constructor(config: EngineConfig, failing?: Flags, events?: string[]) {
    this.config = config;
    this.id = config.type;
    this.model = config.model;
    this.#failing = failing;
    this.#events = events;
  }
  async start(): Promise<void> {
    this.started += 1;
    this.#events?.push(`start:${this.model}`);
  }
  health(): EngineHealth {
    if (this.broken || this.#failing?.on === true) {
      return { state: 'failed', model: this.model, detail: 'boom' };
    }
    return { state: this.#failing?.ready === true ? 'ready' : 'starting', model: this.model };
  }
  async decide(_request?: unknown, signal?: AbortSignal): Promise<SystemOneResponse> {
    if (this.#failing?.answers === true) {
      const gate = this.#failing.gate;
      await new Promise<void>((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        if (gate === undefined) resolve();
        else void gate.then(resolve);
      });
      return {
        answers: { outcome: { type: 'choice', choice: 'done' } },
        usage: { input_tokens: 5 },
      } as unknown as SystemOneResponse;
    }
    if (this.#failing?.breakOnDecide === true) {
      this.#failing.on = true;
    }
    throw new Error('not used');
  }
  async stop(): Promise<void> {
    this.stopped += 1;
    this.#events?.push(`stop:${this.model}`);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function recommendationOf(status: Record<string, unknown>): string | undefined {
  const rec = status['recommendation'] as { automatic: { engine: string } | null };
  return rec.automatic?.engine;
}

async function settleEventLoop(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** The test PATH: where the fake system tools live. */
function binDir(paths: Paths): string {
  return join(paths.data, 'bin');
}

/** A fake `flm` on the test PATH, so the FastFlowLM engine counts as installed. */
function fakeFlm(paths: Paths): string {
  const dir = binDir(paths);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'flm');
  writeFileSync(file, `#!${process.execPath}\nconsole.log('FLM v1.0.12')\n`);
  chmodSync(file, 0o755);
  return file;
}

function fakeStrands(paths: Paths): void {
  const dir = join(paths.venvs, 'strands-decider', 'bin');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'strands-decider'), `#!${process.execPath}\n`);
  chmodSync(join(dir, 'strands-decider'), 0o755);
}

function fakeLlama(paths: Paths): void {
  const binary = join(binDir(paths), 'llama-server');
  writeFileSync(binary, `#!${process.execPath}\n`);
  chmodSync(binary, 0o755);
}

async function withModelServer(
  respond: (response: ServerResponse) => void,
  run: (url: string) => Promise<void>,
): Promise<void> {
  const server: Server = createServer((_request, response) => respond(response));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  try {
    await run(`http://127.0.0.1:${String(address.port)}/v1`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
  }
}

interface Setup {
  readonly control: EngineControl;
  readonly decider: Decider;
  readonly created: ModelEngine[];
  readonly paths: Paths;
}

interface SetupOptions {
  readonly engine?: Record<string, unknown>;
  readonly selection?: Record<string, unknown>;
  readonly engines?: Record<string, unknown>;
  readonly totalMemory?: number;
  readonly installed?: boolean;
  readonly paths?: Paths;
  readonly capabilities?: () => Promise<HostCapabilities>;
  readonly persist?: boolean;
  readonly host?: HostInfo;
  readonly benchmarkStore?: BenchmarkStore;
  readonly llamaServer?: boolean;
  /** While `on`, every engine reports `failed`; with `ready`, `ready` instead of `starting`. */
  readonly failing?: Flags;
  readonly preemptCapMs?: number;
  /** Which models count as downloaded; defaults to all, or none with `installed: false`. */
  readonly downloaded?: (id: string) => boolean;
  /** Per-policy settings of config.yaml: a mode and, for a lane, its own `selection`. */
  readonly policies?: Record<string, unknown>;
  /** Eager engines load at once, so a lane exists (and can be stopped) without a decision. */
  readonly eager?: boolean;
  /** Every fake engine logs `start:<model>` and `stop:<model>` here, in call order. */
  readonly events?: string[];
  /** False: the caller binds the control to a decider of its own. */
  readonly bind?: boolean;
}

const LINUX_HOST: HostInfo = {
  platform: 'linux',
  arch: 'x64',
  totalMemoryBytes: 64e9,
};

const DARWIN_HOST: HostInfo = {
  platform: 'darwin',
  arch: 'arm64',
  totalMemoryBytes: 64e9,
};

/** A host whose fast runtime is Strands on an NVIDIA GPU (the CPU is never picked automatically). */
const GPU_CAPABILITIES: HostCapabilities = {
  ...NO_CAPABILITIES,
  nvidia: { status: 'available', evidence: 'NVIDIA test GPU' },
};

const VULKAN_CAPABILITIES: HostCapabilities = {
  ...NO_CAPABILITIES,
  vulkan: { status: 'available', evidence: 'Vulkan0: test GPU' },
};

/** The in-memory settings a test starts from: the engine, selection, policies and lifecycle. */
function memoryStore(options: SetupOptions): MemoryConfigStore {
  return new MemoryConfigStore(
    parseConfig({
      engine: { type: 'strands-decider', ...options.engine },
      ...(options.selection === undefined ? {} : { selection: options.selection }),
      ...(options.policies === undefined ? {} : { policies: options.policies }),
      ...(options.eager === true ? { lifecycle: { mode: 'eager' } } : {}),
    }),
  );
}

function setup(options: SetupOptions = {}): Setup {
  const paths = options.paths ?? tempPaths();
  fakeFlm(paths);
  fakeStrands(paths);
  if (options.llamaServer === true) fakeLlama(paths);
  const store = options.persist === true ? ConfigFile.open(paths) : memoryStore(options);
  if (options.engines !== undefined) {
    store.update(
      Object.entries(options.engines).map(([id, value]) => ({
        path: ['engines', id],
        value,
      })),
    );
  }
  const config = store.current;
  const created: ModelEngine[] = [];
  const control = new EngineControl({
    store,
    paths,
    env: { PATH: binDir(paths), HF_HUB_CACHE: join(paths.data, 'hf') },
    capabilities: options.capabilities ?? stubCapabilities,
    ...(options.host === undefined ? {} : { host: options.host }),
    totalMemory: options.totalMemory ?? 1e12,
    installed: async (ids) =>
      new Map(ids.map((id) => [id, options.downloaded?.(id) ?? options.installed ?? true])),
    ...(options.benchmarkStore === undefined ? {} : { benchmarkStore: options.benchmarkStore }),
    ...(options.preemptCapMs === undefined ? {} : { preemptCapMs: options.preemptCapMs }),
    create: (c) => {
      const next = new ModelEngine(c, options.failing, options.events);
      created.push(next);
      return next;
    },
  });
  const decider = new Decider({
    engine: control.engine,
    policies: loadPolicies(config, policyDirs(config, paths)),
    log: tempLog(),
    decisionTimeoutMs: 1000,
  });
  if (options.bind !== false) control.bind(decider);
  return { control, decider, created, paths };
}

/** A copy of the shipped routing policy under a new id, as a user variant. */
function writeUserVariant(paths: Paths, id: string): void {
  const source = readFileSync(join(defaultPolicyDir(), 'routing.yaml'), 'utf8');
  mkdirSync(join(paths.config, 'policies'), { recursive: true });
  writeFileSync(
    join(paths.config, 'policies', `${id}.yaml`),
    source.replace('id: routing', `id: ${id}\nvariantOf: routing`),
  );
}

const E2B = 'StrandsAgents/strands-decider-E2B-gemma4-v1-2610';

function measuredRecord(
  engine: 'fastflowlm' | 'llama-vulkan',
  model: string,
  p50Ms: number,
  fingerprint: string,
): BenchmarkRecord {
  const fastflow = engine === 'fastflowlm';
  return {
    jobId: `lease-${engine}-${String(p50Ms)}`,
    engine,
    model,
    device: null,
    family: 'vllm-sr/d3-mini',
    quant: fastflow ? 'FLM' : 'Q4_K_M',
    status: 'ok',
    error: null,
    measuredAt: '2026-11-12T10:04:11.000Z',
    benchVersion: BENCH_VERSION,
    gatewayVersion: '2.0.0',
    runtime: null,
    modelStamp: null,
    fingerprint,
    backend: fastflow ? 'NPU' : 'Vulkan',
    resolvedDevice: null,
    runs: 5,
    loadMs: 1,
    sizes: [
      {
        targetTokens: 1024,
        inputTokens: 1024,
        p50Ms,
        p95Ms: p50Ms + 100,
        answer: 'done',
        error: null,
      },
    ],
  };
}

/** `record` with the stamps the control reads for it now, as the benchmark runner stores it. */
async function stamped(control: EngineControl, record: BenchmarkRecord): Promise<BenchmarkRecord> {
  await control.refreshStamps([`${record.engine}|${record.model}`], 5000);
  const stamp = control.stampFor(record.engine, record.model);
  return { ...record, runtime: stamp?.runtime ?? null, modelStamp: stamp?.model ?? null };
}

/** Compile-time check: the control implements the lease methods of the runner's host. */
const hostSeam = (
  control: EngineControl,
): Pick<BenchmarkHost, 'beginBenchmark' | 'benchmarkSwap' | 'endBenchmark'> => control;

describe('EngineControl benchmark lease', () => {
  it('fits the runner host seam and refuses a lease it did not issue', async () => {
    const { control } = setup();
    const host = hostSeam(control);
    const foreign = {
      signal: new AbortController().signal,
      abort: () => undefined,
      preempted: null,
      done: Promise.resolve(),
      snapshot: {
        mode: 'auto',
        selection: { engine: 'strands-decider', model: E2B, device: null },
        family: null,
      },
    } as const;
    assert.deepEqual(await host.endBenchmark(foreign, { restore: false }), {
      ok: false,
      error: 'benchmark lease is no longer active',
    });
    const lease = host.beginBenchmark();
    assert.equal(lease.signal.aborted, false);
    lease.abort('user');
    assert.equal(lease.signal.aborted, true);
    await assert.rejects(
      host.benchmarkSwap(lease, { engine: 'strands-decider', model: E2B, device: 'cpu' }),
      (error: unknown) => error instanceof DOMException && error.name === 'AbortError',
    );
    await host.endBenchmark(lease, { restore: false });
  });

  it('holds decisions through an unpersisted swap and restores the exact manual selection', async () => {
    const { control, decider, created } = setup();
    const selection = control.current();
    assert.ok(selection);
    const configBefore = stringify(control.settings);
    const lease = control.beginBenchmark();
    assert.equal(lease.snapshot.mode, 'manual');
    assert.deepEqual(lease.snapshot.selection, selection);
    await assert.rejects(
      decider.systemOne({ state: 's', questions: {} }, new AbortController().signal),
      /engine benchmark running/,
    );

    const swapped = await control.benchmarkSwap(lease, {
      engine: 'strands-decider',
      model: E2B,
      device: 'cpu',
    });
    assert.equal(typeof swapped.decide, 'function');
    assert.equal(swapped.health().resolvedDevice ?? 'cpu', 'cpu');
    assert.equal(control.current()?.model, E2B);
    assert.equal(stringify(control.settings), configBefore);

    const restore = deferred<void>();
    created[1]!.stop = () => restore.promise;
    const ending = control.endBenchmark(lease, { restore: true });
    await settleEventLoop();
    await assert.rejects(
      decider.systemOne({ state: 's', questions: {} }, new AbortController().signal),
      /engine benchmark running/,
    );
    restore.resolve();
    assert.deepEqual(await ending, { ok: true, error: null });
    await lease.done;
    assert.deepEqual(control.current(), selection);
    assert.equal(stringify(control.settings), configBefore);
    await assert.rejects(
      decider.systemOne({ state: 's', questions: {} }, new AbortController().signal),
      (error: unknown) => !(error instanceof EngineBusyError),
    );
  });

  it('rejects a second lease and keeps the decision hold after a non-restoring end', async () => {
    const { control, decider } = setup();
    const lease = control.beginBenchmark();
    assert.throws(
      () => control.beginBenchmark(),
      (error: unknown) => error instanceof EngineSwitchError && error.status === 409,
    );
    assert.deepEqual(await control.endBenchmark(lease, { restore: false }), {
      ok: true,
      error: null,
    });
    await lease.done;
    await assert.rejects(
      decider.systemOne({ state: 's', questions: {} }, new AbortController().signal),
      /engine benchmark running/,
    );
    await assert.rejects(
      control.benchmarkSwap(lease, {
        engine: 'strands-decider',
        model: E2B,
        device: 'cpu',
      }),
      { name: 'AbortError' },
    );
  });

  it('re-ranks automatic mode after a benchmark and keeps the preferred family', async () => {
    const family = 'vllm-sr/d3-mini';
    const capabilities: HostCapabilities = {
      ...NO_CAPABILITIES,
      npu: { status: 'available', evidence: 'accel0: benchmark test' },
      vulkan: { status: 'available', evidence: 'Vulkan0: benchmark test' },
    };
    const fingerprint = hardwareFingerprint(
      { ...LINUX_HOST, totalMemoryBytes: 1e12 },
      capabilities,
    );
    assert.ok(fingerprint);
    const benchmarks = new MemoryBenchmarkStore();
    const { control } = setup({
      selection: { mode: 'auto', family },
      host: LINUX_HOST,
      capabilities: () => Promise.resolve(capabilities),
      benchmarkStore: benchmarks,
      llamaServer: true,
    });
    const record = (
      engine: 'fastflowlm' | 'llama-vulkan',
      model: string,
      p50Ms: number,
    ): Promise<BenchmarkRecord> =>
      stamped(control, measuredRecord(engine, model, p50Ms, fingerprint));
    benchmarks.append(await record('fastflowlm', 'd3:mini', 300));
    benchmarks.append(await record('llama-vulkan', 'd3-mini-q4_k_m', 500));
    await control.reconcileAuto();
    assert.equal(control.current()?.engine, 'fastflowlm');
    const configBefore = stringify(control.settings);

    const lease = control.beginBenchmark();
    await control.benchmarkSwap(lease, {
      engine: 'strands-decider',
      model: E2B,
      device: 'cpu',
    });
    benchmarks.append(await record('llama-vulkan', 'd3-mini-q4_k_m', 100));
    assert.deepEqual(await control.endBenchmark(lease, { restore: true }), {
      ok: true,
      error: null,
    });
    await lease.done;

    assert.equal(control.current()?.engine, 'llama-vulkan');
    assert.equal(control.current()?.model, 'd3-mini-q4_k_m');
    assert.deepEqual(control.settings.selection, { mode: 'auto', family });
    assert.equal(stringify(control.settings), configBefore);
  });
});

async function automaticControl(t: TestContext): Promise<{
  control: EngineControl;
  failing: Flags;
  probes: { capabilities: number };
  spies: { success: number; failure: number; retry: number };
  counts: () => { success: number; failure: number; retry: number };
}> {
  const failing: Flags = { on: false };
  const probes = { capabilities: 0 };
  const { control } = setup({
    selection: { mode: 'auto' },
    failing,
    capabilities: async () => {
      probes.capabilities += 1;
      return GPU_CAPABILITIES;
    },
  });
  await control.reconcileAuto();
  await control.idle();
  await settleEventLoop();
  const success = t.mock.method(FallbackPolicy.prototype, 'recordSuccess');
  const failure = t.mock.method(FallbackPolicy.prototype, 'recordFailure');
  const retry = t.mock.method(FallbackPolicy.prototype, 'nextRetryAt');
  const counts = (): { success: number; failure: number; retry: number } => ({
    success: success.mock.callCount(),
    failure: failure.mock.callCount(),
    retry: retry.mock.callCount(),
  });
  return { control, failing, probes, spies: counts(), counts };
}

async function fallbackOf(control: EngineControl): Promise<unknown> {
  return ((await control.status())['active'] as Record<string, unknown>)['fallback'];
}

describe('EngineControl benchmark accounting', () => {
  const BENCH_TARGET = { engine: 'strands-decider', model: E2B, device: 'cpu' } as const;

  it('a leased engine that starts does not feed the fallback policy or queue a reconcile', async (t) => {
    const { control, failing, probes, spies, counts } = await automaticControl(t);
    const probed = probes.capabilities;
    const lease = control.beginBenchmark();
    failing.ready = true;
    await control.benchmarkSwap(lease, BENCH_TARGET);
    await settleEventLoop();
    assert.deepEqual(counts(), spies);
    assert.equal(probes.capabilities, probed);
    await control.reconcileAuto();
    assert.equal(probes.capabilities, probed);
    assert.equal(await fallbackOf(control), undefined);
    assert.deepEqual(counts(), spies);
    await control.endBenchmark(lease, { restore: false });
  });

  it('a leased engine that fails records no failure, no note and arms no retry', async (t) => {
    const { control, failing, probes, spies, counts } = await automaticControl(t);
    const probed = probes.capabilities;
    const lease = control.beginBenchmark();
    failing.on = true;
    await control.benchmarkSwap(lease, BENCH_TARGET);
    await settleEventLoop();
    await control.idle();
    assert.equal(control.activeHealth().state, 'failed');
    assert.deepEqual(counts(), spies);
    assert.equal(probes.capabilities, probed);
    assert.equal(await fallbackOf(control), undefined);
    await control.endBenchmark(lease, { restore: false });
  });

  it('accounts for failures again once the restore has installed a normal engine', async (t) => {
    const { control, failing, spies, counts } = await automaticControl(t);
    const lease = control.beginBenchmark();
    await control.benchmarkSwap(lease, BENCH_TARGET);
    await settleEventLoop();
    assert.deepEqual(counts(), spies);
    failing.on = true;
    assert.deepEqual(await control.endBenchmark(lease, { restore: true }), {
      ok: true,
      error: null,
    });
    await lease.done;
    await control.idle();
    await settleEventLoop();
    // Accounting resumed: the failure was recorded against the restored engine's candidate.
    assert.ok(counts().failure > spies.failure);
    assert.equal(control.activeHealth().state, 'failed');
    // `active.fallback` is not asserted: this fake fails the instant `start()` resolves, which is
    // before the reconcile that installed it clears its own note (the same happens without any
    // benchmark). A real engine fails later, after that reconcile has returned.
  });
});

const REFUSED = (error: unknown): boolean =>
  error instanceof EngineSwitchError &&
  error.status === 409 &&
  error.message === 'an engine benchmark is running; cancel it first';

const connection = {
  engine: 'lmstudio',
  url: 'http://127.0.0.1:1234/v1',
  model: 'qwen',
  tokenEnv: undefined,
} as const;

describe('EngineControl benchmark guards', () => {
  it('refuses load, unload, lifecycle, paths and connection changes during a lease, and allows them after', async () => {
    const { control } = setup();
    const lease = control.beginBenchmark();
    await assert.rejects(control.load(), REFUSED);
    await assert.rejects(control.unload(), REFUSED);
    assert.throws(
      () => control.setLifecycle({ lifecycle: 'eager', idleUnloadMinutes: 30 }),
      REFUSED,
    );
    await assert.rejects(control.setPath('tools.flm', null), REFUSED);
    await assert.rejects(control.saveEngineConnection(connection), REFUSED);
    assert.equal(control.settings.lifecycle.mode, 'lazy');

    await control.endBenchmark(lease, { restore: false });
    await control.load();
    await control.unload();
    assert.deepEqual(control.setLifecycle({ lifecycle: 'eager', idleUnloadMinutes: 30 }), {
      lifecycle: 'eager',
      idleUnloadMinutes: 30,
    });
    assert.equal((await control.setPath('tools.flm', null)).value, null);
    assert.equal((await control.saveEngineConnection(connection)).model, 'qwen');
  });

  it('still allows downloads, validation, status and policy changes during a lease', async () => {
    const { control } = setup();
    const lease = control.beginBenchmark();
    assert.throws(() => control.download('fastflowlm', E2B), /unknown fastflowlm model/);
    assert.equal((await control.validate('fastflowlm')).ok, true);
    assert.ok((await control.status())['active']);
    control.setPolicyMode('routing', 'shadow');
    await control.endBenchmark(lease, { restore: false });
  });
});

const TWOB = 'StrandsAgents/strands-decider-2B-qwen3.5-v1-2610';

/** What the benchmark runner does when its lease is aborted: wait for `gate`, then end it. */
function endingRunner(
  control: EngineControl,
  lease: BenchmarkLease,
  gate: Promise<void>,
): Promise<void> {
  return (async () => {
    await new Promise<void>((resolve) => {
      if (lease.signal.aborted) resolve();
      lease.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    await gate;
    await control.endBenchmark(lease, { restore: false });
  })();
}

const isAbort = (error: unknown): boolean =>
  error instanceof DOMException && error.name === 'AbortError';

async function isHeld(decider: Decider): Promise<boolean> {
  try {
    await decider.systemOne({ state: 's', questions: {} }, new AbortController().signal);
  } catch (error) {
    return error instanceof EngineBusyError;
  }
  return false;
}

/** Record every hold change with the state of the control at that moment. */
function watchHolds(
  t: TestContext,
  control: EngineControl,
  decider: Decider,
  created: readonly unknown[],
): { reason: string | null; model: string | undefined; engines: number }[] {
  const holds: { reason: string | null; model: string | undefined; engines: number }[] = [];
  const hold = decider.hold.bind(decider);
  t.mock.method(decider, 'hold', (reason: string | null) => {
    holds.push({ reason, model: control.current()?.model, engines: created.length });
    hold(reason);
  });
  return holds;
}

/** The hold releases: each must come after the user's engine is installed. */
function releases<T extends { reason: string | null }>(holds: readonly T[]): T[] {
  return holds.filter((h) => h.reason === null);
}

describe('EngineControl benchmark preemption', () => {
  it('select() aborts the job, waits for it to end, installs its engine, then releases the hold', async (t) => {
    const { control, decider, created } = setup();
    const holds = watchHolds(t, control, decider, created);
    const lease = control.beginBenchmark();
    await control.benchmarkSwap(lease, { engine: 'strands-decider', model: E2B, device: 'cpu' });
    const gate = deferred<void>();
    const runner = endingRunner(control, lease, gate.promise);

    const selecting = control.select({ model: TWOB, device: 'cpu' });
    await settleEventLoop();
    assert.equal(lease.signal.aborted, true);
    assert.equal(lease.preempted, 'superseded');
    assert.equal(control.current()?.model, E2B, 'the user engine waits for the runner');
    assert.equal(await isHeld(decider), true);
    await assert.rejects(
      control.benchmarkSwap(lease, { engine: 'strands-decider', model: TWOB, device: 'cpu' }),
      isAbort,
    );

    gate.resolve();
    await selecting;
    await runner;
    assert.equal(control.current()?.model, TWOB);
    assert.equal(created.length, 3, 'no benchmark engine is built after the select');
    assert.deepEqual(releases(holds), [{ reason: null, model: TWOB, engines: 3 }]);
    assert.equal(await isHeld(decider), false);
    await assert.rejects(
      control.benchmarkSwap(lease, { engine: 'strands-decider', model: E2B, device: 'cpu' }),
      isAbort,
    );
    assert.equal(created.length, 3);
  });

  it('a config.yaml change of the selection preempts the same way', async (t) => {
    const paths = tempPaths();
    const { control, decider, created } = setup({ paths, persist: true });
    const holds = watchHolds(t, control, decider, created);
    const lease = control.beginBenchmark();
    await control.benchmarkSwap(lease, { engine: 'strands-decider', model: E2B, device: 'cpu' });
    const gate = deferred<void>();
    const runner = endingRunner(control, lease, gate.promise);

    ConfigFile.open(paths).update([
      { path: ['selection'], value: { engine: 'strands-decider', model: TWOB, device: 'cpu' } },
    ]);
    const reloading = control.reloadConfig();
    await settleEventLoop();
    assert.equal(lease.preempted, 'config-changed');
    assert.equal(control.current()?.model, E2B);
    assert.equal(await isHeld(decider), true);

    gate.resolve();
    await reloading;
    await runner;
    assert.equal(control.current()?.model, TWOB);
    assert.deepEqual(releases(holds), [{ reason: null, model: TWOB, engines: 3 }]);
    assert.equal(await isHeld(decider), false);
  });

  it('saves a manual select() of the engine the benchmark last swapped to', async () => {
    const paths = tempPaths();
    const { control } = setup({ paths, persist: true, preemptCapMs: 30 });
    await control.select({ engine: 'strands-decider', model: E2B, device: 'cpu' });
    const lease = control.beginBenchmark();
    await control.benchmarkSwap(lease, { engine: 'strands-decider', model: TWOB, device: 'cpu' });
    assert.equal(ConfigFile.open(paths).current.selection?.model, E2B, 'swaps are unpersisted');

    await control.select({ engine: 'strands-decider', model: TWOB, device: 'cpu' });
    assert.equal(control.current()?.model, TWOB);
    assert.equal(ConfigFile.open(paths).current.selection?.model, TWOB);
  });

  it('refuses a cuda select() on macOS and saves nothing', async () => {
    const paths = tempPaths();
    const host: HostInfo = { platform: 'darwin', arch: 'arm64', totalMemoryBytes: 32 * 2 ** 30 };
    const { control } = setup({ paths, persist: true, host });
    await assert.rejects(
      control.select({ engine: 'strands-decider', model: TWOB, device: 'cuda' }),
      (error: unknown) =>
        error instanceof EngineSwitchError && error.status === 409 && /macOS/.test(error.message),
    );
    assert.notEqual(ConfigFile.open(paths, undefined, 'linux').current.selection?.device, 'cuda');
  });

  it('reports an automatic restore that found nothing to switch back to', async () => {
    const { control, decider } = setup({ selection: { mode: 'auto' }, installed: false });
    const lease = control.beginBenchmark();
    await control.benchmarkSwap(lease, { engine: 'strands-decider', model: E2B, device: 'cpu' });
    assert.deepEqual(await control.endBenchmark(lease, { restore: true }), {
      ok: false,
      error: 'no installed engine is ready to switch to',
    });
    assert.equal(await isHeld(decider), false);
  });

  it('a policy-only change leaves the job alone', async () => {
    const paths = tempPaths();
    const { control, decider } = setup({ paths, persist: true });
    const lease = control.beginBenchmark();
    await control.benchmarkSwap(lease, { engine: 'strands-decider', model: E2B, device: 'cpu' });
    ConfigFile.open(paths).update([{ path: ['policies', 'routing', 'mode'], value: 'act' }]);
    await control.reloadConfig();
    assert.equal(lease.signal.aborted, false);
    assert.equal(lease.preempted, null);
    assert.equal(control.current()?.model, E2B);
    assert.equal(decider.policies.get('routing')?.mode, 'act');
    assert.equal(await isHeld(decider), true);
    assert.throws(() => control.beginBenchmark(), /already running/);
    await control.endBenchmark(lease, { restore: false });
  });

  it('proceeds past the cap when the runner never ends, and late benchmark calls are inert', async (t) => {
    const { control, decider, created } = setup({ preemptCapMs: 30 });
    const holds = watchHolds(t, control, decider, created);
    const lease = control.beginBenchmark();
    await control.benchmarkSwap(lease, { engine: 'strands-decider', model: E2B, device: 'cpu' });

    await control.select({ model: TWOB, device: 'cpu' });
    assert.equal(control.current()?.model, TWOB);
    assert.deepEqual(releases(holds), [{ reason: null, model: TWOB, engines: 3 }]);
    assert.equal(await isHeld(decider), false);
    await assert.rejects(
      control.benchmarkSwap(lease, { engine: 'strands-decider', model: E2B, device: 'cpu' }),
      isAbort,
    );
    assert.deepEqual(await control.endBenchmark(lease, { restore: false }), {
      ok: false,
      error: 'benchmark lease is no longer active',
    });
    assert.equal(created.length, 3);
    assert.equal(control.current()?.model, TWOB);
  });

  it('keeps accounting when the preempting change keeps the same engine instance', async (t) => {
    const failing: Flags = { on: false };
    const { control, decider, created } = setup({ selection: { mode: 'auto' }, failing });
    await control.reconcileAuto();
    await control.idle();
    await settleEventLoop();
    const selected = control.current();
    assert.ok(selected);
    const failure = t.mock.method(FallbackPolicy.prototype, 'recordFailure');
    const engines = created.length;

    const lease = control.beginBenchmark();
    await control.benchmarkSwap(lease, selected);
    const gate = deferred<void>();
    const runner = endingRunner(control, lease, gate.promise);
    const switching = control.setSelectionMode('auto');
    await settleEventLoop();
    gate.resolve();
    await switching;
    await runner;
    assert.equal(created.length, engines, 'the leased engine is still the installed one');
    assert.equal(await isHeld(decider), false);

    failing.ready = true;
    failing.breakOnDecide = true;
    // A decision on the engine that now fails reports it, as a real failure would.
    await decider.decide(
      'permission',
      {
        harness: 'cli',
        input: { project: '/p', tool: 'Bash', request: { command: 'ls' }, history: 'user: ls' },
      },
      new AbortController().signal,
    );
    assert.ok(failure.mock.callCount() > 0, 'a failure of that engine is accounted again');
  });
});

describe('EngineControl benchmark host', () => {
  const CAPABILITIES: HostCapabilities = {
    ...NO_CAPABILITIES,
    npu: { status: 'available', evidence: 'accel0: host test' },
    vulkan: { status: 'available', evidence: 'Vulkan0: host test' },
  };

  function hostSetup(
    over: Partial<SetupOptions> = {},
  ): Setup & { benchmarks: MemoryBenchmarkStore; fingerprint: string } {
    const benchmarks = new MemoryBenchmarkStore();
    const fingerprint = hardwareFingerprint(
      { ...LINUX_HOST, totalMemoryBytes: 1e12 },
      CAPABILITIES,
    );
    assert.ok(fingerprint);
    const made = setup({
      host: LINUX_HOST,
      capabilities: () => Promise.resolve(CAPABILITIES),
      benchmarkStore: benchmarks,
      llamaServer: true,
      ...over,
    });
    return { ...made, benchmarks, fingerprint };
  }

  it('describes the machine: engines in ladder order, models, strands devices and the selection', async () => {
    const { control } = hostSetup({ selection: { mode: 'auto', family: 'vllm-sr/d3-mini' } });
    const inventory = await control.benchmarkInventory();
    assert.deepEqual(
      inventory.engines.map((e) => e.id),
      ['fastflowlm', 'strands-decider', 'llama-vulkan', 'openai-compatible', 'lmstudio'],
    );
    const flm = inventory.engines.find((e) => e.id === 'fastflowlm');
    assert.deepEqual(flm, {
      id: 'fastflowlm',
      selectable: true,
      available: true,
      supported: true,
      installed: true,
      openaiLike: false,
    });
    assert.equal(inventory.engines.find((e) => e.id === 'lmstudio')?.openaiLike, true);
    assert.equal(inventory.engines.find((e) => e.id === 'llama-vulkan')?.installed, true);

    const mini = inventory.models.find((m) => m.engine === 'fastflowlm' && m.id === 'd3:mini');
    assert.deepEqual(mini, {
      engine: 'fastflowlm',
      id: 'd3:mini',
      family: 'vllm-sr/d3-mini',
      downloaded: true,
      fits: true,
      recommendedOrder: mini?.recommendedOrder,
      quant: 'FLM',
    });
    const q8 = inventory.models.find((m) => m.id === 'd3-mini-q8_0');
    const q4 = inventory.models.find((m) => m.id === 'd3-mini-q4_k_m');
    assert.equal(q8?.family, 'vllm-sr/d3-mini');
    assert.equal(q8?.quant, 'Q8_0');
    assert.ok(
      (q4?.recommendedOrder ?? 99) < (q8?.recommendedOrder ?? 0),
      'the recommended quant comes first',
    );
    const strands = inventory.models.find((m) => m.id === TWOB);
    assert.equal(strands?.family, `strands-decider:${TWOB}`);

    // A default run skips the CPU (too slow to pick automatically); an explicit target may name it.
    assert.deepEqual(inventory.strandsDevices, []);
    assert.deepEqual(inventory.explicitStrandsDevices, ['cpu']);
    assert.equal(inventory.current?.engine, 'strands-decider');
    assert.equal(inventory.preferredFamily, 'vllm-sr/d3-mini');
    assert.equal(inventory.ladderIndex('fastflowlm', null), 0);
    assert.equal(inventory.ladderIndex('llama-vulkan', null), 2);
    assert.equal(inventory.ladderIndex('strands-decider', 'cpu'), 5);
    assert.equal(inventory.ladderIndex('openai-compatible', null), 6);
  });

  it('rankable follows the stored records the ranking uses', async () => {
    const { control, benchmarks, fingerprint } = hostSetup();
    assert.equal(
      (await control.benchmarkInventory()).rankable('fastflowlm', 'd3:mini', null),
      false,
    );
    benchmarks.append(
      await stamped(control, measuredRecord('fastflowlm', 'd3:mini', 300, fingerprint)),
    );
    const inventory = await control.benchmarkInventory();
    assert.equal(inventory.rankable('fastflowlm', 'd3:mini', null), true);
    assert.equal(inventory.rankable('llama-vulkan', 'd3-mini-q4_k_m', null), false);
    assert.equal(inventory.rankable('fastflowlm', 'd3:mini', 'cuda'), false);
  });

  it('refuses a benchmark target that cannot run, naming it and why', async () => {
    const refused = (target: BenchSelection, reason: RegExp) => async (): Promise<void> => {
      await assert.rejects(
        hostSetup().control.checkBenchmarkTarget(target),
        (error: unknown) =>
          error instanceof BenchmarkError &&
          error.status === 409 &&
          error.message.startsWith(`${target.engine} ${target.model}: `) &&
          reason.test(error.message),
      );
    };
    const { control } = hostSetup();
    await control.checkBenchmarkTarget({ engine: 'fastflowlm', model: 'd3:mini', device: null });
    await control.checkBenchmarkTarget({ engine: 'strands-decider', model: TWOB, device: 'cpu' });
    // No device is auto, the default target: it runs wherever strands can.
    await control.checkBenchmarkTarget({ engine: 'strands-decider', model: TWOB, device: null });
    await refused({ engine: 'nope', model: 'x', device: null }, /not selectable/)();
    await refused(
      { engine: 'fastflowlm', model: 'nope', device: null },
      /unknown fastflowlm model/,
    )();
    await refused(
      { engine: 'strands-decider', model: TWOB, device: 'cuda' },
      /device cuda is not available/,
    )();
    const missing = hostSetup({ installed: false });
    await assert.rejects(
      missing.control.checkBenchmarkTarget({
        engine: 'fastflowlm',
        model: 'd3:nano',
        device: null,
      }),
      (error: unknown) =>
        error instanceof BenchmarkError &&
        error.status === 409 &&
        error.message === 'fastflowlm d3:nano: d3:nano is not downloaded yet',
    );
  });

  it('delegates stamps to the cache, and reports the fingerprint and host', async () => {
    const { control } = hostSetup();
    assert.equal(control.stampFor('fastflowlm', 'd3:mini'), undefined);
    assert.equal(control.fingerprint(), undefined, 'not probed yet');
    assert.equal(control.host.platform, 'linux');
    assert.equal(control.host.totalMemoryBytes, 1e12);
    await control.refreshStamps(['fastflowlm|d3:mini'], 5000);
    assert.ok(control.stampFor('fastflowlm', 'd3:mini'));
    await control.benchmarkInventory();
    const fingerprint = control.fingerprint();
    assert.match(fingerprint ?? '', /^[0-9a-f]{16}$/);
    await control.benchmarkInventory();
    assert.equal(control.fingerprint(), fingerprint);
  });
});

describe('EngineControl benchmark job', () => {
  it('measures the installed targets, stores them, restores the selection and releases decisions', async () => {
    const gate = deferred<void>();
    const flags: Flags = { on: false, ready: true, answers: true, gate: gate.promise };
    const capabilities: HostCapabilities = {
      ...NO_CAPABILITIES,
      npu: { status: 'available', evidence: 'accel0: job test' },
      vulkan: { status: 'available', evidence: 'Vulkan0: job test' },
    };
    const benchmarks = new MemoryBenchmarkStore();
    const { control, decider } = setup({
      host: LINUX_HOST,
      capabilities: () => Promise.resolve(capabilities),
      benchmarkStore: benchmarks,
      llamaServer: true,
      failing: flags,
      downloaded: (id) => id === 'd3:lite' || id === 'd3-lite-q8_0',
    });
    const prior = control.current();
    const configBefore = stringify(control.settings);
    const activeOf = async (): Promise<{ benchmark: unknown }> =>
      (await control.status())['active'] as { benchmark: unknown };
    assert.equal((await activeOf()).benchmark, null);

    const started = await control.benchmark.start(
      parseBenchmarkRequest({ scope: 'installed', sizes: [256, 1024], runs: 3 }),
    );
    assert.equal(started.state, 'running');
    assert.deepEqual(
      started.targets.map((t) => `${t.engine}:${t.model}`),
      ['fastflowlm:d3:lite', 'llama-vulkan:d3-lite-q8_0'],
    );
    assert.deepEqual((await activeOf()).benchmark, { completed: 0, total: 2 });
    assert.equal(await isHeld(decider), true);

    gate.resolve();
    await control.benchmark.settled();
    const view = await control.benchmark.view();
    assert.equal(view.state, 'done');
    assert.equal(view.completed, 2);
    assert.equal(view.restoredOk, true);
    assert.equal((await activeOf()).benchmark, null);

    const records = benchmarks.records();
    assert.deepEqual(
      records.map((r) => [r.engine, r.model, r.status, r.runs]),
      [
        ['fastflowlm', 'd3:lite', 'ok', 3],
        ['llama-vulkan', 'd3-lite-q8_0', 'ok', 3],
      ],
    );
    assert.deepEqual(
      records[0]?.sizes.map((s) => s.targetTokens),
      [256, 1024],
    );

    await control.refreshStamps(['fastflowlm|d3:lite', 'llama-vulkan|d3-lite-q8_0'], 5000);
    const models = (await control.status())['models'] as {
      id: string;
      measured: { runs: number; provisional: boolean }[];
    }[];
    for (const id of ['d3:lite', 'd3-lite-q8_0']) {
      const measured = models.find((m) => m.id === id)?.measured ?? [];
      assert.equal(measured.length, 1, `${id} shows its record`);
      assert.equal(measured[0]?.runs, 3);
      assert.equal(measured[0]?.provisional, false);
    }

    assert.deepEqual(control.current(), prior);
    assert.equal(stringify(control.settings), configBefore);
    assert.equal(await isHeld(decider), false);
  });
});

async function untilMeasuring(control: EngineControl): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if ((await control.benchmark.view()).phase === 'measuring') return;
    await settleEventLoop();
  }
  assert.fail('the job never reached measuring');
}

describe('benchmark routes', () => {
  const CAPABILITIES: HostCapabilities = {
    ...NO_CAPABILITIES,
    npu: { status: 'available', evidence: 'accel0: route test' },
    vulkan: { status: 'available', evidence: 'Vulkan0: route test' },
  };
  const START = { scope: 'installed', sizes: [256], runs: 1 };

  async function served(): Promise<{
    gw: Awaited<ReturnType<typeof startGateway>>;
    control: EngineControl;
    gate: ReturnType<typeof deferred<void>>;
    get: (path: string, headers?: boolean) => Promise<Response>;
    post: (path: string, body?: unknown, headers?: boolean) => Promise<Response>;
  }> {
    const gate = deferred<void>();
    const { control, paths } = setup({
      host: LINUX_HOST,
      capabilities: () => Promise.resolve(CAPABILITIES),
      llamaServer: true,
      failing: { on: false, ready: true, answers: true, gate: gate.promise },
      downloaded: (id) => id === 'd3:lite' || id === 'd3-lite-q8_0',
    });
    const gw = await startGateway({ config: testConfig(), paths, engineControl: control, env: {} });
    const auth = (on: boolean): Record<string, string> => (on ? controlHeaders(paths) : {});
    return {
      gw,
      control,
      gate,
      get: (path, headers = true) => fetch(`${gw.url}${path}`, { headers: auth(headers) }),
      post: (path, body = {}, headers = true) =>
        fetch(`${gw.url}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...auth(headers) },
          body: JSON.stringify(body),
        }),
    };
  }

  it('needs the control token on all three routes', async () => {
    const { gw, get, post } = await served();
    try {
      assert.equal((await get('/v1/benchmark', false)).status, 401);
      assert.equal((await post('/v1/benchmark', START, false)).status, 401);
      assert.equal((await post('/v1/benchmark/cancel', {}, false)).status, 401);
    } finally {
      await gw.close();
    }
  });

  it('rejects a bad body with 400 and cancels nothing when idle', async () => {
    const { gw, get, post } = await served();
    try {
      const bad = await post('/v1/benchmark', { scope: 'everything' });
      assert.equal(bad.status, 400);
      assert.match(((await bad.json()) as { error: string }).error, /scope must be/);
      assert.equal((await post('/v1/benchmark', { runs: 0 })).status, 400);
      const none = await post('/v1/benchmark/cancel');
      assert.equal(none.status, 409);
      assert.deepEqual(await none.json(), { error: 'no benchmark is running' });
      const idle = (await (await get('/v1/benchmark')).json()) as {
        state: string;
        preview: { total: number };
      };
      assert.equal(idle.state, 'idle');
      assert.equal(idle.preview.total, 2);
      const health = (await (await get('/health', false)).json()) as { benchmark: unknown };
      assert.equal(health.benchmark, null);
    } finally {
      await gw.close();
    }
  });

  it('starts a job, refuses a second, reports progress and cancels it', async () => {
    const { gw, control, gate, get, post } = await served();
    try {
      const started = await post('/v1/benchmark', START);
      assert.equal(started.status, 202);
      const view = (await started.json()) as { state: string; id: string; total: number };
      assert.equal(view.state, 'running');
      assert.equal(view.id, 'bench-1');
      assert.equal(view.total, 2);

      const second = await post('/v1/benchmark', START);
      assert.equal(second.status, 409);
      assert.match(
        ((await second.json()) as { error: string }).error,
        /already running \(bench-1\)/,
      );

      await untilMeasuring(control);
      const running = (await (await get('/v1/benchmark')).json()) as {
        state: string;
        phase: string;
      };
      assert.equal(running.state, 'running');
      assert.equal(running.phase, 'measuring');
      const health = (await (await get('/health', false)).json()) as { benchmark: unknown };
      assert.deepEqual(health.benchmark, { completed: 0, total: 2 });

      const cancelled = await post('/v1/benchmark/cancel');
      assert.equal(cancelled.status, 202);
      assert.equal(((await cancelled.json()) as { state: string }).state, 'cancelling');
      await control.benchmark.settled();
      const ended = (await (await get('/v1/benchmark')).json()) as {
        state: string;
        cancelReason: string;
        restoredOk: boolean;
      };
      assert.equal(ended.state, 'cancelled');
      assert.equal(ended.cancelReason, 'user');
      assert.equal(ended.restoredOk, true);
    } finally {
      gate.resolve();
      await gw.close();
    }
  });

  it('cancels a running job when the gateway shuts down, without restoring', async () => {
    const { gw, control, gate } = await served();
    try {
      assert.equal((await control.benchmark.start(parseBenchmarkRequest(START))).state, 'running');
      await untilMeasuring(control);
    } finally {
      await gw.close();
      gate.resolve();
    }
    const view = await control.benchmark.view();
    assert.equal(view.state, 'cancelled');
    assert.equal(view.cancelReason, 'shutdown');
    assert.equal(view.restoredOk, null);
  });
});

describe('EngineControl switching', () => {
  it('reports starting while the previous engine is stopping', async () => {
    const { control, created } = setup();
    const stopping = deferred<void>();
    created[0]!.stop = () => stopping.promise;
    const switching = control.select({ model: E2B, device: 'cpu' });
    await settleEventLoop();
    assert.equal(control.activeHealth().state, 'starting');
    assert.equal(
      (await control.status())['active'] &&
        ((await control.status())['active'] as Record<string, unknown>)['state'],
      'starting',
    );
    stopping.resolve();
    await switching;
  });

  it('waits for a running decision before stopping the previous engine', async () => {
    const gate = deferred<void>();
    const { control, created } = setup({
      failing: { on: false, ready: true, answers: true, gate: gate.promise },
    });
    const running = control.engine.decide({ state: 's', questions: {} }, AbortSignal.timeout(5000));
    await settleEventLoop();
    const switching = control.select({ model: E2B, device: 'cpu' });
    await settleEventLoop();
    await sleep(30);
    assert.equal(created[0]?.stopped, 0, 'old engine still serving the running decision');
    gate.resolve();
    await running;
    await switching;
    assert.equal(created[0]?.stopped, 1);
  });

  it('keeps one model resident: a mid-drain request neither reaches nor starts the new engine', async () => {
    const gate = deferred<void>();
    const { control, decider, created } = setup({
      failing: { on: false, ready: true, answers: true, gate: gate.promise },
    });
    const events: string[] = [];
    const running = control.engine.decide({ state: 's', questions: {} }, AbortSignal.timeout(5000));
    await settleEventLoop();
    const oldStop = created[0]!.stop.bind(created[0]!);
    created[0]!.stop = async () => {
      events.push('stop-old');
      await oldStop();
    };
    const switching = control.select({ model: E2B, device: 'cpu' });
    await settleEventLoop();
    const next = created[1]!;
    const nextStart = next.start.bind(next);
    next.start = async () => {
      events.push('start-new');
      await nextStart();
    };
    const nextDecide = next.decide.bind(next);
    next.decide = async (...args) => {
      events.push('decide-new');
      return nextDecide(...args);
    };
    const midDrain = await decider.decide(
      'permission',
      { harness: 'cli', input: { project: '/p', tool: 'Bash', request: { command: 'ls' } } },
      AbortSignal.timeout(5000),
    );
    assert.match(midDrain.error ?? '', /switching/);
    assert.deepEqual(events, []);
    gate.resolve();
    await running;
    await switching;
    await control.idle();
    await settleEventLoop();
    assert.deepEqual(events, ['stop-old']);
    assert.equal(decider.held, null, 'the switch hold is released');
  });

  it('keeps the switch hold when a benchmark hold is released mid-drain', async () => {
    const gate = deferred<void>();
    const { control, decider } = setup({
      failing: { on: false, ready: true, answers: true, gate: gate.promise },
    });
    const running = control.engine.decide({ state: 's', questions: {} }, AbortSignal.timeout(5000));
    await settleEventLoop();
    const switching = control.select({ model: E2B, device: 'cpu' });
    await settleEventLoop();
    decider.hold('engine benchmark running');
    decider.hold(null);
    assert.equal(decider.held, 'engine switching');
    gate.resolve();
    await running;
    await switching;
    assert.equal(decider.held, null);
  });

  it('serialises overlapping switches: the second starts after the first has stopped its engine', async () => {
    const gate = deferred<void>();
    const { control, created } = setup({
      failing: { on: false, ready: true, answers: true, gate: gate.promise },
    });
    const running = control.engine.decide({ state: 's', questions: {} }, AbortSignal.timeout(5000));
    await settleEventLoop();
    const first = control.select({ model: E2B, device: 'cpu' });
    const second = control.select({ model: TWOB, device: 'cpu' });
    await settleEventLoop();
    await sleep(30);
    assert.equal(created.length, 2, 'the second switch has not built its engine yet');
    assert.equal(created[1]?.stopped, 0);
    gate.resolve();
    await running;
    await Promise.all([first, second]);
    await control.idle();
    assert.equal(created.length, 3);
    assert.equal(created[0]?.stopped, 1);
    assert.equal(created[1]?.stopped, 1);
  });

  it('swaps in a new engine for an allowed model and stops the old one', async () => {
    const { control, decider, created } = setup();
    const result = await control.select({ model: E2B, device: 'cpu' });
    assert.deepEqual(result, { engine: 'strands-decider', model: E2B, device: 'cpu' });
    await control.idle();
    assert.equal(created.length, 2);
    assert.equal(created[0]?.stopped, 1);
    assert.equal(decider.engine.model, E2B);
    // Lazy lifecycle (the default): the new engine loads on its first decision, not on switch.
    assert.equal(created[1]?.started, 0);
  });

  it('switches engines: strands-decider to FastFlowLM d3', async () => {
    const { control, decider, created } = setup();
    const result = await control.select({ engine: 'fastflowlm', model: 'd3:nano' });
    assert.deepEqual(result, { engine: 'fastflowlm', model: 'd3:nano', device: null });
    assert.equal(created.at(-1)?.config.type, 'fastflowlm');
    assert.equal(decider.engine.id, 'fastflowlm');
  });

  it('lists OpenAI-compatible as unavailable until configured', async () => {
    const { control } = setup({ host: DARWIN_HOST });
    const status = await control.status();
    const engines = status['engines'] as Record<string, unknown>[];
    const openai = engines.find((engine) => engine['id'] === 'openai-compatible');
    assert.equal(openai?.['available'], false);
    assert.equal(openai?.['supported'], true);
    assert.equal(
      openai?.['detail'],
      "Not configured. Enter your server's API base URL and choose or type a model below. Nothing to install.",
    );
    assert.deepEqual(
      status['models'] &&
        (status['models'] as unknown[]).filter(
          (model) => (model as Record<string, unknown>)['engine'] === 'openai-compatible',
        ),
      [],
    );
  });

  it('selects the configured OpenAI-compatible model and rejects unknown models', async () => {
    const { control, created } = setup({
      engines: {
        'openai-compatible': { url: 'http://127.0.0.1:1234/v1', model: 'local-model' },
      },
    });
    const status = await control.status();
    const engines = status['engines'] as Record<string, unknown>[];
    const openai = engines.find((engine) => engine['id'] === 'openai-compatible');
    assert.equal(openai?.['available'], true);
    const models = status['models'] as Record<string, unknown>[];
    const model = models.find((entry) => entry['id'] === 'local-model');
    assert.equal(model?.['engine'], 'openai-compatible');
    assert.equal(model?.['downloadGb'], null);
    assert.equal(model?.['memoryGb'], null);
    assert.equal(model?.['installed'], true);

    await control.select({ engine: 'openai-compatible', model: 'local-model' });
    assert.equal(created.at(-1)?.config.type, 'openai-compatible');
    assert.deepEqual(control.settings.selection, {
      engine: 'openai-compatible',
      model: 'local-model',
    });
    await assert.rejects(
      control.select({ engine: 'openai-compatible', model: 'other-model' }),
      (error: unknown) => error instanceof EngineSwitchError && error.status === 400,
    );
  });

  it('lists discovered OpenAI models with the configured model first and selects them', async () => {
    await withModelServer(
      (response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            data: [
              { id: 'discovered-model' },
              { id: 12 },
              null,
              { name: 'missing-id' },
              { id: 'configured-model' },
              { id: 'discovered-model' },
            ],
          }),
        );
      },
      async (url) => {
        const { control, created } = setup({
          engines: {
            'openai-compatible': { url, model: 'configured-model' },
          },
        });
        await control.status();
        await control.refreshDiscovery();
        const status = await control.status();
        const models = (status['models'] as Record<string, unknown>[]).filter(
          (model) => model['engine'] === 'openai-compatible',
        );
        assert.deepEqual(
          models.map((model) => model['id']),
          ['configured-model', 'discovered-model'],
        );
        assert.ok(
          models.every((model) => model['downloadGb'] === null && model['installed'] === true),
        );

        await control.select({ engine: 'openai-compatible', model: 'discovered-model' });
        assert.equal(created.at(-1)?.model, 'discovered-model');
      },
    );
  });

  it('falls back to the configured OpenAI model on 404 and malformed model lists', async () => {
    for (const [status, body] of [
      [404, '{"error":"not found"}'],
      [200, 'not-json'],
    ] as const) {
      await withModelServer(
        (response) => {
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(body);
        },
        async (url) => {
          const { control } = setup({
            engines: { 'openai-compatible': { url, model: 'configured-only' } },
          });
          await control.status();
          await control.refreshDiscovery();
          const statusBody = await control.status();
          const models = (statusBody['models'] as Record<string, unknown>[]).filter(
            (model) => model['engine'] === 'openai-compatible',
          );
          assert.deepEqual(
            models.map((model) => model['id']),
            ['configured-only'],
          );
        },
      );
    }
  });

  it('uses and reapplies per-engine options when switching to FastFlowLM', async () => {
    const paths = tempPaths();
    const { control, created } = setup({
      paths,
      persist: true,
      host: LINUX_HOST,
      engines: { fastflowlm: { pmode: 'balanced' } },
    });
    assert.equal(created[0]?.config.type, 'strands-decider');
    await control.select({ engine: 'fastflowlm', model: 'd3:nano' });
    const balanced = created.at(-1)?.config;
    assert.equal(balanced?.type, 'fastflowlm');
    if (balanced?.type === 'fastflowlm') {
      assert.equal(balanced.pmode, 'balanced');
    }

    ConfigFile.open(paths).update([{ path: ['engines', 'fastflowlm', 'pmode'], value: 'turbo' }]);
    await control.reloadConfig();
    assert.equal(created.length, 3);
    assert.equal(created[1]?.stopped, 1);
    const turbo = created.at(-1)?.config;
    assert.equal(turbo?.type, 'fastflowlm');
    if (turbo?.type === 'fastflowlm') {
      assert.equal(turbo.pmode, 'turbo');
    }
  });

  it('refuses a model of another engine, unknown models and undownloaded ones', async () => {
    const { control } = setup();
    await assert.rejects(
      control.select({ engine: 'fastflowlm', model: E2B }),
      /unknown fastflowlm model/,
    );
    await assert.rejects(control.select({ model: '--evil' }), EngineSwitchError);
    const fresh = setup({ installed: false });
    await assert.rejects(fresh.control.select({ model: E2B }), /not downloaded yet/);
  });

  it('keeps the running engine when nothing changes, and the device when none is named', async () => {
    const { control, created } = setup({ engine: { device: 'cpu' } });
    const current = control.current();
    assert.ok(current !== null);
    await control.select({ model: current.model });
    assert.equal(created.length, 1);
    assert.equal((await control.select({ model: E2B })).device, 'cpu');
  });

  it('refuses models that do not fit, by device', async () => {
    const big = 'StrandsAgents/strands-decider-E4B-gemma4-v1-2610';
    const { control } = setup({ totalMemory: 32e9 });
    await assert.rejects(control.select({ model: big, device: 'cpu' }), (error: unknown) => {
      assert.ok(error instanceof EngineSwitchError);
      assert.equal(error.status, 409);
      assert.match(error.message, /needs ~30 GB/);
      return true;
    });
    // bf16 on an accelerator needs ~15 GB, which fits in 80% of 32 GB.
    assert.equal((await control.select({ model: big, device: 'mlx' })).model, big);
  });

  it('accepts the configured model even when it is not in the catalogue', () => {
    const { control } = setup({ engine: { model: 'me/custom-decider' } });
    assert.ok(control.allowedModels('strands-decider').includes('me/custom-decider'));
  });

  it('is not switchable when attached to a running engine', async () => {
    const { control } = setup({ engine: { url: 'http://127.0.0.1:9999' } });
    assert.equal(control.switchable, false);
    await assert.rejects(control.select({ model: E2B }), /cannot switch/);
  });
});

describe('EngineControl state', () => {
  it('config names the CLI', () => {
    const { cli } = setup().control.describeSettings() as {
      cli: { node: string; script: string };
    };
    assert.deepEqual(cli, { node: process.execPath, script: realpathSync(process.argv[1] ?? '') });
    assert.ok(isAbsolute(cli.script));
  });

  it('writes the selection, lifecycle and policy modes to config.yaml, and restores them', async () => {
    const paths = tempPaths();
    const first = setup({ paths, persist: true });
    await first.control.select({ engine: 'fastflowlm', model: 'd3:nano' });
    first.control.setLifecycle({ lifecycle: 'eager', idleUnloadMinutes: 30 });
    first.control.setPolicyMode('permission', 'act');
    const saved = ConfigFile.open(paths).current;
    assert.deepEqual(saved.selection, { engine: 'fastflowlm', model: 'd3:nano' });
    assert.deepEqual(saved.lifecycle, { mode: 'eager', idleUnloadMinutes: 30 });
    assert.deepEqual(saved.policies, { permission: { mode: 'act' } });

    const second = setup({ paths, persist: true });
    assert.equal(second.control.current()?.engine, 'fastflowlm');
    assert.equal(second.control.engine.lifecycle.lifecycle, 'eager');
    assert.equal(second.decider.policies.get('permission')?.mode, 'act');
  });

  it('reloads a new user variant and persists choosing it', () => {
    const paths = tempPaths();
    const first = setup({ paths, persist: true });
    assert.throws(() => first.control.setPolicyVariant('routing', 'routing-mine'), /not a variant/);
    writeUserVariant(paths, 'routing-mine');
    assert.ok(first.control.reloadPolicies().includes('routing-mine'));
    first.control.setPolicyVariant('routing', 'routing-mine');
    assert.deepEqual(ConfigFile.open(paths).current.policies, {
      routing: { variant: 'routing-mine' },
    });

    const second = setup({ paths, persist: true });
    assert.equal(second.decider.activeVariant('routing'), 'routing-mine');
    second.control.setPolicyVariant('routing', 'routing');
    assert.deepEqual(ConfigFile.open(paths).current.policies, {}, 'empty sections are dropped');
  });

  it('persists rule thresholds, validates them and restores them', () => {
    const paths = tempPaths();
    const first = setup({ paths, persist: true });
    const effective = first.control.setPolicyThresholds('permission', { 'verdict.allow': 0.9 });
    assert.equal(effective[0]?.value, 0.9);
    assert.equal(effective[0]?.default, 0.85);
    assert.deepEqual(ConfigFile.open(paths).current.policies, {
      permission: { thresholds: { 'verdict.allow': 0.9 } },
    });
    assert.throws(
      () => first.control.setPolicyThresholds('permission', { 'verdict.maybe': 0.5 }),
      /no rule for "verdict.maybe"/,
    );
    assert.throws(() => first.control.setPolicyThresholds('nope', { 'a.b': 0.5 }), /unknown/);
    assert.throws(
      () => first.control.setPolicyThresholds('permission', { 'verdict.allow': 0.49 }),
      (error: unknown) =>
        error instanceof EngineSwitchError &&
        error.status === 400 &&
        /at least 0.8/.test(error.message),
    );
    assert.equal(
      first.control.setPolicyThresholds('permission', {
        'verdict.allow': 0.8,
        'verdict.deny': 0.1,
      })[1]?.value,
      0.1,
      'the floor is for allow rules only',
    );
    first.control.setPolicyThresholds('permission', { 'verdict.allow': 0.9, 'verdict.deny': null });

    const second = setup({ paths, persist: true });
    assert.equal(second.decider.thresholdsOf('permission')[0]?.value, 0.9);
    second.control.setPolicyThresholds('permission', { 'verdict.allow': null });
    assert.equal(second.decider.thresholdsOf('permission')[0]?.value, 0.85);
    assert.deepEqual(ConfigFile.open(paths).current.policies, {}, 'empty sections are dropped');
  });

  it('applies thresholds from an outside edit of config.yaml', async () => {
    const paths = tempPaths();
    const { control, decider } = setup({ paths, persist: true });
    mkdirSync(paths.config, { recursive: true });
    const file = join(paths.config, 'config.yaml');
    writeFileSync(
      file,
      'policies:\n  permission:\n    thresholds: { verdict.deny: 0.6, verdict.allow: 0.2 }\n',
    );
    assert.deepEqual(await control.reloadConfig(), { changed: true, notes: [] });
    assert.equal(decider.thresholdsOf('permission')[1]?.value, 0.6);
    assert.equal(
      decider.thresholdsOf('permission')[0]?.value,
      0.8,
      'allow is clamped to its floor',
    );
    writeFileSync(file, '# none\n');
    await control.reloadConfig();
    assert.equal(decider.thresholdsOf('permission')[1]?.value, 0.8);
    writeFileSync(file, 'policies:\n  permission:\n    thresholds: { verdict.deny: 2 }\n');
    await assert.rejects(control.reloadConfig(), /thresholds/);
  });

  it('applies an outside edit of config.yaml: variant, mode, lifecycle and presets', async () => {
    const paths = tempPaths();
    const { control, decider } = setup({ paths, persist: true });
    mkdirSync(paths.config, { recursive: true });
    writeFileSync(
      join(paths.config, 'config.yaml'),
      [
        '# mine',
        'policies:',
        '  routing: { mode: act, variant: routing-budget }',
        'lifecycle: { mode: eager }',
        'routing:',
        '  presets:',
        '    claude-code: { cheap: { model: haiku } }',
        '',
      ].join('\n'),
    );
    assert.deepEqual(await control.reloadConfig(), { changed: true, notes: [] });
    assert.equal(decider.activeVariant('routing'), 'routing-budget');
    assert.equal(decider.policies.get('routing')?.mode, 'act');
    assert.equal(control.engine.lifecycle.lifecycle, 'eager');
    assert.equal(control.settings.routing.presets['claude-code']?.['cheap']?.model, 'haiku');
    assert.deepEqual(await control.reloadConfig(), { changed: false, notes: [] });
  });

  it('keeps comments when the settings pages write, and refuses invalid outside edits', async () => {
    const paths = tempPaths();
    const { control } = setup({ paths, persist: true });
    const file = join(paths.config, 'config.yaml');
    mkdirSync(paths.config, { recursive: true });
    writeFileSync(file, '# keep me\nport: 8765 # and me\n');
    await control.reloadConfig();
    control.setRoutingPreset('paseo', 'cheap', { model: 'claude/haiku' });
    const text = readFileSync(file, 'utf8');
    assert.match(text, /yaml-language-server: \$schema=schemas\/config\.schema\.json/);
    assert.match(text, /# keep me/);
    assert.match(text, /port: 8765 # and me/);
    assert.match(text, /cheap:\s+model: claude\/haiku/);
    writeFileSync(file, 'port: nope\n');
    await assert.rejects(control.reloadConfig(), /port/);
    assert.equal(control.settings.routing.presets.paseo?.['cheap']?.model, 'claude/haiku');
  });

  it('keeps an outside edit not yet applied when the settings page saves', async () => {
    const paths = tempPaths();
    const { control } = setup({ paths, persist: true });
    const file = join(paths.config, 'config.yaml');
    control.setPolicyMode('permission', 'act');
    writeFileSync(file, `${readFileSync(file, 'utf8')}# my note\nlifecycle: { mode: eager }\n`);
    control.setPolicyMode('turn-outcome', 'act');
    const text = readFileSync(file, 'utf8');
    assert.match(text, /# my note/);
    assert.match(text, /mode: eager/);
    assert.equal(text.match(/yaml-language-server/g)?.length, 1, 'one schema header');
    await control.reloadConfig();
    assert.equal(control.engine.lifecycle.lifecycle, 'eager', 'the watcher path still applies it');
    writeFileSync(file, 'port: nope\n');
    assert.throws(() => control.setPolicyMode('permission', 'off'), /invalid; fix them first/);
    assert.equal(readFileSync(file, 'utf8'), 'port: nope\n', 'the invalid edit is not clobbered');
  });

  it('removes keys whose section does not exist as a no-op', async () => {
    const paths = tempPaths();
    const { control } = setup({ paths, persist: true });
    control.setRoutingPreset('paseo', 'fast', null);
    control.setPolicyVariant('routing', 'routing');
    const flm = fakeFlm(paths);
    assert.equal((await control.setPath('tools.flm', null)).value, null);
    assert.ok(flm);
  });

  it('goes back to the default variant when config.yaml no longer names one', async () => {
    const paths = tempPaths();
    const { control, decider } = setup({ paths, persist: true });
    control.setPolicyVariant('routing', 'routing-budget');
    writeFileSync(join(paths.config, 'config.yaml'), '# emptied by hand\n');
    await control.reloadConfig();
    assert.equal(decider.activeVariant('routing'), 'routing');
  });

  it('applies the rest of a config change when a policy file is broken, and retries policies', async () => {
    const paths = tempPaths();
    const { control } = setup({ paths, persist: true });
    mkdirSync(join(paths.config, 'policies'), { recursive: true });
    writeFileSync(join(paths.config, 'policies', 'half.yaml'), 'id: [unclosed');
    writeFileSync(
      join(paths.config, 'config.yaml'),
      'lifecycle: { mode: eager }\npolicies: { routing: { mode: act } }\n',
    );
    const { notes } = await control.reloadConfig();
    assert.match(notes.join('\n'), /policies not reloaded/);
    assert.equal(control.engine.lifecycle.lifecycle, 'eager');
    writeFileSync(join(paths.config, 'policies', 'half.yaml'), '');
    rmSync(join(paths.config, 'policies', 'half.yaml'));
    assert.deepEqual((await control.reloadConfig()).notes, [], 'retried and applied');
  });

  it('refuses routing preset changes on a remote (token) gateway', () => {
    const remote = new EngineControl({
      store: new MemoryConfigStore(parseConfig({})),
      paths: tempPaths(),
      pathsEditable: false,
      create: (c) => new ModelEngine(c),
    });
    assert.throws(() => remote.setRoutingPreset('paseo', 'fast', { model: 'x/y' }), /loopback/);
  });

  it('writes through a symlinked config.yaml', () => {
    const paths = tempPaths();
    mkdirSync(paths.config, { recursive: true });
    const real = join(paths.data, 'dotfiles-config.yaml');
    mkdirSync(paths.data, { recursive: true });
    writeFileSync(real, '# managed elsewhere\n');
    symlinkSync(real, join(paths.config, 'config.yaml'));
    const { control } = setup({ paths, persist: true });
    control.setRoutingPreset('codex', 'deep', { model: 'gpt-6.1-sol', thinking: 'high' });
    assert.ok(lstatSync(join(paths.config, 'config.yaml')).isSymbolicLink());
    assert.match(readFileSync(real, 'utf8'), /thinking: high/);
  });

  it('folds a pre-YAML state.json into config.yaml once', () => {
    const paths = tempPaths();
    mkdirSync(paths.data, { recursive: true });
    writeFileSync(
      join(paths.data, 'state.json'),
      JSON.stringify({
        selection: { engine: 'openai-compatible', model: 'local-model' },
        lifecycle: { lifecycle: 'eager', idleUnloadMinutes: 20 },
        paths: { 'dirs.hfCache': '/tmp', 'bogus.key': '/x', 'tools.uv': '' },
        policyModes: { permission: 'act', bad: 'loud' },
        policyVariants: { routing: 'routing-budget' },
      }),
    );
    const config = ConfigFile.open(paths).current;
    assert.deepEqual(config.selection, { engine: 'openai-compatible', model: 'local-model' });
    assert.deepEqual(config.lifecycle, { mode: 'eager', idleUnloadMinutes: 20 });
    assert.equal(config.dirs.hfCache, '/tmp');
    assert.deepEqual(config.policies, {
      permission: { mode: 'act' },
      routing: { variant: 'routing-budget' },
    });
    assert.equal(existsSync(join(paths.data, 'state.json')), false);
    assert.equal(existsSync(join(paths.data, 'state.json.migrated')), true);
  });

  it('keeps the old policies when a reloaded file is invalid', () => {
    const paths = tempPaths();
    const { control, decider } = setup({ paths });
    mkdirSync(join(paths.config, 'policies'), { recursive: true });
    writeFileSync(join(paths.config, 'policies', 'broken.yaml'), 'id: [unclosed');
    assert.throws(() => control.reloadPolicies(), /invalid YAML/);
    assert.ok(decider.policies.has('routing'));
  });

  it('rejects unknown policies for mode changes', () => {
    const { control } = setup();
    assert.throws(() => control.setPolicyMode('nope', 'act'), /unknown policy/);
  });

  it('reports engines, models, paths and downloads', async () => {
    const { control } = setup();
    const status = await control.status();
    const engines = status['engines'] as { id: string; installed: boolean }[];
    assert.deepEqual(
      engines.map((e) => e.id),
      ['strands-decider', 'fastflowlm', 'llama-vulkan', 'openai-compatible', 'lmstudio'],
    );
    assert.equal(engines.find((e) => e.id === 'fastflowlm')?.installed, true);
    const models = status['models'] as { id: string; recommended: boolean; quality: unknown }[];
    assert.ok(models.some((m) => m.id === 'd3:mini' && m.recommended));
    assert.ok(Array.isArray(status['paths']));
    assert.equal((status['active'] as { lifecycle: string }).lifecycle, 'lazy');
  });

  it('finds an flm installed after start, with an install link until then', async () => {
    const { control, created, paths } = setup();
    rmSync(join(binDir(paths), 'flm'));
    type Row = { id: string; installed: boolean; installUrl?: string };
    const flmRow = async (): Promise<Row | undefined> =>
      ((await control.status())['engines'] as Row[]).find((e) => e.id === 'fastflowlm');
    const before = await flmRow();
    assert.equal(before?.installed, false);
    assert.equal(before?.installUrl, 'https://github.com/FastFlowLM/FastFlowLM');
    const engines = created.length;
    fakeFlm(paths);
    const after = await flmRow();
    assert.equal(after?.installed, true);
    assert.equal(after?.installUrl, undefined);
    await settleEventLoop();
    assert.equal(created.length, engines, 'the running strands-decider engine is not restarted');
  });

  it('says in the engine detail when the strands venv does not match the pin', async () => {
    const paths = tempPaths();
    const site = join(paths.venvs, 'strands-decider', 'lib', 'python3.12', 'site-packages');
    mkdirSync(join(site, 'strands_decider-0.0.1.dist-info'), { recursive: true });
    const { control } = setup({ paths, host: LINUX_HOST });
    const status = await control.status();
    const row = (status['engines'] as { id: string; installed: boolean; detail: string }[]).find(
      (engine) => engine.id === 'strands-decider',
    );
    assert.equal(row?.installed, true);
    assert.match(row?.detail ?? '', /strands-decider venv has 0\.0\.1, pinned \d.*engine install/);
  });

  it('uses a llama-vulkan binary set only in engine config for availability, ranking and selection', async () => {
    const paths = tempPaths();
    const fake = join(paths.data, 'custom', 'my-llama');
    mkdirSync(join(fake, '..'), { recursive: true });
    writeFileSync(fake, `#!${process.execPath}\n`);
    chmodSync(fake, 0o755);
    const { control, created } = setup({
      paths,
      host: LINUX_HOST,
      capabilities: async () => VULKAN_CAPABILITIES,
      engines: { 'llama-vulkan': { binary: fake } },
    });
    await control.status();
    await settleEventLoop();
    const status = await control.status();
    const row = (
      status['engines'] as { id: string; installed: boolean; available: boolean; detail: string }[]
    ).find((engine) => engine.id === 'llama-vulkan');
    assert.deepEqual([row?.installed, row?.available, row?.detail], [true, true, fake]);
    assert.equal(recommendationOf(status), 'llama-vulkan');
    await control.select({ engine: 'llama-vulkan', model: 'd3-lite-q8_0' });
    assert.equal(created.at(-1)?.config.type, 'llama-vulkan');
  });

  it('treats a configured llama-vulkan URL as available without a binary or local model', async () => {
    const url = 'http://127.0.0.1:1234';
    const { control, created } = setup({
      host: LINUX_HOST,
      capabilities: async () => VULKAN_CAPABILITIES,
      engines: { 'llama-vulkan': { url } },
    });
    await control.status();
    await settleEventLoop();
    const readyStatus = await control.status();
    const row = (
      readyStatus['engines'] as {
        id: string;
        installed: boolean;
        available: boolean;
        detail: string;
      }[]
    ).find((engine) => engine.id === 'llama-vulkan');
    assert.deepEqual(
      [row?.installed, row?.available, row?.detail],
      [true, true, 'Attached via engines.llama-vulkan.url'],
    );
    assert.equal(recommendationOf(readyStatus), 'llama-vulkan');
    await control.select({ engine: 'llama-vulkan', model: 'd3-lite-q8_0' });
    assert.deepEqual(
      [created.at(-1)?.config.type, created.at(-1)?.config.url],
      ['llama-vulkan', url],
    );
  });

  it('keeps llama-vulkan unavailable and refuses selection without a binary', async () => {
    const { control } = setup({ host: LINUX_HOST, capabilities: async () => VULKAN_CAPABILITIES });
    const status = await control.status();
    const row = (
      status['engines'] as {
        id: string;
        installed: boolean;
        available: boolean;
        installUrl?: string;
      }[]
    ).find((engine) => engine.id === 'llama-vulkan');
    assert.deepEqual(
      [row?.installed, row?.available, row?.installUrl],
      [false, false, 'https://github.com/ggml-org/llama.cpp/releases'],
    );
    // Without llama-server only the CPU would run, and that is never recommended automatically.
    assert.equal(recommendationOf(status), undefined);
    await assert.rejects(
      control.select({ engine: 'llama-vulkan', model: 'd3-lite-q8_0' }),
      (error: unknown) => error instanceof EngineSwitchError && error.status === 409,
    );
  });

  it('lists each engine and reports host support from its descriptor', async () => {
    const darwinStatus = await setup({ host: DARWIN_HOST }).control.status();
    const darwinEngines = darwinStatus['engines'] as {
      id: string;
      label: string;
      devices: string[];
      supported: boolean;
      unsupportedReason?: string;
    }[];
    assert.deepEqual(
      darwinEngines.map(({ id }) => id),
      ['strands-decider', 'fastflowlm', 'llama-vulkan', 'openai-compatible', 'lmstudio'],
    );
    const darwinFlm = darwinEngines.find(({ id }) => id === 'fastflowlm');
    assert.ok(darwinFlm);
    assert.equal(darwinFlm.supported, false);
    assert.equal(darwinFlm.unsupportedReason, 'FastFlowLM is supported only on Linux');
    assert.equal(darwinFlm.label, 'FastFlowLM (AMD NPU)');
    assert.deepEqual(darwinFlm.devices, []);
    const darwinStrands = darwinEngines.find(({ id }) => id === 'strands-decider');
    assert.ok(darwinStrands);
    assert.equal(darwinStrands.label, 'Strands Decider');
    assert.deepEqual(darwinStrands.devices, ['auto', 'cpu', 'mlx', 'mps']);
    assert.equal(darwinEngines.find(({ id }) => id === 'openai-compatible')?.supported, true);

    const linuxStatus = await setup({ host: LINUX_HOST }).control.status();
    const linuxEngines = linuxStatus['engines'] as {
      id: string;
      label: string;
      description: string;
      tag: string;
      calibrated: boolean;
      capabilities: { validate: boolean };
      devices: string[];
      supported: boolean;
    }[];
    const linuxFlm = linuxEngines.find(({ id }) => id === 'fastflowlm');
    assert.ok(linuxFlm);
    assert.equal(linuxFlm.supported, true);
    assert.equal(linuxFlm.label, 'FastFlowLM (AMD NPU)');
    assert.equal(
      linuxFlm.description,
      'Decision models on the AMD Ryzen AI (XDNA) NPU through FastFlowLM; Linux only',
    );
    assert.equal(linuxFlm.tag, 'NPU');
    assert.equal(linuxFlm.calibrated, true);
    assert.deepEqual(linuxFlm.capabilities, { validate: true });
    assert.deepEqual(linuxFlm.devices, []);
    const linuxStrands = linuxEngines.find(({ id }) => id === 'strands-decider');
    assert.ok(linuxStrands);
    assert.equal(linuxStrands.label, 'Strands Decider');
    assert.equal(
      linuxStrands.description,
      'Strands Decider checkpoints on PyTorch: NVIDIA (CUDA) or AMD (ROCm) GPU, Apple MLX or MPS, or CPU',
    );
    assert.equal(linuxStrands.tag, 'PyTorch');
    assert.equal(linuxStrands.calibrated, true);
    assert.deepEqual(linuxStrands.capabilities, { validate: false });
    assert.deepEqual(linuxStrands.devices, ['auto', 'cpu', 'cuda']);

    const configuredOpenAI = await setup({
      host: LINUX_HOST,
      engines: { 'openai-compatible': { url: 'http://127.0.0.1:1/v1', model: 'test-model' } },
    }).control.status();
    const openAI = (configuredOpenAI['engines'] as typeof linuxEngines).find(
      ({ id }) => id === 'openai-compatible',
    );
    assert.ok(openAI);
    assert.equal(
      openAI.description,
      'Scores options from the logprobs of an OpenAI-compatible server you run; not calibrated',
    );
    assert.equal(openAI.tag, 'LLM');
    assert.equal(openAI.calibrated, false);
    assert.deepEqual(openAI.capabilities, { validate: false });
  });

  it('dispatches validation using the selected engine descriptor', async () => {
    const { control } = setup();
    const result = await control.validate('fastflowlm');
    assert.equal(result.ok, true);
    assert.deepEqual(result.lines, ['FLM v1.0.12']);

    assert.throws(
      () => control.validate('strands-decider'),
      /strands-decider does not support validation/,
    );
    assert.throws(
      () => control.validate('unknown-engine'),
      /unknown-engine does not support validation/,
    );
  });

  it('validates path updates and refuses them on a remote gateway', async () => {
    const { control, paths } = setup();
    await assert.rejects(control.setPath('tools.flm', 'relative/flm'), /absolute path/);
    await assert.rejects(control.setPath('tools.flm', '/bin/sh'), /named flm/);
    const flm = fakeFlm(paths);
    const entry = await control.setPath('tools.flm', flm);
    assert.equal(entry.source, 'config');
    assert.equal(entry.ok, true);
    assert.equal((await control.setPath('tools.flm', null)).source, 'path');
    const remote = new EngineControl({
      store: new MemoryConfigStore(parseConfig({})),
      paths,
      pathsEditable: false,
      create: (c) => new ModelEngine(c),
    });
    await assert.rejects(remote.setPath('tools.flm', flm), /loopback/);
  });

  it('refuses downloads of unknown or mismatched models', () => {
    const { control } = setup();
    assert.throws(() => control.download('fastflowlm', E2B), /unknown fastflowlm model/);
    assert.throws(() => control.download('strands-decider', '../etc'), /unknown/);
  });

  it('removes downloaded models but refuses unknown, unsupported and active ones', async () => {
    const { control, paths } = setup();
    await assert.rejects(control.removeModel('fastflowlm', E2B), /unknown fastflowlm model/);
    await assert.rejects(control.removeModel('strands-decider', '../etc'), /unknown/);
    const active = control.engine.model;
    await assert.rejects(control.removeModel('strands-decider', active), /active model/);
    const repo = join(
      paths.data,
      'hf',
      'models--StrandsAgents--strands-decider-E2B-gemma4-v1-2610',
    );
    mkdirSync(repo, { recursive: true });
    await control.removeModel('strands-decider', E2B);
    assert.equal(existsSync(repo), false);
  });
});

describe('request parsing', () => {
  it('parses selections', () => {
    assert.deepEqual(parseSelection({ model: 'm' }), { model: 'm' });
    assert.deepEqual(parseSelection({ engine: 'fastflowlm', model: 'd3:nano' }), {
      engine: 'fastflowlm',
      model: 'd3:nano',
    });
    assert.throws(() => parseSelection({ model: 'm', device: 'gpu' }), EngineSwitchError);
    assert.throws(
      () => parseSelection({ model: 'm', engine: 'systemone-remote' }),
      EngineSwitchError,
    );
    assert.throws(() => parseSelection({}), EngineSwitchError);
  });

  it('parses lifecycle, mode and path updates', () => {
    assert.deepEqual(parseLifecycle({ lifecycle: 'lazy' }), {
      lifecycle: 'lazy',
      idleUnloadMinutes: 15,
    });
    assert.throws(() => parseLifecycle({ lifecycle: 'lazy', idleUnloadMinutes: 0 }), /1\.\.1440/);
    assert.throws(() => parseLifecycle({ lifecycle: 'sometimes' }), EngineSwitchError);
    assert.equal(parseMode({ mode: 'act' }), 'act');
    assert.throws(() => parseMode({ mode: 'yolo' }), EngineSwitchError);
    assert.deepEqual(parseThresholds({ thresholds: { 'verdict.allow': 0.9, 'a.b': null } }), {
      'verdict.allow': 0.9,
      'a.b': null,
    });
    for (const thresholds of [
      undefined,
      [],
      {},
      { 'a.b': 1.5 },
      { 'a.b': '0.5' },
      { 'a.b': -0 - 1 },
    ]) {
      assert.throws(() => parseThresholds({ thresholds }), EngineSwitchError);
    }
    assert.deepEqual(parsePathUpdate({ key: 'tools.flm', value: null }), {
      key: 'tools.flm',
      value: null,
    });
    assert.throws(
      () => parsePathUpdate({ key: 'tools.bash', value: '/bin/bash' }),
      EngineSwitchError,
    );
  });
});

describe('control routes', () => {
  it('accepts the bearer in token mode and still requires it for control routes', async () => {
    const { control, paths } = setup();
    const bearer = 'remote-bearer';
    const gw = await startGateway({
      config: testConfig(),
      paths,
      engineControl: control,
      env: { LOCAL_DECIDER_TOKEN: bearer },
    });
    try {
      assert.equal(
        (await fetch(`${gw.url}/v1/config`, { headers: { authorization: `Bearer ${bearer}` } }))
          .status,
        200,
      );
      assert.equal(
        (await fetch(`${gw.url}/v1/config`, { headers: controlHeaders(paths) })).status,
        401,
      );
    } finally {
      await gw.close();
    }
  });

  it('serve config.yaml, preset mapping, resolved routes and the authoring prompt', async () => {
    const { control, paths } = setup();
    const gw = await startGateway({ config: testConfig(), paths, engineControl: control, env: {} });
    const post = (path: string, body: unknown): Promise<Response> =>
      fetch(`${gw.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...controlHeaders(paths) },
        body: JSON.stringify(body),
      });
    try {
      const mapped = await post('/v1/routing/presets', {
        harness: 'claude-code',
        preset: 'deep',
        model: 'opus',
      });
      assert.deepEqual(await mapped.json(), {
        harness: 'claude-code',
        presets: { deep: { model: 'opus' } },
      });
      assert.equal(
        (await post('/v1/routing/presets', { harness: 'x', preset: 'deep', model: 'a' })).status,
        400,
      );
      const profiled = await post('/v1/routing/presets', {
        harness: 'paseo',
        preset: 'fast',
        profile: 'implementer-luna',
        thinking: 'xhigh',
      });
      assert.deepEqual(((await profiled.json()) as { presets: unknown }).presets, {
        fast: { profile: 'implementer-luna', thinking: 'xhigh' },
      });
      await post('/v1/routing/presets', { harness: 'paseo', preset: 'fast' });
      const both = await post('/v1/routing/presets', {
        harness: 'orca',
        preset: 'fast',
        model: 'claude/haiku',
        models: ['codex/gpt-6.1-mini'],
        thinking: 'low',
      });
      assert.deepEqual(((await both.json()) as { presets: unknown }).presets, {
        fast: { model: 'claude/haiku', models: ['codex/gpt-6.1-mini'], thinking: 'low' },
      });
      const modelsOnly = await post('/v1/routing/presets', {
        harness: 'orca',
        preset: 'deep',
        models: ['codex/gpt-6.1-sol'],
      });
      assert.deepEqual(
        ((await modelsOnly.json()) as { presets: Record<string, unknown> }).presets['deep'],
        {
          models: ['codex/gpt-6.1-sol'],
        },
      );
      for (const models of [
        ['a/b'].concat(Array(8).fill('c/d')),
        [''],
        ['x'.repeat(301)],
        'a/b',
        [1],
      ]) {
        assert.equal(
          (await post('/v1/routing/presets', { harness: 'orca', preset: 'bad', models })).status,
          400,
        );
      }
      const refused = await post('/v1/routing/presets', {
        harness: 'paseo',
        preset: 'fast',
        model: 'a/b',
        models: ['c/d'],
      });
      assert.equal(refused.status, 400);
      assert.match(JSON.stringify(await refused.json()), /Orca only/);
      assert.deepEqual(
        (control.settings.routing.presets as Record<string, unknown>)['paseo'],
        undefined,
      );
      await post('/v1/routing/presets', { harness: 'orca', preset: 'deep', models: [] });
      await post('/v1/routing/presets', { harness: 'orca', preset: 'fast', models: null });
      assert.deepEqual(control.settings.routing.presets, {
        'claude-code': { deep: { model: 'opus' } },
      });
      assert.equal(
        (
          await post('/v1/routing/presets', {
            harness: 'paseo',
            preset: 'fast',
            thinking: 'x'.repeat(101),
            model: 'a/b',
          })
        ).status,
        400,
      );
      const described = (await (
        await fetch(`${gw.url}/v1/config`, { headers: controlHeaders(paths) })
      ).json()) as {
        policyDir: string;
        config: { routing: { presets: Record<string, unknown> } };
      };
      assert.equal(described.policyDir, join(paths.config, 'policies'));
      assert.deepEqual(described.config.routing.presets, {
        'claude-code': { deep: { model: 'opus' } },
      });
      await post('/v1/routing/presets', { harness: 'claude-code', preset: 'deep', model: null });
      assert.deepEqual(control.settings.routing.presets, {});

      const prompt = (await (
        await fetch(`${gw.url}/v1/policies/routing/prompt`, { headers: controlHeaders(paths) })
      ).json()) as {
        prompt: string;
        cwd: string;
      };
      assert.equal(prompt.cwd, paths.config);
      assert.match(prompt.prompt, /variantOf: routing/);
      assert.equal(
        (await fetch(`${gw.url}/v1/policies/permission/prompt`, { headers: controlHeaders(paths) }))
          .status,
        400,
      );
      assert.deepEqual(await (await post('/v1/config/reload', {})).json(), {
        changed: false,
        notes: [],
      });
      assert.equal((await post('/v1/policies/reload', {})).status, 200);
    } finally {
      await gw.close();
    }
  });

  it('answer 409 when the engine cannot switch', async () => {
    const paths = tempPaths();
    const gw = await startGateway({
      config: testConfig(),
      paths,
      engine: new FakeEngine(),
      env: {},
    });
    try {
      for (const path of ['/v1/engine', '/v1/engine/load', '/v1/policies/permission/mode']) {
        const res = await fetch(`${gw.url}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...controlHeaders(paths) },
          body: JSON.stringify({ model: E2B, mode: 'act' }),
        });
        assert.equal(res.status, 409, path);
      }
    } finally {
      await gw.close();
    }
  });

  it('serve engines status, switching, lifecycle and policy modes', async () => {
    const npuCapabilities: HostCapabilities = {
      ...NO_CAPABILITIES,
      npu: { status: 'available', evidence: 'accel0: amdxdna' },
    };
    const { control, paths } = setup({
      host: LINUX_HOST,
      capabilities: () => Promise.resolve(npuCapabilities),
    });
    const gw = await startGateway({ config: testConfig(), paths, engineControl: control, env: {} });
    const post = (path: string, body: unknown): Promise<Response> =>
      fetch(`${gw.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...controlHeaders(paths) },
        body: JSON.stringify(body),
      });
    try {
      const status = (await (
        await fetch(`${gw.url}/v1/engines`, { headers: controlHeaders(paths) })
      ).json()) as Record<string, unknown>;
      assert.ok(Array.isArray(status['models']));
      assert.equal(
        (await post('/v1/engine', { engine: 'fastflowlm', model: 'd3:nano' })).status,
        200,
      );
      const automatic = await post('/v1/engine/mode', {
        mode: 'auto',
        family: 'vllm-sr/d3-mini',
      });
      assert.equal(automatic.status, 200);
      assert.deepEqual(await automatic.json(), { mode: 'auto' });
      const manualFamily = await post('/v1/engine/mode', {
        mode: 'manual',
        family: 'vllm-sr/d3-mini',
      });
      assert.equal(manualFamily.status, 400);
      assert.deepEqual(await manualFamily.json(), {
        error: 'family applies to automatic mode only',
      });
      const unknownFamily = await post('/v1/engine/mode', {
        mode: 'auto',
        family: 'unknown-family',
      });
      assert.equal(unknownFamily.status, 400);
      assert.deepEqual(await unknownFamily.json(), {
        error: 'unknown model family "unknown-family"',
      });
      assert.equal(
        (await post('/v1/engine/lifecycle', { lifecycle: 'lazy', idleUnloadMinutes: 5 })).status,
        200,
      );
      assert.equal((await post('/v1/policies/permission/mode', { mode: 'act' })).status, 200);
      assert.equal((await post('/v1/policies/nope/mode', { mode: 'act' })).status, 400);
      const thresholds = await post('/v1/policies/permission/thresholds', {
        thresholds: { 'verdict.allow': 0.9 },
      });
      assert.equal(thresholds.status, 200);
      const body = (await thresholds.json()) as { thresholds: { key: string; value: number }[] };
      assert.equal(body.thresholds[0]?.value, 0.9);
      for (const bad of [
        { 'verdict.nope': 0.5 },
        { 'verdict.allow': 2 },
        { 'verdict.allow': 0.3 },
        {},
      ]) {
        const res = await post('/v1/policies/permission/thresholds', { thresholds: bad });
        assert.equal(res.status, 400, JSON.stringify(bad));
      }
      const listed = (await (await fetch(`${gw.url}/v1/policies`)).json()) as {
        id: string;
        thresholds: { key: string; default: number; value: number }[];
      }[];
      const permission = listed.find((p) => p.id === 'permission');
      assert.deepEqual(permission?.thresholds[0], {
        key: 'verdict.allow',
        question: 'verdict',
        answer: 'allow',
        action: 'allow',
        kind: 'minProbability',
        default: 0.85,
        value: 0.9,
        floor: 0.8,
      });
      assert.equal(
        (await post('/v1/models/download', { engine: 'fastflowlm', model: 'nope' })).status,
        400,
      );
      assert.equal(
        (await post('/v1/models/remove', { engine: 'fastflowlm', model: 'nope' })).status,
        400,
      );
      assert.equal((await post('/v1/engine/unload', {})).status, 200);
      const health = (await (await fetch(`${gw.url}/health`)).json()) as Record<string, unknown>;
      assert.equal(health['engine'], 'fastflowlm');
    } finally {
      await gw.close();
    }
  });
});

describe('OpenAI-like persisted selection', () => {
  it('keeps a discovered model chosen earlier, and labels models with format and runtime', async () => {
    const paths = tempPaths();
    const store = new MemoryConfigStore(
      parseConfig({
        engine: { type: 'lmstudio', model: 'configured' },
        selection: { engine: 'lmstudio', model: 'discovered-only' },
      }),
    );
    const control = new EngineControl({
      store,
      paths,
      env: { PATH: '' },
      capabilities: stubCapabilities,
      totalMemory: 1e12,
      installed: async () => new Map(),
      create: (c) => new ModelEngine(c),
      fetch: () =>
        Promise.resolve(
          Response.json({
            data: [
              { id: 'discovered-only', type: 'llm', state: 'loaded', compatibility_type: 'mlx' },
            ],
          }),
        ),
    });
    assert.equal(control.current()?.model, 'discovered-only');
    await control.status();
    await control.refreshDiscovery();
    const status = (await control.status()) as { models: { id: string; label: string }[] };
    assert.equal(
      status.models.find((m) => m.id === 'discovered-only')?.label,
      'discovered-only (MLX)',
    );
  });
});

describe('EngineControl recommendation', () => {
  const NPU_CAPS: HostCapabilities = {
    ...NO_CAPABILITIES,
    npu: { status: 'available', evidence: 'accel0: amdxdna' },
  };

  it('shows unknown-based output first, then the probed recommendation', async () => {
    const { control } = setup({
      host: LINUX_HOST,
      capabilities: () => Promise.resolve(NPU_CAPS),
    });
    // Before the probe answers nothing is confirmed, and the CPU is not recommended.
    assert.equal(recommendationOf(await control.status()), undefined);
    await settleEventLoop();
    assert.equal(recommendationOf(await control.status()), 'fastflowlm');
  });

  it('discards a probe result that finishes after a retool', async () => {
    const probe = deferred<HostCapabilities>();
    let calls = 0;
    const { control } = setup({
      host: LINUX_HOST,
      capabilities: () => {
        calls += 1;
        return calls === 1 ? probe.promise : Promise.resolve(NO_CAPABILITIES);
      },
    });
    await control.status();
    await control.setPath('tools.uv', null);
    probe.resolve(NPU_CAPS);
    await settleEventLoop();
    // The stale NPU answer is dropped; the re-probe finds no accelerator, so nothing is recommended.
    assert.equal(recommendationOf(await control.status()), undefined);
    await settleEventLoop();
    assert.equal(calls, 2);
    assert.equal(recommendationOf(await control.status()), undefined);
  });
});

describe('EngineControl benchmark status', () => {
  it('adds family, format and cached measurements to catalogue models', async () => {
    const benchmarks = new MemoryBenchmarkStore();
    const record: BenchmarkRecord = {
      jobId: 'bench-1',
      engine: 'llama-vulkan',
      model: 'd3-mini-q4_k_m',
      device: null,
      family: 'vllm-sr/d3-mini',
      quant: 'Q4_K_M',
      status: 'ok',
      error: null,
      measuredAt: '2026-11-12T10:04:11.000Z',
      benchVersion: BENCH_VERSION,
      gatewayVersion: '2.0.0',
      runtime: null,
      modelStamp: 'sha256:fixture',
      fingerprint: '0123456789abcdef',
      backend: 'Vulkan',
      resolvedDevice: null,
      runs: 2,
      loadMs: 10,
      sizes: [
        {
          targetTokens: 1024,
          inputTokens: 1000,
          p50Ms: 460,
          p95Ms: 529,
          answer: 'done',
          error: null,
        },
      ],
    };
    benchmarks.append(record);
    const { control } = setup({ benchmarkStore: benchmarks });
    const status = await control.status();
    const models = status['models'] as {
      id: string;
      engine: string;
      family: { id: string; label: string } | null;
      format: { short: string; label: string } | null;
      measured: { runs: number; provisional: boolean; freshness: string }[];
    }[];
    const model = models.find(
      (entry) => entry.id === record.model && entry.engine === record.engine,
    );
    assert.deepEqual(model?.family, { id: record.family, label: 'd3 mini' });
    assert.deepEqual(model?.format, { short: 'Q4_K_M', label: '4-bit (Q4_K_M)' });
    assert.deepEqual(model?.measured[0], {
      device: null,
      typical: { p50Ms: 460, p95Ms: 529 },
      long: null,
      sizes: [{ targetTokens: 1024, inputTokens: 1000, p50Ms: 460, p95Ms: 529 }],
      runs: 2,
      provisional: true,
      measuredAt: record.measuredAt,
      freshness: 'unknown',
      staleReason: null,
      failed: null,
    });
    const engines = status['engines'] as { id: string; version: string | null }[];
    assert.equal('version' in (engines.find((entry) => entry.id === 'llama-vulkan') ?? {}), true);
    const active = status['active'] as { preferredFamily: string | null };
    assert.equal(typeof active.preferredFamily, 'string');
  });
});

describe('policy selection keys', () => {
  const override = { engine: 'llama-vulkan', model: 'd3-lite-q8_0' };

  it('policiesKey ignores a selection but not other policy settings', () => {
    const plain = parseConfig({ policies: { 'command-risk': { mode: 'act' } } });
    const chosen = parseConfig({
      policies: { 'command-risk': { mode: 'act', selection: override } },
    });
    const other = parseConfig({ policies: { 'command-risk': { mode: 'shadow' } } });
    assert.equal(policiesKey(plain), policiesKey(chosen));
    assert.notEqual(policiesKey(plain), policiesKey(other));
  });

  it('policySelectionsKey changes on a selection or mode change, not on key order', () => {
    const base = parseConfig({ policies: { b: { mode: 'act' }, a: { selection: override } } });
    const reordered = parseConfig({ policies: { a: { selection: override }, b: { mode: 'act' } } });
    const model = parseConfig({
      policies: { b: { mode: 'act' }, a: { selection: { ...override, model: 'x' } } },
    });
    const mode = parseConfig({ policies: { b: { mode: 'off' }, a: { selection: override } } });
    assert.equal(policySelectionsKey(base), policySelectionsKey(reordered));
    assert.notEqual(policySelectionsKey(base), policySelectionsKey(model));
    assert.notEqual(policySelectionsKey(base), policySelectionsKey(mode));
  });
});

/** Lets the lane transition queued by `bind` or a trigger finish, and the starts it began. */
async function settled(control: EngineControl): Promise<void> {
  await control.idle();
  await settleEventLoop();
  await control.idle();
}

/** Counts lane plans, running the real planner. */
function countPlans(t: TestContext): Mock<typeof PolicyEngines.plan> {
  return t.mock.method(PolicyEngines, 'plan');
}

/** One benchmark job over everything installed, at one size and one run. */
function startJob(control: EngineControl): ReturnType<EngineControl['benchmark']['start']> {
  return control.benchmark.start(
    parseBenchmarkRequest({ scope: 'installed', sizes: [256], runs: 1 }),
  );
}

describe('policy lanes', () => {
  const OVERRIDE = { engine: 'llama-vulkan', model: 'd3-lite-q8_0' };
  const HOBSON = 'StrandsAgents/strands-decider-2B-hobson-v21';
  const TWOB_MODEL = 'StrandsAgents/strands-decider-2B-qwen3.5-v1-2610';

  /** A 2B default model on the CPU (8 GB) and command-risk on a 2 GB model of its own: 20 GB budget. */
  function laneSetup(
    extra: SetupOptions = {},
    mode = 'act',
  ): Setup & { readonly events: string[] } {
    const events: string[] = [];
    const made = setup({
      engine: { device: 'cpu' },
      llamaServer: true,
      totalMemory: 25e9,
      eager: true,
      policies: { 'command-risk': { mode, selection: OVERRIDE } },
      events,
      ...extra,
    });
    return { ...made, events };
  }

  const laneEngines = (created: ModelEngine[]): ModelEngine[] =>
    created.filter((engine) => engine.model === OVERRIDE.model);

  it('stops an override that no longer fits before the new default model starts', async () => {
    const { control, decider, created, events } = laneSetup();
    await settled(control);
    assert.equal(decider.engineOf('command-risk')?.source, 'policy');
    assert.deepEqual(events, [`start:${OVERRIDE.model}`]);
    events.length = 0;

    await control.select({ engine: 'strands-decider', model: E2B, device: 'cpu' });
    await settled(control);

    const stop = events.indexOf(`stop:${OVERRIDE.model}`);
    const start = events.indexOf(`start:${E2B}`);
    assert.ok(stop >= 0 && start >= 0, `events: ${events.join(', ')}`);
    assert.ok(
      stop < start,
      `the lane must stop before the new default starts: ${events.join(', ')}`,
    );
    assert.equal(laneEngines(created).length, 1, 'the lane is not rebuilt');
    const served = decider.engineOf('command-risk');
    assert.equal(served?.source, 'fallback');
    assert.equal(served?.reason, 'does not fit with the default model');
  });

  it('keeps an override that still fits when the default model changes', async () => {
    const { control, decider, created, events } = laneSetup();
    await settled(control);
    events.length = 0;

    await control.select({ engine: 'strands-decider', model: HOBSON, device: 'cpu' });
    await settled(control);

    assert.deepEqual(
      events.filter((event) => event.endsWith(OVERRIDE.model)),
      [],
    );
    const [lane] = laneEngines(created);
    assert.equal(laneEngines(created).length, 1);
    assert.equal(lane?.stopped, 0);
    assert.equal(decider.engineOf('command-risk')?.source, 'policy');
    assert.ok(events.includes(`start:${HOBSON}`));
  });

  it('reconciles a hot-reloaded selection without reloading the policy files', async () => {
    const paths = tempPaths();
    mkdirSync(paths.config, { recursive: true });
    const file = join(paths.config, 'config.yaml');
    writeFileSync(file, stringify({ policies: { 'command-risk': { mode: 'act' } } }));
    const { control, decider, created } = setup({ paths, persist: true, llamaServer: true });
    await settled(control);
    const loaded = decider.policies.get('command-risk')?.policy;
    assert.ok(loaded);
    assert.equal(decider.engineOf('command-risk')?.source, 'default');

    writeFileSync(
      file,
      stringify({ policies: { 'command-risk': { mode: 'act', selection: OVERRIDE } } }),
    );
    assert.deepEqual(await control.reloadConfig(), { changed: true, notes: [] });

    assert.equal(decider.policies.get('command-risk')?.policy, loaded);
    assert.equal(decider.engineOf('command-risk')?.source, 'policy');
    assert.equal(decider.engineOf('command-risk')?.model, OVERRIDE.model);
    assert.equal(laneEngines(created).length, 1);

    writeFileSync(file, stringify({ policies: { 'command-risk': { mode: 'act' } } }));
    await control.reloadConfig();
    await settled(control);
    assert.equal(decider.engineOf('command-risk')?.source, 'default');
    assert.equal(laneEngines(created)[0]?.stopped, 1, 'the dropped lane is stopped');
  });

  it('does not touch the default engine when a lane fails', async () => {
    const { control, decider, created } = laneSetup();
    await settled(control);
    const primary = control.engine;
    const [lane] = laneEngines(created);
    assert.ok(lane);
    lane.broken = true;
    await settled(control);
    assert.equal(control.engine, primary);
    assert.equal(decider.engine, primary);
    assert.equal(control.current()?.model, TWOB_MODEL);
    const active = (await control.status())['active'] as { fallback?: unknown };
    assert.equal(active.fallback, undefined);
  });

  it('rebuilds a failed lane when lanes are reconciled again', async () => {
    const { control, created, events } = laneSetup();
    await settled(control);
    const [lane] = laneEngines(created);
    assert.ok(lane);
    lane.broken = true;
    control.setPolicyMode('command-risk', 'act');
    await settled(control);
    assert.equal(laneEngines(created).length, 2);
    assert.equal(lane.stopped, 1);
    assert.equal(events.filter((event) => event === `start:${OVERRIDE.model}`).length, 2);
  });

  it('refuses to remove a model a policy uses', async () => {
    const { control, decider } = laneSetup();
    await settled(control);
    await assert.rejects(
      control.removeModel('llama-vulkan', 'd3-lite-q8_0'),
      (error: unknown) =>
        error instanceof Error &&
        'status' in error &&
        error.status === 409 &&
        /in use by command-risk; clear it first/.test(error.message),
    );
    assert.equal(decider.engineOf('command-risk')?.source, 'policy');
  });

  it('retires an eager lane when its policy goes off and starts one again on act', async () => {
    const { control, decider, created, events } = laneSetup();
    await settled(control);
    assert.equal(laneEngines(created).length, 1);

    control.setPolicyMode('command-risk', 'off');
    await settled(control);
    assert.equal(laneEngines(created)[0]?.stopped, 1);
    assert.ok(events.includes(`stop:${OVERRIDE.model}`));

    control.setPolicyMode('command-risk', 'act');
    await settled(control);
    const lanes = laneEngines(created);
    assert.equal(lanes.length, 2);
    assert.equal(lanes[1]?.started, 1);
    assert.equal(decider.engineOf('command-risk')?.source, 'policy');
  });

  it('leaves the lanes and routes alone when the plan fails without a change of default model', async (t) => {
    const { control, decider, created } = laneSetup();
    await settled(control);
    const warn = t.mock.method(console, 'warn', () => undefined);
    t.mock.method(PolicyEngines, 'plan', async () => {
      throw new Error('plan exploded');
    });

    control.setPolicyMode('command-risk', 'act');
    await settled(control);

    const [lane] = laneEngines(created);
    assert.equal(laneEngines(created).length, 1);
    assert.equal(lane?.stopped, 0);
    assert.equal(decider.engineOf('command-risk')?.source, 'policy');
    assert.ok(warn.mock.calls.some((call) => /plan exploded/.test(String(call.arguments[0]))));
  });

  it('answers every override as its fallback says when the plan fails during a switch', async (t) => {
    const { control, decider, created } = laneSetup({
      policies: {
        'command-risk': { mode: 'act', selection: OVERRIDE },
        'permission': { mode: 'act', selection: { ...OVERRIDE, fallback: 'open' } },
      },
    });
    await settled(control);
    t.mock.method(console, 'warn', () => undefined);
    t.mock.method(PolicyEngines, 'plan', async () => {
      throw new Error('plan exploded');
    });

    await control.select({ engine: 'strands-decider', model: HOBSON, device: 'cpu' });
    await settled(control);

    assert.equal(laneEngines(created)[0]?.stopped, 1, 'no lane survives an unplanned switch');
    const risk = decider.engineOf('command-risk');
    assert.equal(risk?.source, 'fallback');
    assert.match(risk?.reason ?? '', /plan exploded/);
    const permission = decider.engineOf('permission');
    assert.equal(permission?.source, 'unavailable');
    assert.match(permission?.reason ?? '', /plan exploded/);
  });

  it('still stops a lane engine whose retirement through the decider failed', async (t) => {
    const { control, decider, created } = laneSetup();
    await settled(control);
    const warn = t.mock.method(console, 'warn', () => undefined);
    t.mock.method(decider, 'retireLane', async () => {
      throw new Error('retire exploded');
    });
    const [lane] = laneEngines(created);
    assert.ok(lane);

    control.setPolicyMode('command-risk', 'off');
    await settled(control);

    assert.equal(lane.stopped, 1);
    assert.ok(warn.mock.calls.some((call) => /retire exploded/.test(String(call.arguments[0]))));
  });

  it('unloads the default model and every lane', async () => {
    const { control, created } = laneSetup();
    await settled(control);
    const [lane] = laneEngines(created);
    assert.ok(lane);
    const before = { lane: lane.stopped, primary: created[0]?.stopped ?? 0 };
    await control.unload();
    assert.equal(lane.stopped, before.lane + 1);
    assert.equal(created[0]?.stopped, before.primary + 1);
  });

  it('stops every lane when the gateway closes', async () => {
    const { control, paths, created } = laneSetup({ bind: false });
    const gw = await startGateway({ config: testConfig(), paths, engineControl: control, env: {} });
    await settled(control);
    const [lane] = laneEngines(created);
    assert.ok(lane);
    assert.equal(lane.started, 1);
    await gw.close();
    assert.equal(lane.stopped >= 1, true);
    assert.equal((created[0]?.stopped ?? 0) >= 1, true, 'the default engine stops too');
  });

  describe('during a benchmark lease', () => {
    const SWAP = { engine: 'strands-decider', model: E2B, device: 'cpu' } as const;
    const JOB_CAPABILITIES: HostCapabilities = {
      ...NO_CAPABILITIES,
      vulkan: { status: 'available', evidence: 'Vulkan0: lease test' },
    };

    /** A lane setup whose only benchmarkable model is the override's own, so the job has one target. */
    function jobSetup(extra: SetupOptions = {}): Setup & { readonly events: string[] } {
      return laneSetup({
        host: LINUX_HOST,
        capabilities: () => Promise.resolve(JOB_CAPABILITIES),
        downloaded: (id) => id === OVERRIDE.model,
        ...extra,
      });
    }

    it('retires every lane for the lease and plans once after the restore', async (t) => {
      const { control, decider, created } = laneSetup();
      await settled(control);
      const [lane] = laneEngines(created);
      assert.ok(lane);
      const plan = countPlans(t);

      const lease = control.beginBenchmark();
      await settled(control);
      assert.equal(lane.stopped, 1, 'the lane stops before the benchmark loads anything');
      const suspended = decider.engineOf('command-risk');
      assert.equal(suspended?.source, 'fallback');
      assert.equal(suspended?.reason, 'benchmark running');
      await control.benchmarkSwap(lease, SWAP);
      control.setPolicyMode('command-risk', 'act');
      await settled(control);
      assert.equal(plan.mock.callCount(), 0, 'nothing plans lanes during the lease');
      assert.equal(laneEngines(created).length, 1);

      assert.deepEqual(await control.endBenchmark(lease, { restore: true }), {
        ok: true,
        error: null,
      });
      await settled(control);
      assert.equal(plan.mock.callCount(), 1);
      assert.equal(control.current()?.model, TWOB_MODEL);
      assert.equal(decider.engineOf('command-risk')?.source, 'policy');
      assert.equal(laneEngines(created).length, 2, 'the lane is rebuilt once');
    });

    it('plans once when the benchmark never changed the default model', async (t) => {
      const { control, decider, created } = laneSetup();
      await settled(control);
      const plan = countPlans(t);

      const lease = control.beginBenchmark();
      await settled(control);
      assert.deepEqual(await control.endBenchmark(lease, { restore: true }), {
        ok: true,
        error: null,
      });
      await settled(control);
      assert.equal(plan.mock.callCount(), 1);
      assert.equal(decider.engineOf('command-risk')?.source, 'policy');
      assert.equal(laneEngines(created).length, 2);
    });

    it('plans once after an automatic restore', async (t) => {
      const { control, decider } = laneSetup({
        selection: { mode: 'auto' },
        capabilities: async () => GPU_CAPABILITIES,
      });
      await settled(control);
      const plan = countPlans(t);

      const lease = control.beginBenchmark();
      await settled(control);
      await control.benchmarkSwap(lease, SWAP);
      await control.endBenchmark(lease, { restore: true });
      await settled(control);
      assert.equal(plan.mock.callCount(), 1);
      assert.equal(decider.engineOf('command-risk')?.source, 'policy');
    });

    it('plans once after a benchmark job whose target failed', async (t) => {
      const { control, decider, created } = jobSetup({ failing: { on: false, ready: true } });
      await settled(control);
      const plan = countPlans(t);
      const [lane] = laneEngines(created);
      assert.ok(lane);

      await startJob(control);
      await control.benchmark.settled();
      await settled(control);

      const view = await control.benchmark.view();
      assert.equal(view.restoredOk, true);
      assert.equal(view.failed, 1, 'the fake engine cannot answer');
      assert.equal(lane.stopped >= 1, true);
      assert.equal(plan.mock.callCount(), 1);
      assert.equal(control.current()?.model, TWOB_MODEL);
      assert.equal(decider.engineOf('command-risk')?.source, 'policy');
    });

    it('plans once after a cancelled benchmark job', async (t) => {
      const gate = deferred<void>();
      const flags: Flags = { on: false, ready: true, answers: true, gate: gate.promise };
      const { control, decider } = jobSetup({ failing: flags });
      await settled(control);
      const plan = countPlans(t);

      await startJob(control);
      await untilMeasuring(control);
      assert.equal(decider.engineOf('command-risk')?.source, 'fallback');
      control.benchmark.cancel('user');
      gate.resolve();
      await control.benchmark.settled();
      await settled(control);

      assert.equal((await control.benchmark.view()).state, 'cancelled');
      assert.equal(plan.mock.callCount(), 1);
      assert.equal(control.current()?.model, TWOB_MODEL);
      assert.equal(decider.engineOf('command-risk')?.source, 'policy');
    });

    it('lets the change that preempts the lease plan the lanes, once', async (t) => {
      const { control, decider, created } = laneSetup();
      await settled(control);
      const plan = countPlans(t);

      const lease = control.beginBenchmark();
      await settled(control);
      await control.benchmarkSwap(lease, SWAP);
      const gate = deferred<void>();
      const runner = endingRunner(control, lease, gate.promise);

      const selecting = control.select({ engine: 'strands-decider', model: HOBSON, device: 'cpu' });
      await settleEventLoop();
      assert.equal(plan.mock.callCount(), 0, 'the lease has not ended yet');
      gate.resolve();
      await selecting;
      await runner;
      await settled(control);

      assert.equal(plan.mock.callCount(), 1);
      assert.equal(control.current()?.model, HOBSON);
      assert.equal(decider.engineOf('command-risk')?.source, 'policy');
      assert.equal(laneEngines(created).length, 2);
    });

    it('plans once for a preempting change that keeps the default model', async (t) => {
      const { control, decider } = laneSetup({ selection: { mode: 'auto' } });
      await settled(control);
      const plan = countPlans(t);
      // What the route says at the moment decisions are released.
      const atRelease: (string | undefined)[] = [];
      const hold = decider.hold.bind(decider);
      t.mock.method(decider, 'hold', (reason: string | null) => {
        if (reason === null) atRelease.push(decider.engineOf('command-risk')?.reason);
        hold(reason);
      });
      const lease = control.beginBenchmark();
      await settled(control);
      await control.benchmarkSwap(lease, control.current() ?? SWAP);
      const gate = deferred<void>();
      const runner = endingRunner(control, lease, gate.promise);

      const switching = control.setSelectionMode('auto');
      await settleEventLoop();
      gate.resolve();
      await switching;
      await runner;
      await settled(control);

      assert.equal(plan.mock.callCount(), 1);
      assert.equal(decider.engineOf('command-risk')?.source, 'policy');
      assert.deepEqual(atRelease, [undefined], 'released only after the lanes were planned');
    });

    it('plans once when the preempting change outlives the cap', async (t) => {
      const { control, decider } = laneSetup({ preemptCapMs: 30 });
      await settled(control);
      const plan = countPlans(t);
      const lease = control.beginBenchmark();
      await settled(control);
      await control.benchmarkSwap(lease, SWAP);

      await control.select({ engine: 'strands-decider', model: HOBSON, device: 'cpu' });
      await settled(control);

      assert.equal(plan.mock.callCount(), 1);
      assert.equal(decider.engineOf('command-risk')?.source, 'policy');
    });

    it('stops everything on shutdown during the lease and plans nothing', async (t) => {
      const { control, paths, created } = laneSetup({ bind: false });
      const gw = await startGateway({
        config: testConfig(),
        paths,
        engineControl: control,
        env: {},
      });
      await settled(control);
      const [lane] = laneEngines(created);
      assert.ok(lane);
      const plan = countPlans(t);

      const lease = control.beginBenchmark();
      await settled(control);
      assert.equal(lane.stopped, 1);
      await control.endBenchmark(lease, { restore: false });
      await gw.close();

      assert.equal(plan.mock.callCount(), 0);
      assert.equal(laneEngines(created).length, 1, 'no lane is built again');
      assert.equal((created[0]?.stopped ?? 0) >= 1, true, 'the default engine stops too');
    });

    it('defers a hot-reloaded selection during the lease and applies it once at the end', async (t) => {
      const paths = tempPaths();
      mkdirSync(paths.config, { recursive: true });
      const file = join(paths.config, 'config.yaml');
      writeFileSync(file, stringify({ policies: { 'command-risk': { mode: 'act' } } }));
      const { control, decider, created } = setup({ paths, persist: true, llamaServer: true });
      await settled(control);
      const plan = countPlans(t);

      const lease = control.beginBenchmark();
      await settled(control);
      writeFileSync(
        file,
        stringify({ policies: { 'command-risk': { mode: 'act', selection: OVERRIDE } } }),
      );
      assert.deepEqual(await control.reloadConfig(), { changed: true, notes: [] });
      await settled(control);
      assert.equal(plan.mock.callCount(), 0, 'the reconcile waits for the end of the lease');
      assert.equal(laneEngines(created).length, 0);
      assert.equal(lease.signal.aborted, false);

      await control.endBenchmark(lease, { restore: true });
      await settled(control);
      assert.equal(plan.mock.callCount(), 1);
      assert.equal(laneEngines(created).length, 1);
      assert.equal(decider.engineOf('command-risk')?.source, 'policy');
    });

    it('plans once with the latest config after two reloads during the lease', async (t) => {
      const paths = tempPaths();
      mkdirSync(paths.config, { recursive: true });
      const file = join(paths.config, 'config.yaml');
      writeFileSync(file, stringify({ policies: { 'command-risk': { mode: 'act' } } }));
      const { control, decider, created } = setup({ paths, persist: true, llamaServer: true });
      await settled(control);
      const plan = countPlans(t);
      const first = { engine: 'llama-vulkan', model: 'd3-mini-q8_0' };

      const lease = control.beginBenchmark();
      await settled(control);
      for (const selection of [first, OVERRIDE]) {
        writeFileSync(
          file,
          stringify({ policies: { 'command-risk': { mode: 'act', selection } } }),
        );
        await control.reloadConfig();
      }
      await settled(control);
      assert.equal(plan.mock.callCount(), 0);

      await control.endBenchmark(lease, { restore: true });
      await settled(control);
      assert.equal(plan.mock.callCount(), 1);
      assert.equal(decider.engineOf('command-risk')?.model, OVERRIDE.model);
      assert.equal(laneEngines(created).length, 1);
      assert.equal(created.filter((engine) => engine.model === first.model).length, 0);
    });

    it('applies a mode change made during the lease at the end', async (t) => {
      const { control, decider, created } = laneSetup();
      await settled(control);
      const plan = countPlans(t);

      const lease = control.beginBenchmark();
      await settled(control);
      control.setPolicyMode('command-risk', 'off');
      await settled(control);
      assert.equal(plan.mock.callCount(), 0);

      await control.endBenchmark(lease, { restore: true });
      await settled(control);
      assert.equal(plan.mock.callCount(), 1);
      assert.equal(decider.effectiveMode('command-risk'), 'off');
      assert.equal(laneEngines(created).length, 1, 'an off policy gets no lane back');
      assert.equal(decider.engineOf('command-risk')?.source, 'default');
    });

    it('answers by fallback, not "benchmark running", when the plan after the lease fails', async (t) => {
      const { control, decider } = laneSetup({
        policies: {
          'command-risk': { mode: 'act', selection: OVERRIDE },
          'permission': { mode: 'act', selection: { ...OVERRIDE, fallback: 'open' } },
        },
      });
      await settled(control);
      t.mock.method(console, 'warn', () => undefined);
      const lease = control.beginBenchmark();
      await settled(control);
      t.mock.method(PolicyEngines, 'plan', async () => {
        throw new Error('plan exploded');
      });

      await control.endBenchmark(lease, { restore: true });
      await settled(control);

      const risk = decider.engineOf('command-risk');
      assert.equal(risk?.source, 'fallback');
      assert.match(risk?.reason ?? '', /plan exploded/);
      const permission = decider.engineOf('permission');
      assert.equal(permission?.source, 'unavailable');
      assert.match(permission?.reason ?? '', /plan exploded/);
    });
  });
});

/** A 2B default model on the CPU (8 GB), 25 GB of memory (20 GB budget), no override yet. */
function selectionSetup(extra: SetupOptions = {}): Setup {
  return setup({
    engine: { device: 'cpu' },
    llamaServer: true,
    totalMemory: 25e9,
    eager: true,
    policies: { 'command-risk': { mode: 'act' }, 'permission': { mode: 'act' } },
    ...extra,
  });
}

const switchError =
  (code: number, pattern: RegExp) =>
  (error: unknown): boolean =>
    error instanceof EngineSwitchError && error.status === code && pattern.test(error.message);

function fitsSetup(primary: Record<string, unknown>): Setup {
  const paths = tempPaths();
  mkdirSync(join(paths.venvs, 'strands-decider', 'lib', 'python3.12', 'site-packages', 'mlx_lm'), {
    recursive: true,
  });
  return setup({ paths, host: DARWIN_HOST, totalMemory: 20e9, llamaServer: true, ...primary });
}
const rowOf = async (
  control: EngineControl,
  id: string,
): Promise<{ id: string; fits: boolean; memoryGb: number } | undefined> => {
  const models = (await control.status())['models'] as {
    id: string;
    fits: boolean;
    memoryGb: number;
  }[];
  return models.find((model) => model.id === id);
};

describe('policy selection over the control API', () => {
  const OWN = { engine: 'llama-vulkan', model: 'd3-lite-q8_0' } as const;
  const HOBSON = 'StrandsAgents/strands-decider-2B-hobson-v21';
  const HOBSON_V19 = 'StrandsAgents/strands-decider-2B-hobson-v19';

  it('reports a policy without its own model as default', async () => {
    const { control, decider } = selectionSetup();
    await settled(control);
    assert.deepEqual(control.policyChoice('command-risk'), { selection: null, status: 'default' });
    assert.deepEqual(control.policyModels(), []);
    assert.equal(decider.engineOf('command-risk')?.source, 'default');
  });

  it('sets a model: persists it, starts the lane and reports it active', async () => {
    const { control, decider, created } = selectionSetup();
    await settled(control);

    const choice = await control.setPolicySelection('command-risk', {
      ...OWN,
      fallback: 'default',
    });
    await settled(control);

    assert.equal(choice.status, 'active');
    assert.equal(choice.selection?.model, OWN.model);
    assert.equal(decider.engineOf('command-risk')?.source, 'policy');
    assert.equal(decider.engineOf('command-risk')?.model, OWN.model);
    assert.equal(control.settings.policies['command-risk']?.selection?.model, OWN.model);
    assert.equal(control.policyChoice('command-risk').status, 'active');
    assert.equal(created.filter((engine) => engine.model === OWN.model).length, 1);
    const [row] = control.policyModels();
    assert.equal(row?.id, 'command-risk');
    assert.equal(row?.status, 'active');
    assert.equal(row?.engine, 'llama-vulkan');
    assert.equal(row?.model, OWN.model);
    assert.ok(row !== undefined && row.label.length > 0);
    const listed = ((await control.status())['policies'] as { id: string; label: string }[]).map(
      (entry) => entry.id,
    );
    assert.deepEqual(listed, ['command-risk']);
  });

  it('clears the model: default again, the lane stopped, the selection gone', async () => {
    const { control, decider, created } = selectionSetup();
    await control.setPolicySelection('command-risk', { ...OWN, fallback: 'default' });
    await settled(control);

    const choice = await control.clearPolicySelection('command-risk');
    await settled(control);

    assert.deepEqual(choice, { selection: null, status: 'default' });
    assert.equal(decider.engineOf('command-risk')?.source, 'default');
    assert.equal(control.settings.policies['command-risk']?.selection, undefined);
    assert.equal(created.find((engine) => engine.model === OWN.model)?.stopped, 1);
    assert.deepEqual(control.policyModels(), []);
    // Clearing a policy that has none is fine.
    assert.deepEqual(await control.clearPolicySelection('permission'), {
      selection: null,
      status: 'default',
    });
  });

  it('answers an unknown policy with UnknownPolicyError', async () => {
    const { control } = selectionSetup();
    await settled(control);
    await assert.rejects(
      control.setPolicySelection('nope', { ...OWN, fallback: 'default' }),
      (error: unknown) =>
        error instanceof UnknownPolicyError && /unknown policy "nope"/.test(error.message),
    );
    await assert.rejects(control.clearPolicySelection('nope'), UnknownPolicyError);
  });

  it('refuses an unknown model with 400 and saves nothing', async () => {
    const { control } = selectionSetup();
    await settled(control);
    await assert.rejects(
      control.setPolicySelection('command-risk', {
        engine: 'llama-vulkan',
        model: 'x',
        fallback: 'default',
      }),
      switchError(400, /unknown llama-vulkan model "x"/),
    );
    assert.equal(control.settings.policies['command-risk']?.selection, undefined);
  });

  it('refuses a model that is not downloaded with 400 and saves nothing', async () => {
    const { control } = selectionSetup({ downloaded: (id) => id !== OWN.model });
    await settled(control);
    await assert.rejects(
      control.setPolicySelection('command-risk', { ...OWN, fallback: 'default' }),
      switchError(400, /d3-lite-q8_0 is not downloaded yet/),
    );
    assert.equal(control.settings.policies['command-risk']?.selection, undefined);
  });

  it('refuses a model that does not fit with the others loaded, saving nothing', async () => {
    const { control, decider } = selectionSetup({
      policies: {
        'command-risk': {
          mode: 'act',
          selection: { engine: 'strands-decider', model: HOBSON, device: 'cpu' },
        },
        'permission': { mode: 'act' },
      },
    });
    await settled(control);
    assert.equal(decider.engineOf('command-risk')?.source, 'policy');

    await assert.rejects(
      control.setPolicySelection('permission', {
        engine: 'strands-decider',
        model: HOBSON_V19,
        device: 'cpu',
        fallback: 'default',
      }),
      switchError(
        409,
        /needs ~\d+(\.\d+)? GB with the other models loaded; this machine allows ~20 GB/,
      ),
    );
    assert.equal(control.settings.policies['permission']?.selection, undefined);
    assert.equal(decider.engineOf('command-risk')?.source, 'policy', 'the lane that runs is kept');
    assert.equal(control.policyChoice('command-risk').status, 'active');
  });

  it('refuses a fourth decision with its own model', async () => {
    const { control } = selectionSetup({
      totalMemory: 1e12,
      policies: {
        'command-risk': { mode: 'act', selection: OWN },
        'permission': { mode: 'act', selection: { ...OWN, model: 'd3-mini-q8_0' } },
        'routing': { mode: 'act', selection: { ...OWN, model: 'd3-nano-q8_0' } },
        'routing-budget': { mode: 'act' },
      },
    });
    await settled(control);
    await assert.rejects(
      control.setPolicySelection('routing-budget', {
        ...OWN,
        model: 'd3-flash-q4_k_m',
        fallback: 'default',
      }),
      switchError(409, /too many decisions with their own model \(max 3\)/),
    );
    assert.equal(control.settings.policies['routing-budget']?.selection, undefined);
  });

  it('refuses a device this machine does not have, saving nothing', async () => {
    const { control } = selectionSetup();
    await settled(control);
    await assert.rejects(
      control.setPolicySelection('permission', {
        engine: 'strands-decider',
        model: HOBSON_V19,
        device: 'cuda',
        fallback: 'default',
      }),
      // macOS refuses cuda outright; elsewhere the probed devices decide.
      switchError(409, /device cuda is not available here|device cuda cannot be used on macOS/),
    );
    assert.equal(control.settings.policies['permission']?.selection, undefined);
  });

  it('accepts a strands-decider model with no device, as the settings send it', async () => {
    const { control } = selectionSetup();
    await settled(control);
    const choice = await control.setPolicySelection('permission', {
      engine: 'strands-decider',
      model: HOBSON_V19,
      fallback: 'default',
    });
    assert.equal(choice.selection?.model, HOBSON_V19);
    assert.equal(control.settings.policies['permission']?.selection?.model, HOBSON_V19);
  });

  it('checks a model set on an off policy as if the policy were on', async () => {
    const { control } = selectionSetup({
      policies: {
        'command-risk': {
          mode: 'act',
          selection: { engine: 'strands-decider', model: HOBSON, device: 'cpu' },
        },
        'permission': { mode: 'off' },
      },
    });
    await settled(control);
    await assert.rejects(
      control.setPolicySelection('permission', {
        engine: 'strands-decider',
        model: HOBSON_V19,
        device: 'cpu',
        fallback: 'default',
      }),
      switchError(409, /needs ~\d+(\.\d+)? GB with the other models loaded/),
    );
    assert.equal(control.settings.policies['permission']?.selection, undefined);

    // A model that fits is accepted, and the policy reports `off` while it is off.
    const choice = await control.setPolicySelection('permission', { ...OWN, fallback: 'default' });
    assert.equal(choice.status, 'off');
  });

  it('counts a model set on an off policy toward the cap', async () => {
    const { control } = selectionSetup({
      totalMemory: 1e12,
      policies: {
        'command-risk': { mode: 'act', selection: OWN },
        'permission': { mode: 'act', selection: { ...OWN, model: 'd3-nano-q8_0' } },
        'routing': { mode: 'act', selection: { ...OWN, model: 'kev-0.8b-q8_0' } },
        'routing-budget': { mode: 'off' },
      },
    });
    await settled(control);
    await assert.rejects(
      control.setPolicySelection('routing-budget', {
        ...OWN,
        model: 'd3-mini-q8_0',
        fallback: 'default',
      }),
      switchError(409, /too many decisions with their own model \(max 3\)/),
    );
    assert.equal(control.settings.policies['routing-budget']?.selection, undefined);
  });

  it('never reports a stale active when the plan after the save fails', async (t) => {
    const { control } = selectionSetup();
    await settled(control);
    const plan = countPlans(t);
    plan.mock.mockImplementationOnce(async () => {
      throw new Error('plan exploded');
    }, 1);
    t.mock.method(console, 'warn', () => undefined);

    const choice = await control.setPolicySelection('command-risk', {
      ...OWN,
      fallback: 'default',
    });

    assert.equal(plan.mock.callCount(), 2, 'the strict check, then the transition');
    assert.equal(choice.status, 'unavailable');
    assert.ok((choice.reason ?? '').length > 0);
    assert.equal(control.settings.policies['command-risk']?.selection?.model, OWN.model);
  });

  it('reports unavailable, and warns with the message only, when the transition throws', async (t) => {
    const { control, decider } = selectionSetup();
    await settled(control);
    const warn = t.mock.method(console, 'warn', () => undefined);
    t.mock.method(decider, 'setPolicyRoutes', () => {
      throw new Error('routes exploded');
    });

    const choice = await control.setPolicySelection('command-risk', {
      ...OWN,
      fallback: 'default',
    });

    assert.deepEqual(
      { status: choice.status, reason: choice.reason },
      { status: 'unavailable', reason: 'routes exploded' },
    );
    assert.deepEqual(warn.mock.calls.at(-1)?.arguments, [
      'local-decider: reconciling policy models failed: routes exploded',
    ]);
  });

  it('answers an unknown policy after the queue, for both set and clear', async () => {
    const { control } = selectionSetup();
    await settled(control);
    const pending = control.setPolicySelection('command-risk', { ...OWN, fallback: 'default' });
    const unknownSet = control.setPolicySelection('nope', { ...OWN, fallback: 'default' });
    const unknownClear = control.clearPolicySelection('nope');
    await pending;
    await assert.rejects(unknownSet, UnknownPolicyError);
    await assert.rejects(unknownClear, UnknownPolicyError);
  });

  it('refuses a set while a benchmark owns the machine', async () => {
    const { control } = selectionSetup();
    await settled(control);
    const lease = control.beginBenchmark();
    await settled(control);
    await assert.rejects(
      control.setPolicySelection('command-risk', { ...OWN, fallback: 'default' }),
      switchError(409, /an engine benchmark is running; cancel it first/),
    );
    await control.endBenchmark(lease, { restore: true });
  });

  it('cannot switch on a gateway whose default model cannot switch', async () => {
    const { control, decider } = setup({
      engine: { type: 'systemone-remote', url: 'http://127.0.0.1:1' },
      llamaServer: true,
      policies: { 'command-risk': { mode: 'act', selection: OWN } },
    });
    await settled(control);
    await assert.rejects(
      control.setPolicySelection('permission', { ...OWN, fallback: 'default' }),
      switchError(409, /cannot switch/),
    );
    const choice = control.policyChoice('command-risk');
    assert.equal(choice.status, 'unavailable');
    assert.equal(choice.reason, 'the default model cannot switch');
    assert.notEqual(decider.engineOf('command-risk')?.source, 'policy');
  });

  describe('fits per engine', () => {
    it("judges a strands model on strands' own device, not the llama primary's", async () => {
      const { control } = fitsSetup({
        selection: { engine: 'llama-vulkan', model: 'd3-mini-q4_k_m' },
      });
      await settled(control);
      const row = await rowOf(control, E2B);
      assert.equal(row?.memoryGb, 10);
      assert.equal(row?.fits, true);
    });

    it('counts a benchmark inventory model on the device of its own engine', async () => {
      const llamaPrimary = fitsSetup({
        selection: { engine: 'llama-vulkan', model: 'd3-mini-q4_k_m' },
      });
      await settled(llamaPrimary.control);
      const onMlx = (await llamaPrimary.control.benchmarkInventory()).models.find(
        (model) => model.id === E2B,
      );
      assert.equal(onMlx?.fits, true);

      const cpuPrimary = fitsSetup({ engine: { device: 'cpu' } });
      await settled(cpuPrimary.control);
      const onCpu = (await cpuPrimary.control.benchmarkInventory()).models.find(
        (model) => model.id === E2B,
      );
      assert.equal(onCpu?.fits, false);
    });

    it('keeps the CPU figure for a strands primary pinned to the CPU', async () => {
      const { control } = fitsSetup({ engine: { device: 'cpu' } });
      await settled(control);
      const row = await rowOf(control, E2B);
      assert.equal(row?.memoryGb, 19);
      assert.equal(row?.fits, false);
    });
  });
});

/** The active fake engine reports a rejected `--no-batch-tune` from engine.extraArgs. */
function rejectingSetup(): Setup {
  const s = setup({ engine: { extraArgs: ['--no-batch-tune'] } });
  const inner = s.created.at(-1)!;
  const original = inner.health.bind(inner);
  inner.health = (): EngineHealth => ({
    ...original(),
    state: 'failed',
    error: {
      kind: 'unknown-option',
      message: 'strands-decider rejected --no-batch-tune',
      hint: 'remove it',
      restarts: 2,
      actions: ['remove-extra-arg:--no-batch-tune'],
    },
  });
  return s;
}

describe('engine fixes (POST /v1/engine/fix, GET /v1/doctor)', () => {
  it('offers only the actions the failure names, plus a restart', () => {
    const { control } = rejectingSetup();
    assert.deepEqual(
      control.engineActions().map((a) => [a.id, a.label]),
      [
        ['remove-extra-arg:--no-batch-tune', 'Remove --no-batch-tune'],
        ['restart-engine', 'Restart engine'],
      ],
    );
  });

  it('refuses an action it does not offer, and applies one it does', async () => {
    const { control } = rejectingSetup();
    await assert.rejects(control.applyFix('set-device:cuda'), /not offered/);
    await assert.rejects(control.applyFix('remove-extra-arg:--warmup'), /not offered/);
    assert.equal(
      await control.applyFix('remove-extra-arg:--no-batch-tune'),
      'removed --no-batch-tune from engine.extraArgs',
    );
    const engine = control.settings.engine as { extraArgs: string[] };
    assert.deepEqual(engine.extraArgs, []);
  });

  it('serves the actions on /health and the diagnosis behind the control token', async () => {
    const { control, paths } = rejectingSetup();
    const gw = await startGateway({ config: testConfig(), paths, engineControl: control, env: {} });
    try {
      const health = (await (await fetch(`${gw.url}/health`)).json()) as Record<string, unknown>;
      const actions = health['engineActions'] as { id: string }[];
      assert.equal(actions[0]?.id, 'remove-extra-arg:--no-batch-tune');
      assert.equal((await fetch(`${gw.url}/v1/doctor`)).status, 401);
      const doctor = (await (
        await fetch(`${gw.url}/v1/doctor`, { headers: controlHeaders(paths) })
      ).json()) as { findings: { message: string }[]; actions: unknown[] };
      assert.ok(
        doctor.findings.some((f) => f.message === 'strands-decider rejected --no-batch-tune'),
      );
      assert.equal(doctor.actions.length, 2);
      const refused = await fetch(`${gw.url}/v1/engine/fix`, {
        method: 'POST',
        headers: { ...controlHeaders(paths), 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'set-device:cuda' }),
      });
      assert.equal(refused.status, 409);
      const bad = await fetch(`${gw.url}/v1/engine/fix`, {
        method: 'POST',
        headers: { ...controlHeaders(paths), 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(bad.status, 400);
    } finally {
      await gw.close();
    }
  });
});
