import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import { MemoryConfigStore } from '../src/config-file.ts';
import { parseConfig } from '../src/config.ts';
import { EngineControl } from '../src/engine-control.ts';
import type { LogStore } from '../src/log-store.ts';
import type { Paths } from '../src/paths.ts';
import { loadPolicies, policyDirs } from '../src/policies.ts';
import { startEmbedded, type EmbeddedOptions } from '../src/runtime.ts';
import { FakeEngine, stubCapabilities, tempLog, tempPaths } from './helpers.ts';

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

/** An eager engine control built like `test/engine-control.test.ts` does, with a spied log. */
function rig(t: TestContext, admit?: EmbeddedOptions['admit']): Rig {
  const paths = tempPaths();
  const bin = join(paths.data, 'bin');
  mkdirSync(bin, { recursive: true });
  const store = new MemoryConfigStore(
    parseConfig({ engine: { type: 'strands-decider' }, lifecycle: { mode: 'eager' } }),
  );
  const config = store.current;
  const engines: CountingEngine[] = [];
  const engineControl = new EngineControl({
    store,
    paths,
    env: { PATH: bin, HF_HUB_CACHE: join(paths.data, 'hf') },
    capabilities: stubCapabilities,
    totalMemory: 1e12,
    installed: async (ids) => new Map(ids.map((id) => [id, true])),
    create: () => {
      const engine = new CountingEngine();
      engines.push(engine);
      return engine;
    },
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
