import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Decider } from '../src/decider.ts';
import {
  IsolatedRefusal,
  type McpModelRequest,
  type McpModels,
  type McpModelsView,
  type McpSelectResult,
} from '../src/isolated-contract.ts';
import { registerModelTools } from '../src/mcp-models.ts';
import { connectMcpServer, deciderBackend, type McpBackend } from '../src/mcp.ts';
import { FakeEngine, tempLog } from './helpers.ts';

const VIEW: McpModelsView = {
  active: { engine: 'llama-vulkan', model: 'small', device: null, state: 'ready' },
  models: [
    { engine: 'llama-vulkan', model: 'small', label: 'Small', memoryGb: 2, recommended: true },
  ],
};

const RESULT: McpSelectResult = {
  selected: { engine: 'strands-decider', model: 'org/model-1', device: 'cpu' },
  state: 'selected',
};

interface FakeModels extends McpModels {
  readonly calls: { request: McpModelRequest; signal: AbortSignal }[];
}

function fakeModels(selectError?: Error): FakeModels {
  const calls: FakeModels['calls'] = [];
  return {
    calls,
    list: async () => VIEW,
    async select(request, signal) {
      calls.push({ request, signal });
      if (selectError !== undefined) {
        throw selectError;
      }
      return RESULT;
    },
  };
}

async function connect(models?: McpModels): Promise<Client> {
  const backend: McpBackend = {
    decide: async () => {
      throw new Error('unused');
    },
    listPolicies: async () => [],
    ...(models === undefined ? {} : { models }),
  };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await connectMcpServer(backend, serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  return client;
}

function text(result: unknown): string {
  return (result as { content: { text: string }[] }).content[0]?.text ?? '';
}

/** A call that fails as a JSON-RPC error or a tool error; true either way. */
async function fails(client: Client, args: Record<string, unknown>): Promise<boolean> {
  try {
    const result = await client.callTool({ name: 'select_model', arguments: args });
    return result['isError'] === true;
  } catch {
    return true;
  }
}

describe('MCP model tools', () => {
  it('are absent without a models backend', async () => {
    const client = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.equal(names.includes('models'), false);
    assert.equal(names.includes('select_model'), false);
  });

  it('are listed with their annotations, and models returns the view', async () => {
    const client = await connect(fakeModels());
    const tools = (await client.listTools()).tools;
    const models = tools.find((t) => t.name === 'models');
    const select = tools.find((t) => t.name === 'select_model');
    assert.deepEqual(models?.annotations, { readOnlyHint: true, openWorldHint: false });
    assert.deepEqual(select?.annotations, {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    const result = await client.callTool({ name: 'models', arguments: {} });
    assert.notEqual(result['isError'], true);
    assert.deepEqual(JSON.parse(text(result)), VIEW);
  });

  it('refuses arguments outside the schema without calling select', async () => {
    const fake = fakeModels();
    const client = await connect(fake);
    const bad: Record<string, unknown>[] = [
      { engine: 'systemone-remote', model: 'm' },
      { engine: 'fastflowlm', model: 'm' },
      { engine: 'llama-vulkan', model: 'a b' },
      { engine: 'llama-vulkan', model: 'a;b' },
      { engine: 'llama-vulkan', model: 'a'.repeat(301) },
      { engine: 'strands-decider', model: 'm', device: 'tpu' },
    ];
    for (const args of bad) {
      assert.equal(await fails(client, args), true, JSON.stringify(args).slice(0, 80));
    }
    assert.deepEqual(fake.calls, []);
  });

  it("returns the switch result and passes the call's signal", async () => {
    const fake = fakeModels();
    const client = await connect(fake);
    const result = await client.callTool({
      name: 'select_model',
      arguments: { engine: 'strands-decider', model: 'org/model-1', device: 'cpu' },
    });
    assert.notEqual(result['isError'], true);
    assert.deepEqual(JSON.parse(text(result)), RESULT);
    assert.equal(fake.calls.length, 1);
    assert.deepEqual(fake.calls[0]?.request, {
      engine: 'strands-decider',
      model: 'org/model-1',
      device: 'cpu',
    });
    assert.ok(fake.calls[0]?.signal instanceof AbortSignal);
  });

  it('omits an absent device from the request', async () => {
    const fake = fakeModels();
    const client = await connect(fake);
    await client.callTool({
      name: 'select_model',
      arguments: { engine: 'llama-vulkan', model: 'small' },
    });
    assert.deepEqual(fake.calls[0]?.request, { engine: 'llama-vulkan', model: 'small' });
  });

  it('shows a refusal message as is', async () => {
    const message = 'needs ~9 GB; isolated mode allows ~6 GB';
    const client = await connect(fakeModels(new IsolatedRefusal(message)));
    const result = await client.callTool({
      name: 'select_model',
      arguments: { engine: 'llama-vulkan', model: 'big' },
    });
    assert.equal(result['isError'], true);
    assert.equal(text(result), message);
  });

  it('hides any other error behind a fixed text', async () => {
    const client = await connect(
      fakeModels(new Error('ENOENT: /home/u/.local/share/local-decider/x')),
    );
    const result = await client.callTool({
      name: 'select_model',
      arguments: { engine: 'llama-vulkan', model: 'big' },
    });
    assert.equal(result['isError'], true);
    assert.equal(text(result), 'could not switch the model');
    assert.equal(text(result).includes('/home'), false);
  });

  it('throws a message-only error that keeps no cause', async () => {
    type Handler = (args: unknown, extra: { signal: AbortSignal }) => Promise<unknown>;
    const handlers = new Map<string, Handler>();
    const server = {
      registerTool: (name: string, _config: unknown, handler: Handler) => {
        handlers.set(name, handler);
      },
    } as unknown as McpServer;
    registerModelTools(server, fakeModels(new Error('ENOENT: /home/u/secret')));
    const select = handlers.get('select_model');
    assert.ok(select !== undefined);
    const error = await select(
      { engine: 'llama-vulkan', model: 'big' },
      { signal: new AbortController().signal },
    ).then(
      () => assert.fail('select did not fail'),
      (caught: unknown) => caught,
    );
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'could not switch the model');
    assert.equal(error.cause, undefined);
  });

  it('are never offered by the decider backend', () => {
    const decider = new Decider({
      engine: new FakeEngine(),
      policies: new Map(),
      log: tempLog(),
      decisionTimeoutMs: 2000,
    });
    assert.equal('models' in deciderBackend(decider), false);
  });
});
