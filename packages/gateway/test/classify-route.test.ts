import type { ShadowRecord } from '@ziptie-soft/local-decider-core';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';

import { MemoryConfigStore } from '../src/config-file.ts';
import { classifyInFlightMax } from '../src/decider.ts';
import { startGateway, type Gateway } from '../src/runtime.ts';
import { FakeEngine, readLog, tempPaths, testConfig } from './helpers.ts';

const BODY = {
  question: 'What is the sentiment of this review?',
  options: ['positive', 'negative', 'neutral'],
  criteria: { positive: 'Praise.' },
  text: 'The keyboard is great.',
};

interface Rig {
  readonly gw: Gateway;
  readonly engine: FakeEngine;
  readonly store: MemoryConfigStore;
  readonly paths: ReturnType<typeof tempPaths>;
}

async function withGateway(
  run: (rig: Rig) => Promise<void>,
  env: Record<string, string> = {},
): Promise<void> {
  const paths = tempPaths();
  const config = testConfig();
  const store = new MemoryConfigStore(config);
  const engine = new FakeEngine({ positive: 0.8, negative: 0.15, neutral: 0.05 });
  const gw = await startGateway({ config, store, paths, engine, env });
  try {
    await run({ gw, engine, store, paths });
  } finally {
    await gw.close();
  }
}

function classify(
  gw: Gateway,
  body: unknown,
  init: { headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<Response> {
  return fetch(`${gw.url}/v1/classify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...init.headers },
    body: JSON.stringify(body),
    ...(init.signal === undefined ? {} : { signal: init.signal }),
  });
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

function classifyRows(rig: Rig): ShadowRecord[] {
  return readLog(rig.paths, rig.gw).filter(
    (r): r is ShadowRecord => r.kind === 'decision' && r.policy === '@classify',
  );
}

/** Hold every engine call until `release`; `entered` settles once the first call arrives. */
function block(engine: FakeEngine): { entered: Promise<void>; release: () => void } {
  const inner = engine.respond;
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  engine.respond = async (r, s) => {
    entered.resolve();
    await gate.promise;
    return inner(r, s);
  };
  return { entered: entered.promise, release: () => gate.resolve() };
}

describe('POST /v1/classify', () => {
  it('answers with the label and its probabilities, and no action', async () => {
    await withGateway(async (rig) => {
      const res = await classify(rig.gw, { ...BODY, harness: 'cli' });
      assert.equal(res.status, 200);
      const view = await json(res);
      assert.equal(view['answer'], 'positive');
      assert.deepEqual(view['probabilities'], { positive: 0.8, negative: 0.15, neutral: 0.05 });
      assert.equal(view['failedOpen'], false);
      assert.equal('action' in view, false);
      assert.equal('error' in view, false);
      assert.equal(classifyRows(rig).length, 1);
    });
  });

  it('refuses an invalid request with the parser message, and harness claude-code', async () => {
    await withGateway(async (rig) => {
      const one = await classify(rig.gw, { ...BODY, harness: 'cli', options: ['positive'] });
      assert.equal(one.status, 400);
      const { error } = await json(one);
      assert.match(String(error), /^options: must be a list of 2\.\.10 option ids$/);
      const hook = await classify(rig.gw, { ...BODY, harness: 'claude-code' });
      assert.equal(hook.status, 400);
      assert.match(String((await json(hook))['error']), /^harness: /);
      assert.equal(classifyRows(rig).length, 0);
    });
  });

  it('refuses harness mcp until mcp.classify is on; cli works either way', async () => {
    await withGateway(async (rig) => {
      const closed = await classify(rig.gw, BODY);
      assert.equal(closed.status, 403);
      assert.match(String((await json(closed))['error']), /mcp-classify on/);
      assert.equal((await classify(rig.gw, { ...BODY, harness: 'cli' })).status, 200);
      rig.store.update([{ path: ['mcp', 'classify'], value: true }]);
      assert.equal((await classify(rig.gw, BODY)).status, 200);
      assert.equal((await classify(rig.gw, { ...BODY, harness: 'cli' })).status, 200);
      assert.equal(classifyRows(rig).length, 3);
    });
  });

  it('needs the bearer token when one is set, but not the control token', async () => {
    const token = 'a-very-long-test-token';
    await withGateway(
      async (rig) => {
        const body = { ...BODY, harness: 'cli' };
        assert.equal((await classify(rig.gw, body)).status, 401);
        const ok = await classify(rig.gw, body, { headers: { authorization: `Bearer ${token}` } });
        assert.equal(ok.status, 200);
      },
      { LOCAL_DECIDER_TOKEN: token },
    );
  });

  it('answers 503 once classify requests in flight reach the cap', async () => {
    await withGateway(async (rig) => {
      const gate = block(rig.engine);
      const body = { ...BODY, harness: 'cli' };
      const cap = classifyInFlightMax(rig.gw.decider.slots);
      const pending = Array.from({ length: cap }, () => classify(rig.gw, body));
      while (rig.gw.decider.queueDepth < cap) {
        await tick();
      }
      const refused = await classify(rig.gw, body);
      assert.equal(refused.status, 503);
      assert.match(String((await json(refused))['error']), /too many classifications/);
      gate.release();
      const statuses = (await Promise.all(pending)).map((r) => r.status);
      assert.deepEqual(
        statuses,
        Array.from({ length: cap }, () => 200),
      );
      assert.equal(classifyRows(rig).length, cap);
    });
  });

  it('writes no row for a client that disconnects', async () => {
    await withGateway(async (rig) => {
      const gate = block(rig.engine);
      const client = new AbortController();
      const gone = classify(rig.gw, { ...BODY, harness: 'cli' }, { signal: client.signal });
      await gate.entered;
      client.abort();
      await assert.rejects(gone);
      // Let the gateway see the closed connection before the engine answers.
      await new Promise((resolve) => setTimeout(resolve, 100));
      gate.release();
      assert.equal((await classify(rig.gw, { ...BODY, harness: 'cli' })).status, 200);
      assert.equal(classifyRows(rig).length, 1);
    });
  });

  it('is not reachable as a policy decision', async () => {
    await withGateway(async (rig) => {
      const res = await fetch(`${rig.gw.url}/v1/decide/@classify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ harness: 'cli', input: { text: 'x' } }),
      });
      assert.equal(res.status, 404);
    });
  });
});
