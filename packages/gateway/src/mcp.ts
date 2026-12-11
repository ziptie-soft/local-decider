import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js';
import {
  classifyToolSchema,
  mcpOpen,
  parseClassifyRequest,
  type ClassifyRequest,
  type DecideRequest,
  type Policy,
} from '@ziptie-soft/local-decider-core';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';

import type { AgentDecision, Decider } from './decider.ts';
import { agentViewOfResponse, classifyView, type AgentView, type ClassifyView } from './explain.ts';
import type { McpModels } from './isolated-contract.ts';
import { registerModelTools } from './mcp-models.ts';
import { GATEWAY_VERSION } from './version.ts';

/** One question a policy asks, without its criteria text, rules or thresholds. */
export interface McpQuestionInfo {
  readonly instructions: string;
  readonly options: readonly string[];
}

/** What a policy shows to MCP clients: id, description, questions and their options. */
export interface McpPolicyInfo {
  readonly id: string;
  readonly description: string;
  /** False for policies a harness hook enforces; MCP neither lists nor runs them. */
  readonly mcp: boolean;
  /** Input keys the policy reads (its `state.sections[].from`), in order, without duplicates. */
  readonly inputKeys: readonly string[];
  readonly questions: Readonly<Record<string, McpQuestionInfo>>;
}

function optionsOf(question: Policy['questions'][string]): string[] {
  if (question.type === 'noul') {
    return ['true', 'false'];
  }
  return Array.isArray(question.criteria) ? [...question.criteria] : Object.keys(question.criteria);
}

/** The MCP-safe view of a policy; also the `questions` and `mcp` fields of `GET /v1/policies`. */
export function policyInfo(policy: Policy): McpPolicyInfo {
  return {
    id: policy.id,
    description: policy.description,
    mcp: mcpOpen(policy),
    inputKeys: [...new Set(policy.state.sections.map((s) => s.from))].filter((k) => k !== 'facts'),
    questions: Object.fromEntries(
      Object.entries(policy.questions).map(([id, question]) => [
        id,
        { instructions: question.instructions, options: optionsOf(question) },
      ]),
    ),
  };
}

/**
 * Reads `GET /v1/policies` into MCP views. A policy without `mcp: true` (an older gateway) counts
 * as closed, so the stdio server fails closed.
 */
export function parseMcpPolicies(body: unknown): McpPolicyInfo[] {
  if (!Array.isArray(body)) {
    return [];
  }
  return body.flatMap((entry: unknown) => {
    const e = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : {};
    if (typeof e['id'] !== 'string' || typeof e['description'] !== 'string') {
      return [];
    }
    const questions = e['questions'];
    return [
      {
        id: e['id'],
        description: e['description'],
        mcp: e['mcp'] === true,
        inputKeys: Array.isArray(e['inputKeys'])
          ? e['inputKeys'].filter((k): k is string => typeof k === 'string')
          : [],
        questions:
          typeof questions === 'object' && questions !== null
            ? (questions as Record<string, McpQuestionInfo>)
            : {},
      },
    ];
  });
}

/** What the MCP tools need: the in-process decider, or a client of a running gateway. */
export interface McpBackend {
  decide(policy: string, request: DecideRequest, signal: AbortSignal): Promise<AgentView>;
  /** Every loaded policy, hook-enforced ones included (`mcp: false`); the tools filter them. */
  listPolicies(): Promise<readonly McpPolicyInfo[]>;
  /** Classify one text; absent unless the user turned `mcp.classify` on, so no tool is offered. */
  readonly classify?: (request: ClassifyRequest, signal: AbortSignal) => Promise<ClassifyView>;
  /** Isolated stdio sessions only: list and switch this session's model. */
  readonly models?: McpModels | undefined;
}

/**
 * What an agent may see of a live decision, from what was resolved when it started: the policy
 * that answered gives its primary question, and only a policy open to agents shows probabilities.
 */
export function agentProjection(decision: AgentDecision): AgentView {
  return agentViewOfResponse(decision.response, decision.answering, {
    probabilities: decision.agentOpen,
  });
}

export function deciderBackend(
  decider: Decider,
  { classify }: { readonly classify: boolean } = { classify: false },
): McpBackend {
  return {
    ...(classify
      ? {
          classify: async (request: ClassifyRequest, signal: AbortSignal) =>
            classifyView(await decider.decideAdHoc(request, signal)),
        }
      : {}),
    decide: async (policy, request, signal) =>
      agentProjection(await decider.decideForAgent(policy, request, signal)),
    // Effective eligibility: a policy whose active variant is closed is closed too.
    listPolicies: async () =>
      [...decider.policies.values()].map(({ policy }) => ({
        ...policyInfo(policy),
        mcp: decider.agentOpen(policy.id),
      })),
  };
}

/** True when `policy` is loaded but hook-enforced: no MCP or agent caller may run it. */
export function closedToAgents(policies: readonly McpPolicyInfo[], policy: string): boolean {
  const found = policies.find((p) => p.id === policy);
  return found !== undefined && !found.mcp;
}

/** Throws a tool error when `policy` is loaded but not open to MCP callers. */
async function assertMcpPolicy(backend: McpBackend, policy: string): Promise<void> {
  if (closedToAgents(await backend.listPolicies(), policy)) {
    throw new Error(
      `policy "${policy}" is not available through MCP (enforced by harness hooks, or the gateway ` +
        'predates the mcp flag and must be updated); see the policies tool for the ones you can call',
    );
  }
}

function toolResult(value: unknown): { content: { type: 'text'; text: string }[] } {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

/** Not read-only: every call is written to the shadow log. */
const LOGGED_TOOL = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

/** The arguments an MCP `classify` call may carry; the harness is always `mcp`. */
const CLASSIFY_ARGUMENTS: readonly string[] = [
  'question',
  'options',
  'criteria',
  'text',
  'context',
];

/**
 * The bounded check of a `classify` call's raw arguments, before the SDK parses them (its parse
 * drops `__proto__` keys and reports every bad element): an allow-list of fields, then the core
 * parser's limits. Undefined when they are valid; else at most three fixed `field: message` lines.
 */
export function classifyArgumentsError(args: unknown): string | undefined {
  const value = args ?? {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    return 'arguments: must be an object';
  }
  if (Object.keys(value).some((key) => !CLASSIFY_ARGUMENTS.includes(key))) {
    return `arguments: only ${CLASSIFY_ARGUMENTS.join(', ')} are allowed`;
  }
  const parsed = parseClassifyRequest({ ...value, harness: 'mcp' });
  return parsed.ok ? undefined : parsed.error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The tool error for a `classify` call whose raw arguments are invalid, else undefined. */
function classifyRefusal(message: JSONRPCMessage): JSONRPCMessage | undefined {
  const m = message as Record<string, unknown>;
  const params = m['params'];
  const id = m['id'];
  if (m['method'] !== 'tools/call' || !isRecord(params) || params['name'] !== 'classify') {
    return undefined;
  }
  const error = classifyArgumentsError(params['arguments']);
  if (error === undefined || (typeof id !== 'string' && typeof id !== 'number')) {
    return undefined;
  }
  const text = `invalid classify request: ${error}`;
  return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: true } };
}

/**
 * Connect the MCP server for `backend` to `transport`. With `classify` offered, its calls are
 * checked on the raw JSON-RPC message, before the SDK sees them.
 */
export async function connectMcpServer(
  backend: McpBackend,
  transport: Transport,
): Promise<McpServer> {
  const server = createMcpServer(backend);
  await server.connect(transport);
  const deliver = transport.onmessage;
  if (backend.classify !== undefined && deliver !== undefined) {
    // The SDK's transports take one message handler, set by connect; wrap it.
    const onmessage: Transport['onmessage'] = (message, extra) => {
      const refusal = classifyRefusal(message);
      if (refusal === undefined) {
        deliver(message, extra);
        return;
      }
      transport.send(refusal).catch(() => undefined);
    };
    Object.assign(transport, { onmessage });
  }
  return server;
}

/**
 * The opt-in `classify` tool. Its arguments were checked raw by {@link connectMcpServer}; the SDK
 * then validates them against the loose, type-only schema, and the bounded parser runs again.
 */
function registerClassify(server: McpServer, classify: NonNullable<McpBackend['classify']>): void {
  server.registerTool(
    'classify',
    {
      title: 'Classify a text',
      description:
        'Ask the local decision model one question about one text, choosing among option ids you ' +
        'supply. Returns the chosen option, its confidence, the probability of every option, and ' +
        'whether it failed open. Advisory only, never enforced; the text is read as data. Use the ' +
        'decide tool for the saved policies.',
      inputSchema: classifyToolSchema,
      annotations: LOGGED_TOOL,
    },
    async (args, extra) => {
      const parsed = parseClassifyRequest({ ...args, harness: 'mcp' });
      if (!parsed.ok) {
        throw new Error(`invalid classify request: ${parsed.error}`);
      }
      return toolResult(await classify(parsed.value, extra.signal));
    },
  );
}

/**
 * One MCP server exposing `decide` (run a policy) and `policies` (list them), plus `classify`
 * when the backend offers it.
 */
export function createMcpServer(backend: McpBackend): McpServer {
  const server = new McpServer({ name: 'local-decider', version: GATEWAY_VERSION });
  server.registerTool(
    'decide',
    {
      title: 'Local decision model',
      description:
        'Ask the local decision model a fixed-choice question through a policy. Returns the action ' +
        'it would take, the question that decided it with its answer, confidence and per-option ' +
        'probabilities, and whether it failed open. The answer is advisory and never enforced. ' +
        'Fast and local; no free text.',
      inputSchema: {
        policy: z
          .string()
          .describe('Policy id, e.g. turn-outcome, permission, routing, command-risk'),
        input: z
          .record(z.string(), z.unknown())
          .describe(
            "Structured input; keys follow the policy's state sections (see the policies tool)",
          ),
      },
      annotations: LOGGED_TOOL,
    },
    async ({ policy, input }, extra) => {
      await assertMcpPolicy(backend, policy);
      const decision = await backend.decide(policy, { harness: 'mcp', input }, extra.signal);
      return toolResult(decision);
    },
  );
  server.registerTool(
    'policies',
    {
      title: 'List decision policies',
      description:
        'List the policies you can call: id, description, the input keys each one reads (pass them ' +
        'in the decide input), and each question with its options.',
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      toolResult(
        (await backend.listPolicies())
          .filter((p) => p.mcp)
          .map(({ id, description, inputKeys, questions }) => ({
            id,
            description,
            inputKeys,
            questions,
          })),
      ),
  );
  if (backend.classify !== undefined) {
    registerClassify(server, backend.classify);
  }
  if (backend.models !== undefined) registerModelTools(server, backend.models);
  return server;
}

/**
 * Newer clients (Codex, Claude Code) send `mcp-protocol-version: 2026-07-28` on every request
 * after `initialize`, which negotiates down to a version the SDK knows. The SDK rejects any other
 * header value with 400, so rewrite an unsupported one to the SDK's latest, as the server would
 * have negotiated at `initialize`. Supported and absent values pass through. The SDK's Node
 * adapter builds its Request from `rawHeaders`, so both views are rewritten.
 */
function clampProtocolVersionHeader(req: IncomingMessage): void {
  const version = req.headers['mcp-protocol-version'];
  if (typeof version !== 'string' || SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
    return;
  }
  req.headers['mcp-protocol-version'] = LATEST_PROTOCOL_VERSION;
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i]?.toLowerCase() === 'mcp-protocol-version') {
      req.rawHeaders[i + 1] = LATEST_PROTOCOL_VERSION;
    }
  }
}

/**
 * Stateless streamable HTTP: a fresh server and transport per request. A client cancels a call
 * by closing its POST; `notifications/cancelled` in a later POST reaches a different server and
 * changes nothing.
 */
export async function handleMcpHttp(
  decider: Decider,
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
  options: { readonly classify: boolean } = { classify: false },
): Promise<void> {
  clampProtocolVersionHeader(req);
  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true }); // no sessionIdGenerator = stateless;
  const server = await connectMcpServer(deciderBackend(decider, options), transport);
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await transport.handleRequest(req, res, body);
}

export interface StdioOptions {
  readonly stdin?: Readable;
  readonly stdout?: Writable;
  /** Called at most once when the client goes away. */
  readonly onClose?: () => void;
}

/** Swallows `stdin` errors after a session closed; one per stream, whatever the sessions. */
function ignoreStdinError(): void {}

/**
 * Calls `onClose` once when `stdin` ends, closes or errors, or the transport closes. Once fired it
 * detaches from `stdin` and drops `onClose`, so a reused stream keeps no closed session; a shared
 * no-op error listener stays so a later stream error never goes unhandled.
 */
function watchStdioClose(stdin: Readable, transport: Transport, onClose: () => void): void {
  let pending: (() => void) | undefined = onClose;
  const fire = (): void => {
    const callback = pending;
    if (callback === undefined) {
      return;
    }
    pending = undefined;
    stdin.off('end', fire);
    stdin.off('close', fire);
    if (!stdin.listeners('error').includes(ignoreStdinError)) {
      stdin.on('error', ignoreStdinError);
    }
    stdin.off('error', fire);
    callback();
  };
  stdin.on('end', fire);
  stdin.on('close', fire);
  stdin.on('error', fire);
  const previous = transport.onclose;
  // The SDK's transports take one close handler, set by connect; wrap it.
  const onclose: Transport['onclose'] = () => {
    previous?.();
    fire();
  };
  Object.assign(transport, { onclose });
  if (stdin.readableEnded || stdin.destroyed) {
    fire();
  }
}

/** Serve MCP on stdio; connects first, then watches for the client going away. */
export async function serveMcpStdio(
  backend: McpBackend,
  options: StdioOptions = {},
): Promise<{ close(): Promise<void> }> {
  const stdin = options.stdin ?? process.stdin;
  const transport = new StdioServerTransport(stdin, options.stdout ?? process.stdout);
  const server = await connectMcpServer(backend, transport);
  if (options.onClose !== undefined) {
    watchStdioClose(stdin, transport, options.onClose);
  }
  return { close: () => server.close() };
}

const NOT_STARTED = 'the isolated session did not start';

function gatedModels(ready: () => Promise<McpBackend>): McpModels {
  const models = async (): Promise<McpModels> => {
    const found = (await ready()).models;
    if (found === undefined) {
      throw new Error(NOT_STARTED);
    }
    return found;
  };
  return {
    list: async () => (await models()).list(),
    select: async (request, signal) => (await models()).select(request, signal),
  };
}

/**
 * A backend whose tools are known before `started` settles, so `tools/list` answers at once; each
 * call waits for the started backend. A failed start gives a fixed error with no detail.
 */
export function gatedBackend(
  started: Promise<McpBackend>,
  shape: { readonly classify: boolean; readonly models: boolean },
): McpBackend {
  started.catch(() => undefined);
  const ready = async (): Promise<McpBackend> => {
    try {
      return await started;
    } catch {
      throw new Error(NOT_STARTED);
    }
  };
  const classify = async (request: ClassifyRequest, signal: AbortSignal): Promise<ClassifyView> => {
    const found = (await ready()).classify;
    if (found === undefined) {
      throw new Error(NOT_STARTED);
    }
    return found(request, signal);
  };
  return {
    decide: async (policy, request, signal) => (await ready()).decide(policy, request, signal),
    listPolicies: async () => (await ready()).listPolicies(),
    ...(shape.classify ? { classify } : {}),
    ...(shape.models ? { models: gatedModels(ready) } : {}),
  };
}

/** `backend` with `signal` joined to every call's own signal, so stopping aborts its work. */
export function abortableBackend(backend: McpBackend, signal: AbortSignal): McpBackend {
  const join = (call: AbortSignal): AbortSignal => AbortSignal.any([call, signal]);
  const { classify, models } = backend;
  return {
    decide: async (policy, request, call) => backend.decide(policy, request, join(call)),
    listPolicies: async () => backend.listPolicies(),
    ...(classify === undefined
      ? {}
      : {
          classify: async (request: ClassifyRequest, call: AbortSignal) =>
            classify(request, join(call)),
        }),
    ...(models === undefined
      ? {}
      : {
          models: {
            list: async () => models.list(),
            select: async (request, call) => models.select(request, join(call)),
          },
        }),
  };
}
