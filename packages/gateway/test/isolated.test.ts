import assert from 'node:assert/strict';
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, it, mock } from 'node:test';

import { UsageError } from '../src/cli-support.ts';
import { ConfigFile } from '../src/config-file.ts';
import { configFile, loadConfig, parseConfig, type EngineConfig } from '../src/config.ts';
import { trackedChildCount } from '../src/engines/child-reaper.ts';
import { IsolatedRefusal } from '../src/isolated-contract.ts';
import {
  initialSelection,
  isolatedConfig,
  isolatedPaths,
  openStateDir,
  removeStateDir,
  scrubEnvironment,
  startIsolatedEmbedded,
  type IsolatedFlags,
  type IsolatedOwner,
  type IsolatedSeams,
} from '../src/isolated.ts';
import type { Paths } from '../src/paths.ts';
import { FakeEngine, stubCapabilities, tempPaths } from './helpers.ts';

const TWOB = 'StrandsAgents/strands-decider-2B-qwen3.5-v1-2610';
const HOBSON = 'StrandsAgents/strands-decider-2B-hobson-v21';
const SHARED_DEFAULT_REFUSED =
  'the shared default model cannot run in isolated mode; pass --engine and --model';
const NO_FLAGS: IsolatedFlags = { classify: false };

interface TestOwner extends IsolatedOwner {
  abort(): void;
  run(): Promise<void>;
}

function testOwner(): TestOwner {
  const ac = new AbortController();
  const finals: (() => void)[] = [];
  const closers: (() => Promise<void>)[] = [];
  return {
    signal: ac.signal,
    own: (close) => void closers.push(close),
    final: (run) => void finals.push(run),
    abort: () => ac.abort(),
    async run() {
      for (const close of closers.toReversed()) await close();
      for (const final of finals) final();
    },
  };
}

/** A fake engine that loads only when started and answers with its model's name. */
class ModelEngine extends FakeEngine {
  started = 0;
  readonly built: EngineConfig;
  constructor(config: EngineConfig) {
    super({ allow: 0.97, ask: 0.02, deny: 0.01 });
    this.built = config;
    this.id = config.type;
    this.model = config.model;
    this.state = 'stopped';
    const inner = this.respond;
    this.respond = async (request, signal) => ({
      ...(await inner(request, signal)),
      model: config.model,
    });
  }
  override async start(): Promise<void> {
    this.started += 1;
    this.state = 'ready';
  }
}

interface Rig {
  readonly shared: Paths;
  readonly runtime: string;
  readonly engines: ModelEngine[];
  readonly seams: IsolatedSeams;
}

/** Shared paths with a strands-decider venv, a private runtime dir and fake engines. */
function rig(downloaded: (id: string) => boolean = () => true): Rig {
  const shared = tempPaths();
  const venvBin = join(shared.venvs, 'strands-decider', 'bin');
  mkdirSync(venvBin, { recursive: true });
  writeFileSync(join(venvBin, 'strands-decider'), `#!${process.execPath}\n`);
  chmodSync(join(venvBin, 'strands-decider'), 0o755);
  const bin = join(shared.data, 'bin');
  mkdirSync(bin, { recursive: true });
  const runtime = mkdtempSync(join(tmpdir(), 'ld-xdg-'));
  const engines: ModelEngine[] = [];
  return {
    shared,
    runtime,
    engines,
    seams: {
      env: { PATH: bin, HF_HUB_CACHE: join(shared.data, 'hf'), XDG_RUNTIME_DIR: runtime },
      totalBytes: 1e12,
      installed: async (ids) => new Map(ids.map((id) => [id, downloaded(id)])),
      capabilities: stubCapabilities,
      create: (config) => {
        const engine = new ModelEngine(config);
        engines.push(engine);
        return engine;
      },
    },
  };
}

const instances = (parent: string): string[] =>
  existsSync(parent) ? readdirSync(parent).filter((name) => name.startsWith('isolated-')) : [];

const entries = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).toSorted() : []);

const REQUEST = {
  harness: 'claude-code' as const,
  input: {
    project: '/p',
    tool: 'Bash',
    request: { command: 'ls' },
    history: 'user: list files',
  },
};

/** Reads a file's bytes and mtime through one descriptor. */
function snapshotFile(file: string): { bytes: Buffer; mtimeMs: number } {
  const fd = fs.openSync(file, 'r');
  try {
    return { bytes: readFileSync(fd), mtimeMs: fs.fstatSync(fd).mtimeMs };
  } finally {
    fs.closeSync(fd);
  }
}

describe('openStateDir', () => {
  it('prefers $XDG_RUNTIME_DIR/local-decider', () => {
    const shared = tempPaths();
    const runtime = mkdtempSync(join(tmpdir(), 'ld-xdg-'));
    const state = openStateDir(shared, { XDG_RUNTIME_DIR: runtime });
    assert.equal(join(state.path, '..'), join(runtime, 'local-decider'));
  });

  it('falls back to <data>/isolated when XDG_RUNTIME_DIR is unset or relative', () => {
    const shared = tempPaths();
    for (const env of [{}, { XDG_RUNTIME_DIR: 'run' }]) {
      const state = openStateDir(shared, env);
      assert.equal(join(state.path, '..'), join(shared.data, 'isolated'));
    }
  });

  it('throws when no parent can hold a private directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'ld-files-'));
    const file = join(root, 'file');
    writeFileSync(file, '');
    const shared = { ...tempPaths(), data: join(file, 'data') };
    assert.throws(() => openStateDir(shared, { XDG_RUNTIME_DIR: file }), {
      message: 'isolated mode needs a private state directory; none could be created',
    });
  });

  it('makes a fresh 0700 directory on every call', () => {
    const shared = tempPaths();
    const a = openStateDir(shared, {});
    const b = openStateDir(shared, {});
    assert.notEqual(a.path, b.path);
    assert.equal(statSync(a.path).mode & 0o777, 0o700);
  });

  it('makes the directory 0700 under a umask that masks the owner', () => {
    for (const fresh of [false, true]) {
      const shared = tempPaths();
      if (!fresh) removeStateDir(openStateDir(shared, {})); // the parent exists already
      const previous = process.umask(0o777);
      let state: ReturnType<typeof openStateDir>;
      try {
        state = openStateDir(shared, {});
      } finally {
        assert.equal(process.umask(previous), 0o777);
      }
      assert.equal(join(state.path, '..'), join(shared.data, 'isolated'));
      for (const dir of [join(shared.data, 'isolated'), state.path]) {
        assert.equal(statSync(dir).mode & 0o777, 0o700, dir);
      }
    }
  });

  it('removes a directory it created but could not identify', () => {
    const shared = tempPaths();
    const runtime = mkdtempSync(join(tmpdir(), 'ld-xdg-'));
    const real = fs.openSync;
    // mkdtemp succeeds; opening the new directory to identify it fails.
    const opened = mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
      if (basename(String(args[0])).startsWith('isolated-')) throw new Error('EIO');
      return real(...args);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => openStateDir(shared, { XDG_RUNTIME_DIR: runtime }), {
        message: 'isolated mode needs a private state directory; none could be created',
      });
    } finally {
      opened.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(instances(join(runtime, 'local-decider')), []);
    assert.deepEqual(instances(join(shared.data, 'isolated')), []);
  });

  it('refuses a symlinked parent and falls back', () => {
    const shared = tempPaths();
    const runtime = mkdtempSync(join(tmpdir(), 'ld-xdg-'));
    const target = mkdtempSync(join(tmpdir(), 'ld-target-'));
    symlinkSync(target, join(runtime, 'local-decider'));
    const state = openStateDir(shared, { XDG_RUNTIME_DIR: runtime });
    assert.equal(join(state.path, '..'), join(shared.data, 'isolated'));
    assert.deepEqual(instances(target), []);
  });

  it('refuses a group- or world-writable parent without repairing it', () => {
    for (const mode of [0o770, 0o707]) {
      const shared = tempPaths();
      const runtime = mkdtempSync(join(tmpdir(), 'ld-xdg-'));
      const parent = join(runtime, 'local-decider');
      mkdirSync(parent);
      chmodSync(parent, mode);
      const state = openStateDir(shared, { XDG_RUNTIME_DIR: runtime });
      assert.equal(join(state.path, '..'), join(shared.data, 'isolated'));
      assert.equal(statSync(parent).mode & 0o777, mode);
      assert.deepEqual(instances(parent), []);
    }
  });
});

describe('removeStateDir', () => {
  it('removes the directory it created', () => {
    const state = openStateDir(tempPaths(), {});
    writeFileSync(join(state.path, 'x'), 'x');
    removeStateDir(state);
    assert.equal(existsSync(state.path), false);
  });

  it('leaves a directory swapped in under the same path', () => {
    const state = openStateDir(tempPaths(), {});
    renameSync(state.path, `${state.path}-moved`);
    mkdirSync(state.path);
    removeStateDir(state);
    assert.equal(existsSync(state.path), true);
    assert.equal(existsSync(`${state.path}-moved`), true);
  });

  it('ignores a directory that is already gone', () => {
    const state = openStateDir(tempPaths(), {});
    removeStateDir(state);
    assert.doesNotThrow(() => removeStateDir(state));
  });
});

describe('isolatedPaths', () => {
  it('keeps state private and shares venvs, engines and models', () => {
    const shared = tempPaths();
    assert.deepEqual(isolatedPaths(shared, '/s'), {
      data: '/s',
      config: join('/s', 'config'),
      logs: join('/s', 'logs'),
      run: join('/s', 'run'),
      venvs: shared.venvs,
      engines: shared.engines,
      models: shared.models,
    });
  });
});

describe('scrubEnvironment', () => {
  it('keeps the engine allowlist minus tokens and proxies, and forces offline', () => {
    const seed = parseConfig({
      engines: { 'openai-compatible': { model: 'm', tokenEnv: 'HF_SECRET_KEY' } },
    });
    const env: NodeJS.ProcessEnv = {
      PATH: '/bin',
      HOME: '/home/u',
      MISE_DATA_DIR: '/m',
      HF_HOME: '/hf',
      HF_TOKEN: 't',
      HUGGING_FACE_HUB_TOKEN: 't',
      HTTPS_PROXY: 'http://u:p@proxy',
      https_proxy: 'http://u:p@proxy',
      LOCAL_DECIDER_TOKEN: 't',
      LOCAL_DECIDER_HOME: '/ld',
      NODE_OPTIONS: '--require x',
      HF_SECRET_KEY: 's',
    };
    scrubEnvironment(env, seed);
    assert.deepEqual(env, {
      PATH: '/bin',
      HOME: '/home/u',
      MISE_DATA_DIR: '/m',
      HF_HOME: '/hf',
      HF_HUB_OFFLINE: '1',
      TRANSFORMERS_OFFLINE: '1',
    });
  });

  it('drops secret-shaped names and llama-server settings that allowed prefixes let through', () => {
    const env: NodeJS.ProcessEnv = {
      NVIDIA_API_KEY: 'k',
      LLAMA_API_KEY: 'k',
      HF_API_TOKEN: 't',
      HF_HUB_PASSWORD: 'p',
      CUDA_SECRET: 's',
      ROCM_Credentials: 'c',
      PYTHONKEYRING: 'k',
      LLAMA_ARG_MODEL: '/elsewhere.gguf',
      LLAMA_ARG_HOST: '0.0.0.0',
      LLAMA_CACHE: '/cache',
      CUDA_VISIBLE_DEVICES: '0',
      HF_HUB_CACHE: '/hf/hub',
    };
    scrubEnvironment(env, parseConfig({}));
    assert.deepEqual(env, {
      LLAMA_CACHE: '/cache',
      CUDA_VISIBLE_DEVICES: '0',
      HF_HUB_CACHE: '/hf/hub',
      HF_HUB_OFFLINE: '1',
      TRANSFORMERS_OFFLINE: '1',
    });
  });
});

describe('isolatedConfig', () => {
  it('keeps the seed engine options for the same engine, without its url', () => {
    const seed = parseConfig({
      engine: {
        type: 'llama-vulkan',
        model: 'd3-nano-q8_0',
        binary: '/opt/ls',
        vulkanDevice: 'Vulkan1',
        url: 'http://127.0.0.1:9',
      },
    });
    const config = isolatedConfig(seed, initialSelection(seed, NO_FLAGS), NO_FLAGS);
    assert.equal(config.engine.type, 'llama-vulkan');
    assert.equal(config.engine.model, 'd3-nano-q8_0');
    assert.equal(config.engine.type === 'llama-vulkan' && config.engine.binary, '/opt/ls');
    assert.equal(config.engine.type === 'llama-vulkan' && config.engine.vulkanDevice, 'Vulkan1');
    assert.equal('url' in config.engine, false);
    assert.deepEqual(config.selection, {
      mode: 'manual',
      engine: 'llama-vulkan',
      model: 'd3-nano-q8_0',
    });
  });

  it('builds another engine from its seed options, keeping only isolated engines', () => {
    const seed = parseConfig({
      engine: { type: 'strands-decider' },
      engines: {
        'llama-vulkan': { binary: '/opt/ls', url: 'http://127.0.0.1:9' },
        'openai-compatible': { model: 'm', tokenEnv: 'SECRET' },
      },
    });
    const flags: IsolatedFlags = { model: 'd3-nano-q8_0', classify: true };
    const config = isolatedConfig(seed, initialSelection(seed, flags), flags);
    assert.equal(config.engine.type, 'llama-vulkan');
    assert.equal(config.engine.type === 'llama-vulkan' && config.engine.binary, '/opt/ls');
    assert.equal('url' in config.engine, false);
    // strands-decider's options are the seed's top-level block; openai-compatible is dropped.
    assert.deepEqual(Object.keys(config.engines ?? {}).toSorted(), [
      'llama-vulkan',
      'strands-decider',
    ]);
    assert.equal('url' in (config.engines?.['llama-vulkan'] ?? {}), false);
    assert.equal(config.mcp.classify, true);
  });

  it('keeps the seed engine block as its engine options when starting on the other engine', () => {
    const llamaSeed = parseConfig({
      engine: {
        type: 'llama-vulkan',
        model: 'd3-nano-q8_0',
        binary: '/opt/ls',
        vulkanDevice: 'Vulkan1',
        url: 'http://127.0.0.1:9',
      },
      engines: { 'llama-vulkan': { binary: '/opt/ignored' } },
    });
    const toStrands: IsolatedFlags = { model: TWOB, classify: false };
    const strands = isolatedConfig(llamaSeed, initialSelection(llamaSeed, toStrands), toStrands);
    assert.equal(strands.engine.type, 'strands-decider');
    // The shared gateway builds llama-vulkan from the top-level block, ahead of engines.<id>.
    const options = strands.engines?.['llama-vulkan'];
    assert.ok(options !== undefined);
    assert.equal(options.binary, '/opt/ls');
    assert.equal(options.vulkanDevice, 'Vulkan1');
    assert.equal('url' in options, false);

    const strandsSeed = parseConfig({
      engine: { type: 'strands-decider', model: TWOB, maxBatch: 3, extraArgs: ['--no-warmup'] },
    });
    const toLlama: IsolatedFlags = { model: 'd3-nano-q8_0', classify: false };
    const llama = isolatedConfig(strandsSeed, initialSelection(strandsSeed, toLlama), toLlama);
    assert.equal(llama.engine.type, 'llama-vulkan');
    assert.equal(llama.engines?.['strands-decider']?.maxBatch, 3);
    assert.deepEqual(llama.engines?.['strands-decider']?.extraArgs, ['--no-warmup']);
  });

  it('drops policy selections, caps the idle unload and stays a valid config', () => {
    const seed = parseConfig({
      engine: { type: 'strands-decider', device: 'cpu' },
      lifecycle: { mode: 'eager', idleUnloadMinutes: 30 },
      policies: {
        permission: {
          mode: 'act',
          selection: { engine: 'llama-vulkan', model: 'd3-nano-q8_0' },
        },
      },
    });
    const config = isolatedConfig(seed, initialSelection(seed, NO_FLAGS), NO_FLAGS);
    assert.deepEqual(config.policies['permission'], { mode: 'act' });
    assert.deepEqual(config.lifecycle, { mode: 'lazy', idleUnloadMinutes: 5 });
    assert.equal(config.engine.type === 'strands-decider' && config.engine.device, 'cpu');
    assert.equal(config.engines, undefined);
    assert.deepEqual(parseConfig(config), config);
    const short = parseConfig({ lifecycle: { idleUnloadMinutes: 3 } });
    const kept = isolatedConfig(short, initialSelection(short, NO_FLAGS), NO_FLAGS);
    assert.equal(kept.lifecycle.idleUnloadMinutes, 3);
  });
});

describe('initialSelection', () => {
  const manualLlama = parseConfig({
    engine: { type: 'strands-decider' },
    selection: { mode: 'manual', engine: 'llama-vulkan', model: 'd3-lite-q8_0' },
  });

  it('takes the flags over a manual seed, and a manual seed over engine.type', () => {
    assert.deepEqual(
      initialSelection(manualLlama, {
        engine: 'strands-decider',
        model: HOBSON,
        device: 'cpu',
        classify: false,
      }),
      { engine: 'strands-decider', model: HOBSON, device: 'cpu' },
    );
    assert.deepEqual(initialSelection(manualLlama, NO_FLAGS), {
      engine: 'llama-vulkan',
      model: 'd3-lite-q8_0',
      device: null,
    });
    const plain = parseConfig({
      engine: { type: 'strands-decider', model: HOBSON, device: 'cpu' },
    });
    assert.deepEqual(initialSelection(plain, NO_FLAGS), {
      engine: 'strands-decider',
      model: HOBSON,
      device: 'cpu',
    });
  });

  it('refuses a shared default it cannot run', () => {
    for (const seed of [
      parseConfig({ selection: { mode: 'auto' } }),
      parseConfig({ engine: { type: 'fastflowlm' } }),
      parseConfig({ engine: { type: 'openai-compatible', model: 'm' } }),
    ]) {
      assert.throws(
        () => initialSelection(seed, NO_FLAGS),
        (error: unknown) => error instanceof UsageError && error.message === SHARED_DEFAULT_REFUSED,
      );
    }
  });

  it('finds the engine of a catalogue model, and asks for one otherwise', () => {
    assert.deepEqual(initialSelection(manualLlama, { model: 'd3-nano-q8_0', classify: false }), {
      engine: 'llama-vulkan',
      model: 'd3-nano-q8_0',
      device: null,
    });
    assert.throws(
      () => initialSelection(manualLlama, { model: 'someone/else', classify: false }),
      (error: unknown) =>
        error instanceof UsageError &&
        error.message === 'unknown model someone/else; pass --engine',
    );
  });

  it('refuses a device for a model found in the llama-vulkan catalogue', () => {
    assert.throws(
      () =>
        initialSelection(manualLlama, { model: 'd3-nano-q8_0', device: 'cpu', classify: false }),
      (error: unknown) =>
        error instanceof UsageError &&
        error.message === '--device is not supported with llama-vulkan',
    );
  });

  it('runs strands on auto when no device is given', () => {
    assert.equal(initialSelection(manualLlama, { model: TWOB, classify: false }).device, 'auto');
    const manual = parseConfig({
      selection: { mode: 'manual', engine: 'strands-decider', model: TWOB },
      engine: { type: 'llama-vulkan' },
    });
    assert.equal(initialSelection(manual, NO_FLAGS).device, 'auto');
  });
});

describe('startIsolatedEmbedded', () => {
  it('decides and switches models without touching the shared config or run dir', async () => {
    const { shared, runtime, engines, seams } = rig();
    ConfigFile.open(shared).update([
      { path: ['engine'], value: { type: 'strands-decider', model: TWOB } },
    ]);
    const file = configFile(shared);
    const before = snapshotFile(file);
    const runBefore = entries(shared.run);
    const owner = testOwner();
    const session = await startIsolatedEmbedded(shared, loadConfig(shared), NO_FLAGS, owner, seams);
    assert.equal(join(session.stateDir, '..'), join(runtime, 'local-decider'));
    assert.equal(session.classify, false);
    const signal = new AbortController().signal;
    const first = await session.embedded.decider.decide('permission', REQUEST, signal);
    assert.equal(first.error, undefined);
    const selected = await session.models.select(
      { engine: 'strands-decider', model: HOBSON },
      signal,
    );
    assert.deepEqual(selected, {
      selected: { engine: 'strands-decider', model: HOBSON, device: 'auto' },
      state: 'selected',
    });
    const second = await session.embedded.decider.decide('permission', REQUEST, signal);
    assert.equal(second.error, undefined);
    assert.deepEqual(
      engines.filter((engine) => engine.started > 0).map((engine) => engine.model),
      [TWOB, HOBSON],
    );
    await owner.run();
    assert.deepEqual(snapshotFile(file), before);
    assert.deepEqual(entries(shared.run), runBefore);
    assert.equal(existsSync(session.stateDir), false);
  });

  it('starts fresh under a umask that masks the owner', async () => {
    const { shared, runtime, seams } = rig();
    ConfigFile.open(shared).update([
      { path: ['engine'], value: { type: 'strands-decider', model: TWOB } },
    ]);
    const seed = loadConfig(shared);
    const owner = testOwner();
    // Neither $XDG_RUNTIME_DIR/local-decider nor the state dir exist yet.
    const previous = process.umask(0o777);
    let session: Awaited<ReturnType<typeof startIsolatedEmbedded>>;
    try {
      session = await startIsolatedEmbedded(shared, seed, NO_FLAGS, owner, seams);
    } finally {
      process.umask(previous);
    }
    for (const dir of [join(runtime, 'local-decider'), session.stateDir]) {
      assert.equal(statSync(dir).mode & 0o777, 0o700, dir);
    }
    const signal = new AbortController().signal;
    const decision = await session.embedded.decider.decide('permission', REQUEST, signal);
    assert.equal(decision.error, undefined);
    await owner.run();
    assert.equal(existsSync(session.stateDir), false);
    // The parent is still usable once the umask is back.
    removeStateDir(openStateDir(shared, seams.env));
  });

  it('refuses a model that is not downloaded before any engine starts', async () => {
    const { shared, runtime, engines, seams } = rig((id) => id !== HOBSON);
    const owner = testOwner();
    await assert.rejects(
      startIsolatedEmbedded(
        shared,
        parseConfig({}),
        { model: HOBSON, classify: false },
        owner,
        seams,
      ),
      (error: unknown) =>
        error instanceof IsolatedRefusal && error.message === 'not downloaded or not verified',
    );
    assert.equal(
      engines.reduce((sum, engine) => sum + engine.started, 0),
      0,
    );
    await owner.run();
    assert.deepEqual(instances(join(runtime, 'local-decider')), []);
    assert.equal(trackedChildCount(), 0);
  });

  it(
    'starts on the other engine and switches back with the seed engine block options',
    { skip: !(process.platform === 'linux' && process.arch === 'x64') },
    async () => {
      const { shared, engines, seams } = rig();
      // The only llama-server: the seed's top-level engine block names it; PATH has none.
      const binary = join(shared.data, 'opt', 'llama-server');
      mkdirSync(join(shared.data, 'opt'), { recursive: true });
      writeFileSync(binary, '#!/bin/sh\n', { mode: 0o755 });
      const seed = parseConfig({
        engine: { type: 'llama-vulkan', model: 'd3-nano-q8_0', binary, vulkanDevice: 'Vulkan1' },
      });
      const owner = testOwner();
      const flags: IsolatedFlags = { model: TWOB, classify: false };
      const session = await startIsolatedEmbedded(shared, seed, flags, owner, seams);
      try {
        const signal = new AbortController().signal;
        const { models } = await session.models.list();
        assert.ok(models.some((entry) => entry.model === 'd3-nano-q8_0'));
        await session.models.select({ engine: 'llama-vulkan', model: 'd3-nano-q8_0' }, signal);
        const built = engines.at(-1)?.built;
        assert.equal(built?.type, 'llama-vulkan');
        assert.equal(built.type === 'llama-vulkan' && built.binary, binary);
        assert.equal(built.type === 'llama-vulkan' && built.vulkanDevice, 'Vulkan1');
      } finally {
        await owner.run();
      }
    },
  );

  it('refuses a model id no catalogue has before creating anything', async () => {
    for (const engine of ['llama-vulkan', 'strands-decider'] as const) {
      const { shared, runtime, engines, seams } = rig();
      const owner = testOwner();
      const flags: IsolatedFlags = { engine, model: 'd3-missing', classify: false };
      await assert.rejects(
        startIsolatedEmbedded(shared, parseConfig({}), flags, owner, seams),
        (error: unknown) =>
          error instanceof IsolatedRefusal && error.message === `unknown ${engine} model`,
      );
      await owner.run();
      assert.equal(existsSync(join(runtime, 'local-decider')), false);
      assert.equal(engines.length, 0);
    }
  });

  it('starts nothing when stopping begins while the initial model is checked', async () => {
    const { shared, runtime, engines, seams } = rig();
    const owner = testOwner();
    const checking = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const installed = seams.installed;
    assert.ok(installed !== undefined);
    const started = startIsolatedEmbedded(shared, parseConfig({}), NO_FLAGS, owner, {
      ...seams,
      installed: async (ids) => {
        checking.resolve();
        await released.promise;
        return installed(ids);
      },
    });
    await checking.promise;
    owner.abort();
    released.resolve();
    await assert.rejects(started, { name: 'AbortError' });
    assert.equal(
      engines.reduce((sum, engine) => sum + engine.started, 0),
      0,
    );
    await owner.run();
    assert.deepEqual(instances(join(runtime, 'local-decider')), []);
  });

  it('rejects with an AbortError and leaves nothing when the owner is already stopping', async () => {
    const { shared, runtime, engines, seams } = rig();
    const owner = testOwner();
    owner.abort();
    await assert.rejects(startIsolatedEmbedded(shared, parseConfig({}), NO_FLAGS, owner, seams), {
      name: 'AbortError',
    });
    await owner.run();
    assert.deepEqual(instances(join(runtime, 'local-decider')), []);
    assert.deepEqual(instances(join(shared.data, 'isolated')), []);
    assert.equal(engines.length, 0);
  });
});
