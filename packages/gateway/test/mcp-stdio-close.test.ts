import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';

import type { AgentView } from '../src/explain.ts';
import type { McpModels } from '../src/isolated-contract.ts';
import {
  abortableBackend,
  connectMcpServer,
  gatedBackend,
  serveMcpStdio,
  type McpBackend,
} from '../src/mcp.ts';

const VIEW = { action: 'allow' } as unknown as AgentView;

function fakeBackend(decide: McpBackend['decide'] = async () => VIEW): McpBackend {
  return { decide, listPolicies: async () => [] };
}

const FAKE_MODELS: McpModels = {
  list: async () => ({ active: null, models: [] }),
  select: async () => {
    throw new Error('unused');
  },
};

async function tick(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

interface StdioRig {
  readonly stdin: PassThrough;
  readonly calls: { count: number };
  readonly served: { close(): Promise<void> };
}

async function serve(withOnClose = true, stdin = new PassThrough()): Promise<StdioRig> {
  const calls = { count: 0 };
  const served = await serveMcpStdio(fakeBackend(), {
    stdin,
    stdout: new PassThrough(),
    ...(withOnClose ? { onClose: () => (calls.count += 1) } : {}),
  });
  return { stdin, calls, served };
}

async function connect(backend: McpBackend): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await connectMcpServer(backend, serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  return client;
}

function text(result: unknown): string {
  return (result as { content: { text: string }[] }).content[0]?.text ?? '';
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const DECIDE_ARGS = { name: 'decide', arguments: { policy: 'p', input: {} } };

describe('serveMcpStdio close', () => {
  it('calls onClose once when stdin ends', async () => {
    const { stdin, calls, served } = await serve();
    stdin.end();
    stdin.resume();
    await tick();
    assert.equal(calls.count, 1);
    await served.close();
  });

  it('calls onClose once when stdin is destroyed', async () => {
    const { stdin, calls } = await serve();
    stdin.destroy();
    await tick();
    assert.equal(calls.count, 1);
  });

  it('calls onClose once for end then destroy', async () => {
    const { stdin, calls } = await serve();
    stdin.end();
    stdin.resume();
    await tick();
    stdin.destroy();
    await tick();
    assert.equal(calls.count, 1);
  });

  it('returns a close that resolves', async () => {
    const { served } = await serve();
    await served.close();
  });

  it('ends quietly without onClose', async () => {
    const { stdin, served } = await serve(false);
    assert.doesNotThrow(() => stdin.end());
    await tick();
    await served.close();
  });

  it('leaves no closed session on a reused stdin', async () => {
    const stdin = new PassThrough();
    const counts = (): number[] =>
      ['end', 'close', 'error'].map((name) => stdin.listenerCount(name));
    const before = counts();
    const first = await serve(true, stdin);
    await first.served.close();
    await first.served.close();
    assert.equal(first.calls.count, 1);
    const afterFirst = counts();
    assert.deepEqual(afterFirst.slice(0, 2), before.slice(0, 2));
    assert.ok((afterFirst[2] ?? 0) <= (before[2] ?? 0) + 1);
    const second = await serve(true, stdin);
    await second.served.close();
    assert.equal(second.calls.count, 1);
    assert.deepEqual(counts(), afterFirst);
    assert.doesNotThrow(() => stdin.emit('error', new Error('late')));
    stdin.end();
    stdin.resume();
    await tick();
    assert.equal(first.calls.count, 1);
    assert.equal(second.calls.count, 1);
  });

  it('calls onClose at connect when stdin already ended', async () => {
    const stdin = new PassThrough();
    stdin.destroy();
    await tick();
    const { calls } = await serve(true, stdin);
    assert.equal(calls.count, 1);
    await tick();
    assert.equal(calls.count, 1);
  });
});

describe('gatedBackend', () => {
  it('lists every tool before startup ends', async () => {
    const started = deferred<McpBackend>();
    const client = await connect(gatedBackend(started.promise, { classify: true, models: true }));
    const names = (await client.listTools()).tools.map((t) => t.name).toSorted();
    assert.deepEqual(names, ['classify', 'decide', 'models', 'policies', 'select_model']);
    const plain = await connect(gatedBackend(started.promise, { classify: false, models: true }));
    const plainNames = (await plain.listTools()).tools.map((t) => t.name).toSorted();
    assert.deepEqual(plainNames, ['decide', 'models', 'policies', 'select_model']);
  });

  it('holds a call until startup ends, then answers from the started backend', async () => {
    const started = deferred<McpBackend>();
    const client = await connect(gatedBackend(started.promise, { classify: false, models: true }));
    let settled = false;
    const call = client.callTool(DECIDE_ARGS).then((result) => {
      settled = true;
      return result;
    });
    await tick();
    await tick();
    assert.equal(settled, false);
    started.resolve({ ...fakeBackend(), models: FAKE_MODELS });
    const result = await call;
    assert.deepEqual(JSON.parse(text(result)), VIEW);
  });

  it('fails with a fixed text when startup failed', async () => {
    const started = deferred<McpBackend>();
    started.reject(new Error('/home/u/secret'));
    const client = await connect(gatedBackend(started.promise, { classify: false, models: false }));
    let message: string;
    try {
      const result = await client.callTool(DECIDE_ARGS);
      assert.equal(result['isError'], true);
      message = text(result);
    } catch (error) {
      message = (error as Error).message;
    }
    assert.match(message, /the isolated session did not start/);
    assert.equal(message.includes('/home'), false);
  });
});

describe('abortableBackend', () => {
  it('aborts the signal a call received when the outer signal aborts', async () => {
    const outer = new AbortController();
    let received: AbortSignal | undefined;
    const backend = abortableBackend(
      fakeBackend(
        async (_policy, _request, signal) =>
          new Promise<AgentView>((_resolve, reject) => {
            received = signal;
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          }),
      ),
      outer.signal,
    );
    const call = backend.decide('p', { harness: 'mcp', input: {} }, new AbortController().signal);
    assert.equal(received?.aborted, false);
    outer.abort();
    await assert.rejects(call, /aborted/);
    assert.equal(received?.aborted, true);
  });

  it('keeps classify and models absent when the backend has none', () => {
    const backend = abortableBackend(fakeBackend(), new AbortController().signal);
    assert.equal('classify' in backend, false);
    assert.equal('models' in backend, false);
  });
});
