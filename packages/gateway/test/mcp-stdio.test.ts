import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ShadowRecord, SystemOneResponse } from '@ziptie-soft/local-decider-core';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CLIENT_DEADLINE_GRACE_MS, type DecideRequestFn } from '../src/cli-support.ts';
import { stdioBackend } from '../src/mcp-stdio.ts';
import { createMcpServer, parseMcpPolicies } from '../src/mcp.ts';
import { startGateway, type Gateway } from '../src/runtime.ts';
import { FakeEngine, readLog, tempPaths, testConfig } from './helpers.ts';

const DECISION_TIMEOUT_MS = 300;

const ARGS = {
  question: 'What is the sentiment of this review?',
  options: ['positive', 'negative', 'neutral'],
  text: 'The keyboard is great.',
};

interface Rig {
  readonly gw: Gateway;
  readonly engine: FakeEngine;
  readonly paths: ReturnType<typeof tempPaths>;
  readonly client: Client;
}

/** What `local-decider mcp` sends: the bearer-only POST with the client deadline and signal. */
function gatewayRequest(gw: Gateway): DecideRequestFn {
  return (path, init) =>
    fetch(`${gw.url}${path}`, {
      method: init.method,
      headers: { 'content-type': 'application/json' },
      body: init.body,
      redirect: 'error',
      signal:
        init.signal === undefined
          ? AbortSignal.timeout(init.timeoutMs)
          : AbortSignal.any([init.signal, AbortSignal.timeout(init.timeoutMs)]),
    });
}

async function withStdio(classify: boolean, run: (rig: Rig) => Promise<void>): Promise<void> {
  const paths = tempPaths();
  const engine = new FakeEngine({
    positive: 0.8,
    negative: 0.15,
    neutral: 0.05,
    done: 0.7,
    needs_input: 0.2,
    stuck: 0.06,
    failed: 0.04,
  });
  const gw = await startGateway({
    config: testConfig({ mcp: { classify: true }, decisionTimeoutMs: DECISION_TIMEOUT_MS }),
    paths,
    engine,
    env: {},
  });
  const backend = stdioBackend({
    request: gatewayRequest(gw),
    listPolicies: async () => parseMcpPolicies(await (await fetch(`${gw.url}/v1/policies`)).json()),
    decisionTimeoutMs: DECISION_TIMEOUT_MS,
    refused: 'refused',
    classify,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(backend).connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  try {
    await run({ gw, engine, paths, client });
  } finally {
    await client.close();
    await gw.close();
  }
}

function text(result: unknown): string {
  return (result as { content: { text: string }[] }).content[0]?.text ?? '';
}

function classifyRows(rig: Rig): ShadowRecord[] {
  return readLog(rig.paths, rig.gw).filter(
    (r): r is ShadowRecord => r.kind === 'decision' && r.policy === '@classify',
  );
}

describe('stdio MCP backend', () => {
  it('lists classify and returns its view', async () => {
    await withStdio(true, async ({ client }) => {
      const tools = (await client.listTools()).tools.map((t) => t.name).toSorted();
      assert.deepEqual(tools, ['classify', 'decide', 'policies']);
      const result = await client.callTool({ name: 'classify', arguments: ARGS });
      assert.notEqual(result['isError'], true);
      const view = JSON.parse(text(result)) as Record<string, unknown>;
      assert.equal(view['answer'], 'positive');
      assert.deepEqual(view['probabilities'], { positive: 0.8, negative: 0.15, neutral: 0.05 });
    });
  });

  it('returns primary probabilities from decide', async () => {
    await withStdio(true, async ({ client }) => {
      const result = await client.callTool({
        name: 'decide',
        arguments: { policy: 'turn-outcome', input: { task: 't', history: 'h' } },
      });
      assert.notEqual(result['isError'], true);
      const view = JSON.parse(text(result)) as { primary?: Record<string, unknown> };
      assert.deepEqual(view.primary?.['probabilities'], {
        done: 0.7,
        needs_input: 0.2,
        stuck: 0.06,
        failed: 0.04,
      });
    });
  });

  it('does not offer classify when the local config leaves it off', async () => {
    await withStdio(false, async ({ client }) => {
      const tools = (await client.listTools()).tools.map((t) => t.name).toSorted();
      assert.deepEqual(tools, ['decide', 'policies']);
    });
  });

  it('gets the gateway deadline as a failed-open view, not a client abort', async () => {
    assert.ok(CLIENT_DEADLINE_GRACE_MS > DECISION_TIMEOUT_MS);
    await withStdio(true, async (rig) => {
      rig.engine.respond = (_r, s) =>
        new Promise<SystemOneResponse>((_resolve, reject) => {
          s.addEventListener('abort', () => reject(s.reason as Error), { once: true });
        });
      const result = await rig.client.callTool({ name: 'classify', arguments: ARGS });
      assert.notEqual(result['isError'], true);
      const view = JSON.parse(text(result)) as Record<string, unknown>;
      assert.equal(view['failedOpen'], true);
      assert.equal('answer' in view, false);
      const [row] = classifyRows(rig);
      assert.equal(row?.error, 'timeout');
    });
  });

  it('aborts the fetch on an explicit cancel and writes no row', async () => {
    await withStdio(true, async (rig) => {
      const inner = rig.engine.respond;
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      rig.engine.respond = async (r, s) => {
        entered.resolve();
        await gate.promise;
        return inner(r, s);
      };
      const cancel = new AbortController();
      const call = rig.client.callTool({ name: 'classify', arguments: ARGS }, undefined, {
        signal: cancel.signal,
      });
      await entered.promise;
      cancel.abort();
      await assert.rejects(call);
      // Let the gateway see the closed connection before the engine answers.
      await new Promise((resolve) => setTimeout(resolve, 100));
      gate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(classifyRows(rig).length, 0);
    });
  });
});
