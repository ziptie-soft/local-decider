import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import { MemoryConfigStore } from '../src/config-file.ts';
import { parseConfig } from '../src/config.ts';
import { EngineControl } from '../src/engine-control.ts';
import type { LogStore } from '../src/log-store.ts';
import type { Paths } from '../src/paths.ts';
import { loadPolicies, policyDirs } from '../src/policies.ts';
import { startEmbedded, type EmbeddedOptions } from '../src/runtime.ts';
import { FakeEngine, NO_CAPABILITIES, stubCapabilities, tempLog, tempPaths } from './helpers.ts';

/** A fake engine that loads only when started, and counts its starts. */
class CountingEngine extends FakeEngine {
  started = 0;
  constructor() {
    super({ allow: 0.97, ask: 0.02, deny: 0.01 });
    this.state = 'stopped';
  }
  override async start(): Promise<void> {
    this.started += 1;
    this.state = 'ready';
  }
}

interface Rig {
  readonly paths: Paths;
  readonly engines: CountingEngine[];
  readonly options: EmbeddedOptions;
  /** How often the injected log store was closed. */
  readonly closes: () => number;
}

interface RigOptions {
  /** Automatic selection with a guarded control and an installed strands-decider to pick. */
  readonly auto?: boolean;
}

/** An installed strands-decider, so automatic selection has a candidate to start. */
function fakeStrands(paths: Paths): void {
  const dir = join(paths.venvs, 'strands-decider', 'bin');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'strands-decider'), `#!${process.execPath}\n`);
  chmodSync(join(dir, 'strands-decider'), 0o755);
}

/** An eager engine control built like `test/engine-control.test.ts` does, with a spied log. */
function rig(t: TestContext, admit?: EmbeddedOptions['admit'], options: RigOptions = {}): Rig {
  const paths = tempPaths();
  const bin = join(paths.data, 'bin');
  mkdirSync(bin, { recursive: true });
  if (options.auto === true) fakeStrands(paths);
  const store = new MemoryConfigStore(
    parseConfig({
      engine: { type: 'strands-decider' },
      lifecycle: { mode: 'eager' },
      ...(options.auto === true ? { selection: { mode: 'auto' } } : {}),
    }),
  );
  const config = store.current;
  const engines: CountingEngine[] = [];
  const engineControl = new EngineControl({
    store,
    paths,
    env: { PATH: bin, HF_HUB_CACHE: join(paths.data, 'hf') },
    capabilities:
      options.auto === true
        ? () =>
            Promise.resolve({
              ...NO_CAPABILITIES,
              nvidia: { status: 'available', evidence: 'NVIDIA test GPU' },
            })
        : stubCapabilities,
    totalMemory: 1e12,
    installed: async (ids) => new Map(ids.map((id) => [id, true])),
    create: () => {
      const engine = new CountingEngine();
      engines.push(engine);
      return engine;
    },
    ...(options.auto === true ? { selectGuard: () => undefined } : {}),
  });
  const logStore: LogStore = tempLog();
  const close = t.mock.method(logStore, 'close');
  return {
    paths,
    engines,
    closes: () => close.mock.callCount(),
    options: {
      config,
      paths,
      engineControl,
      policies: loadPolicies(config, policyDirs(config, paths)),
      logStore,
      ...(admit === undefined ? {} : { admit }),
    },
  };
}

const startCount = (engines: readonly CountingEngine[]): number =>
  engines.reduce((sum, engine) => sum + engine.started, 0);

const REQUEST = {
  harness: 'claude-code' as const,
  input: {
    project: '/p',
    tool: 'Bash',
    request: { command: 'ls' },
    history: 'user: list files',
  },
};

describe('startEmbedded', () => {
  it('runs the core with no tokens or socket, and decides through the decider', async (t) => {
    const { paths, engines, options } = rig(t);
    const embedded = await startEmbedded(options);
    try {
      assert.equal(existsSync(join(paths.config, 'control-token')), false);
      assert.equal(existsSync(join(paths.config, 'report-token')), false);
      assert.equal(existsSync(join(paths.run, 'gateway.sock')), false);
      assert.equal(startCount(engines), 1);
      const response = await embedded.decider.decide(
        'permission',
        REQUEST,
        new AbortController().signal,
      );
      assert.equal(response.error, undefined);
      assert.equal(response.policy, 'permission');
      assert.equal(
        engines.reduce((sum, engine) => sum + engine.requests.length, 0),
        1,
      );
    } finally {
      await embedded.close();
    }
  });

  it('starts no engine and closes the log when admit rejects', async (t) => {
    const refused = new Error('refused');
    const { engines, options, closes } = rig(t, () => Promise.reject(refused));
    await assert.rejects(startEmbedded(options), refused);
    assert.equal(startCount(engines), 0);
    assert.equal(closes(), 1);
  });

  it('starts nothing automatic selection would pick when admit rejects', async (t) => {
    const refused = new Error('refused');
    const { engines, options, closes } = rig(t, () => Promise.reject(refused), { auto: true });
    await assert.rejects(startEmbedded(options), refused);
    await options.engineControl.idle();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(startCount(engines), 0);
    assert.equal(closes(), 1);
  });

  it('lets automatic selection start its pick once admitted', async (t) => {
    const { engines, options } = rig(t, () => Promise.resolve(), { auto: true });
    const embedded = await startEmbedded(options);
    try {
      await options.engineControl.idle();
      assert.equal(startCount(engines), 1);
    } finally {
      await embedded.close();
    }
  });

  it('shares one close between calls', async (t) => {
    const { options, closes } = rig(t);
    const embedded = await startEmbedded(options);
    await Promise.all([embedded.close(), embedded.close()]);
    await embedded.close();
    assert.equal(closes(), 1);
  });

  it('closes the log even when stopping the engines fails', async (t) => {
    const { options, closes } = rig(t);
    const embedded = await startEmbedded(options);
    t.mock.method(embedded.decider, 'stopAll', () => Promise.reject(new Error('stop failed')));
    await assert.rejects(embedded.close(), /stop failed/);
    assert.equal(closes(), 1);
  });
});
