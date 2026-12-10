import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mcpOpen, parsePolicy } from '@ziptie-soft/local-decider-core';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { MemoryConfigStore } from '../src/config-file.ts';
import { Decider } from '../src/decider.ts';
import {
  connectMcpServer,
  createMcpServer,
  deciderBackend,
  parseMcpPolicies,
  policyInfo,
  type McpBackend,
} from '../src/mcp.ts';
import { defaultPolicyDir, type LoadedPolicy } from '../src/policies.ts';
import { startGateway } from '../src/runtime.ts';
import { FakeEngine, tempLog, tempPaths, testConfig } from './helpers.ts';

function policy(id: string, extra = ''): ReturnType<typeof parsePolicy> {
  return parsePolicy(`
id: ${id}
version: 2
description: ${id} test
${extra}
state:
  maxTokens: 1000
  sections:
    - { label: Request, from: request }
questions:
  verdict:
    type: choice
    instructions: Judge.
    criteria: { allow: allow, ask: ask }
rules:
  - when: { question: verdict, answer: allow, minProbability: 0.8 }
    action: allow
default: ask
`);
}

const POLICIES = [
  policy('permission', 'mcp: false'),
  policy('command-risk', 'mcp: false'),
  policy('turn-outcome'),
];

async function connect(called: string[]): Promise<Client> {
  const backend: McpBackend = {
    async decide(id) {
      called.push(id);
      return {
        decisionId: 'd',
        policy: id,
        action: 'allow',
        enforced: false,
        failedOpen: false,
        truncated: false,
      };
    },
    listPolicies: async () => POLICIES.map(policyInfo),
  };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(backend).connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  return client;
}

function text(result: unknown): string {
  return (result as { content: { text: string }[] }).content[0]?.text ?? '';
}

describe('MCP tools', () => {
  it('refuses policies that harness hooks enforce', async () => {
    const called: string[] = [];
    const client = await connect(called);
    for (const id of ['permission', 'command-risk']) {
      const result = await client.callTool({
        name: 'decide',
        arguments: { policy: id, input: { request: 'ls' } },
      });
      assert.equal(result['isError'], true);
      assert.match(text(result), /not available through MCP/);
    }
    assert.deepEqual(called, []);
  });

  it('runs other policies', async () => {
    const called: string[] = [];
    const client = await connect(called);
    const result = await client.callTool({
      name: 'decide',
      arguments: { policy: 'turn-outcome', input: { request: 'x' } },
    });
    assert.notEqual(result['isError'], true);
    assert.deepEqual(called, ['turn-outcome']);
  });

  it("keeps the reserved facts key out of a policy's input keys", () => {
    const base = policy('with-facts');
    const withFacts = {
      ...base,
      state: {
        ...base.state,
        sections: [
          { label: 'Call facts', from: 'facts', keep: 'head' as const, critical: false },
          ...base.state.sections,
        ],
      },
    };
    assert.deepEqual(policyInfo(withFacts).inputKeys, ['request']);
  });

  it('lists only open policies, with questions and options but no thresholds', async () => {
    const client = await connect([]);
    const raw = text(await client.callTool({ name: 'policies', arguments: {} }));
    const listed = JSON.parse(raw) as { id: string; questions: Record<string, unknown> }[];
    assert.deepEqual(
      listed.map((p) => p.id),
      ['turn-outcome'],
    );
    assert.deepEqual((listed[0] as { inputKeys?: string[] }).inputKeys, ['request']);
    assert.deepEqual(listed[0]?.questions, {
      verdict: { instructions: 'Judge.', options: ['allow', 'ask'] },
    });
    assert.doesNotMatch(raw, /minProbability|threshold|rules|precedent|calibration/i);
  });

  it('returns the agent projection, not the full decision', async () => {
    const client = await connect([]);
    const result = await client.callTool({
      name: 'decide',
      arguments: { policy: 'turn-outcome', input: { request: 'x' } },
    });
    assert.deepEqual(JSON.parse(text(result)), {
      decisionId: 'd',
      policy: 'turn-outcome',
      action: 'allow',
      enforced: false,
      failedOpen: false,
      truncated: false,
    });
  });

  it('annotates decide as writing to the log and policies as read-only', async () => {
    const client = await connect([]);
    const tools = (await client.listTools()).tools;
    const decide = tools.find((t) => t.name === 'decide');
    assert.deepEqual(decide?.annotations, {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    assert.doesNotMatch(decide?.description ?? '', /a calibrated confidence/);
    assert.equal(tools.find((t) => t.name === 'policies')?.annotations?.readOnlyHint, true);
  });

  it('defaults mcp to true', () => {
    assert.equal(mcpOpen(policy('plain')), true);
    assert.equal(mcpOpen(policy('closed', 'mcp: false')), false);
  });

  it('fails closed when an older gateway omits the mcp flag', async () => {
    const old = [{ id: 'turn-outcome', description: 'd', questions: {} }, 'junk', null];
    const parsed = parseMcpPolicies(old);
    assert.deepEqual(
      parsed.map((p) => [p.id, p.mcp]),
      [['turn-outcome', false]],
    );
    assert.deepEqual(parseMcpPolicies({ not: 'an array' }), []);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer({
      decide: async () => assert.fail('must not run'),
      listPolicies: async () => parsed,
    }).connect(serverSide);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientSide);
    const result = await client.callTool({
      name: 'decide',
      arguments: { policy: 'turn-outcome', input: {} },
    });
    assert.equal(result['isError'], true);
    assert.match(text(result), /predates the mcp flag/);
  });
});

describe('MCP policies tool on the in-process decider', () => {
  it('lists a policy by its active variant: closed variant hides it, the default shows it', async () => {
    const source = '<test>';
    const base = policy('routing');
    const closed = policy('routing-closed', 'variantOf: routing\nmcp: false');
    const policies = new Map<string, LoadedPolicy>([
      ['routing', { policy: base, mode: 'shadow', source }],
      ['routing-closed', { policy: closed, mode: 'shadow', source }],
    ]);
    const decider = new Decider({
      engine: new FakeEngine(),
      policies,
      log: tempLog(),
      decisionTimeoutMs: 2000,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(deciderBackend(decider)).connect(serverSide);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientSide);
    const listed = async (): Promise<string[]> =>
      (
        JSON.parse(text(await client.callTool({ name: 'policies', arguments: {} }))) as {
          id: string;
        }[]
      ).map((p) => p.id);

    assert.deepEqual(await listed(), ['routing']);
    assert.equal(decider.setVariant('routing', 'routing-closed'), true);
    assert.deepEqual(await listed(), []);
    const refused = await client.callTool({
      name: 'decide',
      arguments: { policy: 'routing', input: { request: 'x' } },
    });
    assert.equal(refused['isError'], true);
    assert.equal(decider.setVariant('routing', 'routing'), true);
    assert.deepEqual(await listed(), ['routing']);
  });
});

describe('MCP decide tool on the in-process decider', () => {
  it('shows probabilities for an open policy and refuses a closed active variant', async () => {
    const source = join(defaultPolicyDir(), 'turn-outcome.yaml');
    const turnOutcome = parsePolicy(readFileSync(source, 'utf8'));
    const policies = new Map<string, LoadedPolicy>([
      ['turn-outcome', { policy: turnOutcome, mode: 'shadow', source }],
      ['routing', { policy: policy('routing'), mode: 'shadow', source }],
      [
        'routing-closed',
        {
          policy: policy('routing-closed', 'variantOf: routing\nmcp: false'),
          mode: 'shadow',
          source,
        },
      ],
    ]);
    const decider = new Decider({
      engine: new FakeEngine({ done: 0.7, needs_input: 0.2, stuck: 0.06, failed: 0.04 }),
      policies,
      log: tempLog(),
      decisionTimeoutMs: 2000,
    });
    assert.equal(decider.setVariant('routing', 'routing-closed'), true);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(deciderBackend(decider)).connect(serverSide);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientSide);

    const result = await client.callTool({
      name: 'decide',
      arguments: { policy: 'turn-outcome', input: { task: 't', history: 'h' } },
    });
    assert.notEqual(result['isError'], true);
    const view = JSON.parse(text(result)) as { primary?: Record<string, unknown> };
    assert.equal(view.primary?.['answer'], 'done');
    assert.deepEqual(view.primary?.['probabilities'], {
      done: 0.7,
      needs_input: 0.2,
      stuck: 0.06,
      failed: 0.04,
    });

    const closed = await client.callTool({
      name: 'decide',
      arguments: { policy: 'routing', input: { request: 'x' } },
    });
    assert.equal(closed['isError'], true);
  });
});

const CLASSIFY_ARGS = {
  question: 'What is the sentiment of this review?',
  options: ['positive', 'negative', 'neutral'],
  text: 'The keyboard is great.',
};

async function classifyClient(options?: { classify: boolean }): Promise<Client> {
  const decider = new Decider({
    engine: new FakeEngine({ positive: 0.8, negative: 0.15, neutral: 0.05 }),
    policies: new Map(),
    log: tempLog(),
    decisionTimeoutMs: 2000,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await connectMcpServer(deciderBackend(decider, options), serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  return client;
}

describe('MCP classify tool', () => {
  it('is neither listed nor callable unless the backend offers it', async () => {
    const off = await classifyClient();
    assert.ok(!(await off.listTools()).tools.some((t) => t.name === 'classify'));
    const refused = await off.callTool({ name: 'classify', arguments: CLASSIFY_ARGS });
    assert.equal(refused['isError'], true);

    const on = await classifyClient({ classify: true });
    const tool = (await on.listTools()).tools.find((t) => t.name === 'classify');
    assert.ok(tool !== undefined);
    assert.equal(tool.annotations?.readOnlyHint, false);
  });

  it('returns the classify view for a valid call', async () => {
    const client = await classifyClient({ classify: true });
    const result = await client.callTool({ name: 'classify', arguments: CLASSIFY_ARGS });
    assert.notEqual(result['isError'], true);
    const view = JSON.parse(text(result)) as Record<string, unknown>;
    assert.equal(view['answer'], 'positive');
    assert.deepEqual(view['probabilities'], { positive: 0.8, negative: 0.15, neutral: 0.05 });
    assert.equal(view['failedOpen'], false);
  });

  it('refuses an extra key instead of dropping it, without echoing the key', async () => {
    const client = await classifyClient({ classify: true });
    const result = await client.callTool({
      name: 'classify',
      arguments: { ...CLASSIFY_ARGS, extra_probe_key: 1 },
    });
    assert.equal(result['isError'], true);
    assert.match(text(result), /invalid classify request: arguments: only question/);
    assert.ok(!text(result).includes('extra_probe_key'));
  });

  it('refuses 12 criteria with secret-looking keys without echoing any of them', async () => {
    const client = await classifyClient({ classify: true });
    const keys = Array.from({ length: 12 }, (_, i) => `AKIA${String(i).padStart(16, 'Z')}`);
    const result = await client.callTool({
      name: 'classify',
      arguments: { ...CLASSIFY_ARGS, criteria: Object.fromEntries(keys.map((k) => [k, 1])) },
    });
    assert.equal(result['isError'], true);
    for (const key of keys) {
      assert.ok(!text(result).includes(key));
    }
  });

  it('refuses 11 options', async () => {
    const client = await classifyClient({ classify: true });
    const options = Array.from({ length: 11 }, (_, i) => `o${String(i)}`);
    const result = await client.callTool({
      name: 'classify',
      arguments: { ...CLASSIFY_ARGS, options },
    });
    assert.equal(result['isError'], true);
    assert.match(text(result), /options: /);
  });

  it('lists the tool over /mcp HTTP only while mcp.classify is on', async () => {
    const config = testConfig();
    const store = new MemoryConfigStore(config);
    const gw = await startGateway({
      config,
      store,
      paths: tempPaths(),
      engine: new FakeEngine(),
      env: {},
    });
    try {
      const tools = async (): Promise<string[]> => {
        const res = await fetch(`${gw.url}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'accept': 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        const body = (await res.json()) as { result: { tools: { name: string }[] } };
        return body.result.tools.map((t) => t.name).toSorted();
      };
      assert.deepEqual(await tools(), ['decide', 'policies']);
      store.update([{ path: ['mcp', 'classify'], value: true }]);
      assert.deepEqual(await tools(), ['classify', 'decide', 'policies']);
      store.update([{ path: ['mcp', 'classify'], value: false }]);
      assert.deepEqual(await tools(), ['decide', 'policies']);
    } finally {
      await gw.close();
    }
  });
});
