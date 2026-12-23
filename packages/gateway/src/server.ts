import {
  CALL_ID,
  HARNESSES,
  parseClassifyRequest,
  PERMISSION_MODES,
  policyRoutes,
  redactSecrets,
  SCOPES,
  type DecideCall,
  type DecideTurn,
  type DecideRequest,
  type DecisionModels,
  type OutcomeRecord,
  type SystemOneRequest,
  type UsageRecord,
} from '@ziptie-soft/local-decider-core';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir, totalmem } from 'node:os';

import { BenchmarkError, parseBenchmarkRequest } from './benchmark-job.ts';
import { policySelectionSchema, type GatewayConfig, type PolicySelection } from './config.ts';
import { ClosedToAgentsError, UnknownPolicyError, type Decider } from './decider.ts';
import { decisionsResponse } from './decisions-api.ts';
import { DownloadError } from './downloads.ts';
import { EngineBusyError } from './engine-busy.ts';
import {
  EngineSwitchError,
  parseLifecycle,
  parseMode,
  parsePathUpdate,
  parseSelection,
  parseSelectionMode,
  parseThresholds,
  parseVariant,
  type EngineControl,
} from './engine-control.ts';
import { UpgradeRefusedError } from './engine-upgrade-job.ts';
import type { EngineFailure } from './engines/failure.ts';
import { allModels } from './engines/registry.ts';
import type { EngineHealth } from './engines/types.ts';
import { classifyView, type AgentView } from './explain.ts';
import { TokenBucket, UNVERIFIED_BURST, UNVERIFIED_PER_MINUTE, validOutcome } from './ingest.ts';
import type { LogStore } from './log-store.ts';
import { agentProjection, closedToAgents, handleMcpHttp, policyInfo } from './mcp.ts';
import { modelFits } from './models.ts';
import { DEFAULT_CHOICE, healthPolicies, policyListFields } from './policy-models.ts';
import { reviewResponse } from './review-api.ts';
import { withConfiguredRoutes, withRoute } from './routing.ts';
import type { Pricing } from './savings.ts';
import { settingsHandler } from './settings-routes.ts';
import { parseDays, parseHours } from './stats-job.ts';
import { StatsFailedError, StatsService, StatsTimeoutError } from './stats-service.ts';
import { GATEWAY_VERSION } from './version.ts';

const MAX_BODY_BYTES = 256 * 1024;

export interface ServerOptions {
  readonly decider: Decider;
  readonly log: LogStore;
  /** Required bearer token, or undefined for loopback-only no-auth mode. */
  readonly token?: string | undefined;
  /** Private token for authenticating outcome reports from Paseo. */
  readonly reportToken?: string | undefined;
  /** Required as `x-local-decider-control` on control routes unless `token` is set (S4). */
  readonly controlToken?: string | undefined;
  /** Runtime model switching; absent in tests that inject an engine. */
  readonly engineControl?: EngineControl | undefined;
  /** Optional price table: stats then add dollar estimates to token savings. */
  readonly pricing?: Pricing | undefined;
  /** Live settings (config.yaml as last loaded): routing presets and pricing. */
  readonly settings?: (() => GatewayConfig) | undefined;
  /** Windowed stats off the event loop; default: computed in-process from `log`. */
  readonly stats?: StatsService | undefined;
  /** Diagnostics sink for internal failures that the client only sees generically. */
  readonly report?: ((line: string) => void) | undefined;
  /** The decision deadline; the HTTP timeouts are derived from it. Default: the config default. */
  readonly decisionTimeoutMs?: number | undefined;
  readonly version?: string | undefined;
  readonly instance?: string | undefined;
}

interface ClientInfo {
  readonly version: string;
  readonly firstSeen: number;
  readonly lastSeen: number;
  readonly requests: number;
}

class ClientRegistry {
  readonly #entries = new Map<string, ClientInfo>();

  note(raw: string | string[] | undefined): void {
    if (typeof raw !== 'string') return;
    const parsed = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/.exec(raw);
    if (raw.length > 64 || parsed === null) return;
    const harness = parsed[1];
    const version = parsed[2];
    if (harness === undefined || version === undefined) return;
    const now = Date.now();
    const previous = this.#entries.get(harness);
    if (previous === undefined && this.#entries.size >= 32) this.#evictOldest();
    this.#entries.set(harness, {
      version,
      firstSeen: previous?.firstSeen ?? now,
      lastSeen: now,
      requests: (previous?.requests ?? 0) + 1,
    });
  }

  snapshot(): Readonly<Record<string, ClientInfo>> {
    return Object.fromEntries(this.#entries);
  }

  #evictOldest(): void {
    let oldest: string | undefined;
    let timestamp = Number.POSITIVE_INFINITY;
    for (const [harness, entry] of this.#entries) {
      if (entry.lastSeen < timestamp) {
        oldest = harness;
        timestamp = entry.lastSeen;
      }
    }
    if (oldest !== undefined) this.#entries.delete(oldest);
  }
}

const clientRegistries = new WeakMap<ServerOptions, ClientRegistry>();

const DEFAULT_DECISION_TIMEOUT_MS = 30_000;
/** Slack over the decision deadline for a slow client sending the request, and for the reply. */
const REQUEST_GRACE_MS = 30_000;
/** Idle keep-alive: above the 4 s default of Node's fetch (undici) so it never reuses a closing socket. */
const KEEP_ALIVE_TIMEOUT_MS = 10_000;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, 'request body too large');
    }
    chunks.push(buf);
  }
  if (size === 0) {
    return undefined;
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseDecideRequest(body: unknown): DecideRequest {
  if (!isRecord(body) || !isRecord(body['input'])) {
    throw new HttpError(400, 'expected {harness, input: object}');
  }
  const harness = body['harness'];
  if (typeof harness !== 'string' || !(HARNESSES as readonly string[]).includes(harness)) {
    throw new HttpError(400, `harness must be one of ${HARNESSES.join(', ')}`);
  }
  const sessionId =
    typeof body['sessionId'] === 'string' ? body['sessionId'].slice(0, 200) : undefined;
  const models = parseModels(body['models']);
  const call = parseCall(body['call']);
  const turn = parseTurn(body['turn']);
  const scope = parseScope(body['scope']);
  const workspace = parseWorkspace(body['workspace']);
  const budgetMs = parseBudget(body['budgetMs']);
  return {
    harness: harness as DecideRequest['harness'],
    input: body['input'],
    ...(call === undefined ? {} : { call }),
    ...(turn === undefined ? {} : { turn }),
    ...(scope === undefined ? {} : { scope }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(models === undefined ? {} : { models }),
    ...(workspace === undefined ? {} : { workspace }),
    ...(budgetMs === undefined ? {} : { budgetMs }),
  };
}

/** Tolerant like `call`: a `budgetMs` that is not an integer from 1 to 600000 is dropped. */
function parseBudget(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 600_000
    ? value
    : undefined;
}

function parseWorkspace(value: unknown): DecideRequest['workspace'] {
  return isRecord(value) && typeof value['cwd'] === 'string' && value['cwd'].trim() !== ''
    ? { cwd: value['cwd'].slice(0, 4096) }
    : undefined;
}

/** Tolerant like `models`: an invalid `call` is dropped, never a 400. */
function parseCall(value: unknown): DecideCall | undefined {
  if (!isRecord(value) || typeof value['id'] !== 'string' || !CALL_ID.test(value['id'])) {
    return undefined;
  }
  const mode = value['permissionMode'];
  const permissionMode = (PERMISSION_MODES as readonly unknown[]).includes(mode)
    ? (mode as DecideCall['permissionMode'])
    : undefined;
  return {
    id: value['id'],
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(typeof value['agent'] === 'boolean' ? { agent: value['agent'] } : {}),
  };
}

/** Strict, unlike `call`: a `turn` without a valid key is a 400. */
function parseTurn(value: unknown): DecideTurn | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value) || typeof value['key'] !== 'string' || !CALL_ID.test(value['key'])) {
    throw new HttpError(400, 'turn.key must match ^[\\w-]{1,128}$');
  }
  return { key: value['key'] };
}

function parseScope(value: unknown): DecideRequest['scope'] {
  return (SCOPES as readonly unknown[]).includes(value)
    ? (value as DecideRequest['scope'])
    : undefined;
}

/** `provider/model` ids: logged and matched against the price table, never used otherwise. */
const MODEL_ID = /^[\w.:@+/[\]-]{1,200}$/;
const MAX_ROUTES = 20;

function modelId(value: unknown): string | undefined {
  return typeof value === 'string' && MODEL_ID.test(value) ? value : undefined;
}

/** Tolerant: an invalid `models` field is dropped, never a 400, so decisions still run. */
function parseModels(value: unknown): DecisionModels | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const requested = modelId(value['requested']);
  const routes = modelMap(value['routes']);
  const profiles = modelMap(value['profiles']);
  if (requested === undefined && routes === undefined && profiles === undefined) {
    return undefined;
  }
  return {
    ...(requested === undefined ? {} : { requested }),
    ...(routes === undefined ? {} : { routes }),
    ...(profiles === undefined ? {} : { profiles }),
  };
}

/** `key → provider/model` entries with valid model ids, or undefined when none. */
function modelMap(value: unknown): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  const raw = isRecord(value) ? value : {};
  for (const [key, model] of Object.entries(raw).slice(0, MAX_ROUTES)) {
    const id = modelId(model);
    if (id !== undefined && key.length <= 100) {
      out[key] = id;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseSystemOne(body: unknown): SystemOneRequest {
  if (!isRecord(body) || !isRecord(body['questions']) || !('state' in body)) {
    throw new HttpError(400, 'expected {state, questions}');
  }
  return body as unknown as SystemOneRequest;
}

const OUTCOME_SOURCES = new Set<unknown>([
  'user',
  'harness',
  'heuristic',
  'supervised',
  'classifier',
]);

function parseOutcome(body: unknown): OutcomeRecord {
  if (
    !isRecord(body) ||
    typeof body['decisionId'] !== 'string' ||
    typeof body['outcome'] !== 'string'
  ) {
    throw new HttpError(400, 'expected {decisionId, outcome, source?}');
  }
  const source = body['source'];
  return {
    kind: 'outcome',
    ts: new Date().toISOString(),
    decisionId: body['decisionId'].slice(0, 100),
    outcome: body['outcome'].slice(0, 100),
    source: OUTCOME_SOURCES.has(source) ? (source as OutcomeRecord['source']) : 'user',
  };
}

/** A token count: a finite, non-negative integer below 10^12. */
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 1e12
    ? value
    : undefined;
}

function parseUsage(body: unknown): UsageRecord {
  const input = isRecord(body) ? count(body['inputTokens']) : undefined;
  const output = isRecord(body) ? count(body['outputTokens']) : undefined;
  if (
    !isRecord(body) ||
    typeof body['decisionId'] !== 'string' ||
    input === undefined ||
    output === undefined
  ) {
    throw new HttpError(
      400,
      'expected {decisionId, inputTokens, outputTokens, cachedInputTokens?, turnId?, model?, costUsd?}',
    );
  }
  const turnId = typeof body['turnId'] === 'string' ? body['turnId'].slice(0, 200) : undefined;
  const model = modelId(body['model']);
  const cost = body['costUsd'];
  return {
    kind: 'usage',
    ts: new Date().toISOString(),
    decisionId: body['decisionId'].slice(0, 100),
    ...(turnId === undefined ? {} : { turnId }),
    ...(model === undefined ? {} : { model }),
    inputTokens: input,
    cachedInputTokens: count(body['cachedInputTokens']) ?? 0,
    outputTokens: output,
    ...(typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 && cost < 1e6
      ? { costUsd: cost }
      : {}),
  };
}

function authorised(req: IncomingMessage, token: string | undefined): boolean {
  if (token === undefined) {
    return true;
  }
  const header = req.headers.authorization ?? '';
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(header);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const CONTROL_HEADER = 'x-local-decider-control';

/** Constant-time string equality; different lengths are unequal. */
function safeEqual(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Control routes need the control token on loopback. With LOCAL_DECIDER_TOKEN set, `authorised`
 * has already checked the bearer, which is enough. Empty or missing values never match.
 */
function controlAllowed(req: IncomingMessage, options: ServerOptions): boolean {
  if (options.token !== undefined) return true;
  const expected = options.controlToken ?? '';
  const header = req.headers[CONTROL_HEADER];
  return (
    expected !== '' && typeof header === 'string' && header !== '' && safeEqual(header, expected)
  );
}

/** 401 unless the request carries the control token (see `controlAllowed`). */
function assertControl(req: IncomingMessage, options: ServerOptions): void {
  if (!controlAllowed(req, options)) {
    throw new HttpError(
      401,
      'control token required (x-local-decider-control, from the control-token file next to config.yaml)',
    );
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function hostname(value: string): string {
  if (value.startsWith('[')) {
    return value.slice(0, value.indexOf(']') + 1);
  }
  return value.split(':')[0] ?? '';
}

function originIsLoopback(origin: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(origin).hostname);
  } catch {
    return false;
  }
}

/**
 * Browser defences for the unauthenticated loopback mode. A web page can reach 127.0.0.1 with
 * "simple" cross-origin requests (text/plain POSTs skip the CORS preflight) and through DNS
 * rebinding (a hostile domain resolving to 127.0.0.1). So without a token: the Host header must
 * be loopback, a browser Origin must be loopback, and every POST must be application/json,
 * which forces a preflight this server never answers. Returns an error message, or undefined.
 */
function browserGuard(req: IncomingMessage, token: string | undefined): string | undefined {
  if (token !== undefined) {
    return undefined;
  }
  if (!LOOPBACK_HOSTS.has(hostname(req.headers.host ?? ''))) {
    return 'host not allowed';
  }
  const origin = req.headers.origin;
  if (origin !== undefined && !originIsLoopback(origin)) {
    return 'cross-origin requests are not allowed';
  }
  const type = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
  if (req.method === 'POST' && type !== 'application/json') {
    return 'POST bodies must be application/json';
  }
  return undefined;
}

/** Abort when the client goes away, so queued decisions for dead callers are skipped. */
function requestSignal(res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) {
      controller.abort();
    }
  });
  return controller.signal;
}

/**
 * `engineError` on `/health`: the classified failure without the output tail, which stays in the
 * engine log (`logPath`) and `local-decider doctor`, since `/health` needs no token.
 */
function publicFailure(failure: EngineFailure): Omit<EngineFailure, 'tail'> {
  const { tail: _tail, ...rest } = failure;
  return tildeHome(rest);
}

/** Home directory shown as `~` in the strings of an open-route object (config and log paths). */
function tildeHome<T extends object>(value: T, home: string = homedir()): T {
  if (home.length <= 1) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [
      key,
      typeof field === 'string' ? field.replaceAll(home, '~') : field,
    ]),
  ) as T;
}

/** `{action: "<id>"}` of `POST /v1/engine/fix`; whether it is offered is EngineControl's call. */
function parseFixAction(body: unknown): string {
  const action = (body as { action?: unknown } | null)?.action;
  if (typeof action !== 'string' || action.length === 0 || action.length > 100) {
    throw new EngineSwitchError(400, 'expected {action: "<id>"} with an id from engineActions');
  }
  return action;
}

/** `engineError`, `engineWarnings`, `engineActions` and `engineUpgrade`, each only when present. */
function engineDiagnosis(
  engine: EngineHealth,
  control: EngineControl | undefined,
): Record<string, unknown> {
  const upgrade = control?.upgradeView();
  const warnings = engine.warnings ?? [];
  const actions = control?.engineActions() ?? [];
  return {
    ...(actions.length === 0 ? {} : { engineActions: actions }),
    ...(engine.error === undefined ? {} : { engineError: publicFailure(engine.error) }),
    ...(warnings.length === 0 ? {} : { engineWarnings: warnings.map((w) => tildeHome(w)) }),
    ...(upgrade === undefined ? {} : { engineUpgrade: tildeHome(upgrade) }),
  };
}

function health(
  decider: Decider,
  engineControl?: EngineControl,
  version = GATEWAY_VERSION,
  instance = 'unknown',
): Record<string, unknown> {
  const engine = engineControl?.activeHealth() ?? decider.engine.health();
  // A lazily unloaded engine is healthy: it loads on the next decision.
  const status =
    engine.state === 'ready' || engine.onDemand === true
      ? 'ok'
      : engine.state === 'starting'
        ? 'degraded'
        : 'down';
  return {
    version,
    instance,
    status,
    engine: decider.engine.id,
    engineTag: engineControl?.activeTag() ?? decider.engine.id,
    engineState: engine.state,
    model: engine.model,
    ...(engine.detail === undefined ? {} : { detail: tildeHome({ d: engine.detail }).d }),
    ...engineDiagnosis(engine, engineControl),
    ...(engine.maxLength === undefined ? {} : { maxLength: engine.maxLength }),
    p50Ms: decider.latency(50),
    p95Ms: decider.latency(95),
    errorP50Ms: decider.errorLatency(50),
    errorP95Ms: decider.errorLatency(95),
    counters: decider.counters(),
    queueDepth: decider.queueDepth,
    policyEngines: healthPolicies(engineControl?.policyModels() ?? []),
    benchmark: engineControl?.benchmark.progress() ?? null,
  };
}

type Handler = (req: IncomingMessage, res: ServerResponse, options: ServerOptions) => Promise<void>;
type ControlHandler = (
  req: IncomingMessage,
  control: EngineControl,
  decider: Decider,
) => Promise<[number, unknown]>;

const policyRoute =
  /^\/v1\/policies\/([a-z][a-z0-9_-]{0,63})\/(mode|variant|thresholds|selection)$/;

/** Engine, model, lifecycle, download, validation, path and policy routes. */
const CONTROL_ROUTES: Readonly<Record<string, ControlHandler>> = {
  'GET /v1/engines': async (_req, c) => [200, await c.status()],
  'POST /v1/engine': async (req, c, d) => {
    const selection = await c.select(parseSelection(await readJson(req)));
    return [200, { ...selection, state: d.engine.health().state }];
  },
  'POST /v1/engine/mode': async (req, c) => {
    const selection = parseSelectionMode(await readJson(req));
    return [200, { mode: await c.setSelectionMode(selection.mode, selection.family) }];
  },
  'GET /v1/benchmark': async (_req, c) => [200, await c.benchmark.view()],
  'POST /v1/benchmark': async (req, c) => [
    202,
    await c.benchmark.start(parseBenchmarkRequest(await readJson(req))),
  ],
  'POST /v1/benchmark/cancel': async (_req, c) => [202, c.benchmark.cancel('user')],
  'POST /v1/engine/load': async (_req, c, d) => {
    await c.load();
    return [202, { state: d.engine.health().state }];
  },
  'POST /v1/engine/upgrade': async (_req, c) => {
    try {
      const status = c.upgradeEngine();
      return [status === 'current' ? 200 : 202, { status }];
    } catch (error) {
      if (error instanceof UpgradeRefusedError) throw new EngineSwitchError(409, error.message);
      throw error;
    }
  },
  'POST /v1/engine/fix': async (req, c) => [
    200,
    { message: await c.applyFix(parseFixAction(await readJson(req))) },
  ],
  'GET /v1/doctor': async (_req, c, d) => [
    200,
    { ...c.doctor(health(d, c)), actions: c.engineActions() },
  ],
  'POST /v1/engine/restart': async (_req, c, d) => {
    void c.restartEngine();
    return [202, { state: d.engine.health().state }];
  },
  'POST /v1/engine/unload': async (_req, c, d) => {
    await c.unload();
    return [200, { state: d.engine.health().state }];
  },
  'POST /v1/engine/lifecycle': async (req, c) => [
    200,
    c.setLifecycle(parseLifecycle(await readJson(req))),
  ],
  'POST /v1/models/download': async (req, c) => {
    const body = await readJson(req);
    const record = isRecord(body) ? body : {};
    return [202, { download: c.download(String(record['engine']), String(record['model'])) }];
  },
  'POST /v1/models/remove': async (req, c) => {
    const body = await readJson(req);
    const record = isRecord(body) ? body : {};
    await c.removeModel(String(record['engine']), String(record['model']));
    return [200, { removed: true }];
  },
  'POST /v1/engines/validate': async (req, c) => {
    const body = await readJson(req);
    return [200, { validation: await c.validate(String(isRecord(body) ? body['engine'] : '')) }];
  },
  'POST /v1/paths': async (req, c) => {
    const { key, value } = parsePathUpdate(await readJson(req));
    return [200, await c.setPath(key, value)];
  },
  'POST /v1/policies/reload': async (_req, c) => [200, { policies: c.reloadPolicies() }],
};

/** The body of `POST /v1/policies/:id/selection`: `{clear: true}` or a selection of its own. */
function selectionBody(body: unknown): { clear: true } | { selection: PolicySelection } {
  if (isRecord(body) && body['clear'] !== undefined) {
    if (body['clear'] !== true || Object.keys(body).length !== 1) {
      throw new EngineSwitchError(400, 'expected {clear: true} on its own');
    }
    return { clear: true };
  }
  const parsed = policySelectionSchema.safeParse(body);
  if (parsed.success) {
    return { selection: parsed.data };
  }
  const [issue] = parsed.error.issues;
  const field = issue === undefined || issue.path.length === 0 ? '' : `${issue.path.join('.')}: `;
  throw new EngineSwitchError(
    400,
    `expected {engine, model, device?, fallback?} or {clear: true}; ${field}${issue?.message ?? 'invalid'}`,
  );
}

/** `POST /v1/policies/:id/selection`: its own model, or `{clear: true}` for the default model. */
function selectionHandler(id: string): ControlHandler {
  return async (req, c) => {
    const body = selectionBody(await readJson(req));
    const choice =
      'clear' in body
        ? await c.clearPolicySelection(id)
        : await c.setPolicySelection(id, body.selection);
    return [
      200,
      {
        ok: true,
        policy: id,
        selection: choice.selection,
        status: choice.status,
        ...(choice.reason === undefined ? {} : { reason: choice.reason }),
      },
    ];
  };
}

/** `POST /v1/policies/:id/mode`, `/variant`, `/thresholds` and `/selection`. */
function policyHandler(id: string, field: string): ControlHandler {
  if (field === 'selection') {
    return selectionHandler(id);
  }
  if (field === 'thresholds') {
    return async (req, c) => {
      const thresholds = c.setPolicyThresholds(id, parseThresholds(await readJson(req)));
      return [200, { id, thresholds }];
    };
  }
  if (field === 'mode') {
    return async (req, c) => {
      const mode = parseMode(await readJson(req));
      c.setPolicyMode(id, mode);
      return [200, { id, mode }];
    };
  }
  return async (req, c) => {
    const variant = parseVariant(await readJson(req));
    c.setPolicyVariant(id, variant);
    return [200, { id, variant }];
  };
}

/** Settings routes (settings-routes.ts) take the parsed body instead of the request. */
function fromSettings(key: string, path: string): ControlHandler | undefined {
  const settings = settingsHandler(key, path);
  return settings === undefined
    ? undefined
    : async (req, c, d) =>
        settings(key.startsWith('POST ') ? await readJson(req) : undefined, c, d);
}

function controlRoute(key: string, path: string): Handler | undefined {
  const match = key.startsWith('POST ') ? policyRoute.exec(path) : null;
  const handler: ControlHandler | undefined =
    match?.[1] === undefined || match[2] === undefined
      ? (CONTROL_ROUTES[key] ?? fromSettings(key, path))
      : policyHandler(match[1], match[2]);
  if (handler === undefined) {
    return undefined;
  }
  return async (req, res, options) => {
    assertControl(req, options);
    const { decider, engineControl } = options;
    if (engineControl === undefined) {
      throw new EngineSwitchError(409, 'this engine cannot switch models at runtime');
    }
    const [status, body] = await handler(req, engineControl, decider);
    send(res, status, body);
  };
}

const callRoute = /^\/v1\/calls\/([\w-]{1,128})$/;
/** The policy whose scope mode the mod reads from `GET /v1/calls/:id`. */
const CALL_POLICY = 'permission';

/** `?view=agent`: true for it, false when absent, 400 for any other view. */
function agentViewParam(req: IncomingMessage): boolean {
  const view = new URL(req.url ?? '/', 'http://localhost').searchParams.get('view');
  if (view !== null && view !== 'agent') {
    throw new HttpError(400, 'view must be agent, or absent for the full response');
  }
  return view === 'agent';
}

/** Harness `mcp` is the agent channel: it may not run a policy a harness hook enforces. */
function assertAgentPolicy(decider: Decider, policy: string, harness: string): void {
  if (harness !== 'mcp') {
    return;
  }
  const infos = [...decider.policies.values()].map((loaded) => policyInfo(loaded.policy));
  if (closedToAgents(infos, policy)) {
    throw new HttpError(403, 'policy not available to agents');
  }
}

/**
 * The `?view=agent` answer for a live decision, projected with what the decider resolved when it
 * started (the answering policy and whether agents may run it), so a reload mid-decision changes
 * neither the primary question nor whether probabilities show.
 */
async function decideAgentView(
  decider: Decider,
  policy: string,
  request: DecideRequest,
  signal: AbortSignal,
): Promise<AgentView> {
  return agentProjection(await decider.decideForAgent(policy, request, signal));
}

const decideRoute = /^\/v1\/decide\/([a-z][a-z0-9_-]{0,63})$/;

/** Retention bound for `days` when no live settings are wired (the config default). */
const DEFAULT_RETAIN_DAYS = 365;

/** `GET /v1/stats[?days=30|hours=24][&scope=claude-auto]`; `hours` wins over `days`. */
const statsHandler: Handler = async (req, res, options) => {
  const { decider, log, pricing, settings } = options;
  const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
  const window = parseDays(params.get('days'), settings?.().logs.retainDays ?? DEFAULT_RETAIN_DAYS);
  if ('error' in window) {
    throw new HttpError(400, window.error);
  }
  const rolling = parseHours(params.get('hours'));
  if ('error' in rolling) {
    throw new HttpError(400, rolling.error);
  }
  const service = options.stats ?? new StatsService({ log });
  const result = await service.compute({
    days: window.days,
    hours: rolling.hours,
    scope: parseScope(params.get('scope')),
    pricing: settings?.().pricing ?? pricing,
    policies: decider.policies,
  });
  send(res, 200, result);
};

/** `GET /v1/calls/:id`: the decisions recorded for a call and the scope modes in effect. */
function callHandler(id: string): Handler {
  return async (_req, res, { decider }) => {
    const record = decider.calls.get(id);
    if (record === undefined) {
      send(res, 404, { error: 'unknown call' });
      return;
    }
    const scopes = Object.fromEntries(
      SCOPES.map((scope) => [scope, decider.effectiveMode(CALL_POLICY, scope)]),
    );
    send(res, 200, { ...record, scopes });
  };
}

const decisionRoute = /^\/v1\/decisions(?:\/([\w-]{1,128}))?$/;

/** Threshold values in effect that differ from the policy file, which is what explain re-applies. */
function thresholdOverrides(decider: Decider, id: string): Record<string, number> {
  return Object.fromEntries(
    decider
      .thresholdsOf(id)
      .flatMap((t) => (t.value !== null && t.value !== t.default ? [[t.key, t.value]] : [])),
  );
}

/**
 * `GET /v1/decisions/:id`, `GET /v1/decisions?call=<id>`, optionally `view=agent`. It has its own
 * control-token guard and does not need `engineControl`, so it is a read route, not a control one.
 */
function decisionsHandler(id: string | undefined): Handler {
  return async (req, res, options) => {
    assertControl(req, options);
    const { decider, log } = options;
    const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const source = {
      log,
      policies: decider.policies,
      overrides: (policy: string) => thresholdOverrides(decider, policy),
    };
    const [status, body] = decisionsResponse(source, {
      id,
      call: params.get('call'),
      view: params.get('view'),
    });
    send(res, status, body);
  };
}

/**
 * `GET /v1/review[?days=N][&limit=N]`: the disagreements `local-decider review --json` lists,
 * hash-only, behind the control token. It reads at most the last 30 days in-process.
 */
const reviewHandler: Handler = async (req, res, options) => {
  assertControl(req, options);
  const { decider, log, settings } = options;
  const [status, body] = reviewResponse(
    {
      log,
      policies: decider.policies,
      retainDays: settings?.().logs.retainDays ?? DEFAULT_RETAIN_DAYS,
    },
    new URL(req.url ?? '/', 'http://localhost').searchParams,
  );
  send(res, status, body);
};

/** Read-only routes: `GET /v1/stats`, `/v1/review`, `GET /v1/calls/:id` and `GET /v1/decisions`. */
function readRoute(key: string, path: string): Handler | undefined {
  if (key === 'GET /v1/stats') {
    return statsHandler;
  }
  if (key === 'GET /v1/review') {
    return reviewHandler;
  }
  const decision = key.startsWith('GET ') ? decisionRoute.exec(path) : null;
  if (decision !== null) {
    return decisionsHandler(decision[1]);
  }
  const id = key.startsWith('GET ') ? callRoute.exec(path)?.[1] : undefined;
  return id === undefined ? undefined : callHandler(id);
}

/**
 * What an agent sees of the policies it may call, without thresholds or rules: those it and the
 * variant answering for it both open to agents.
 */
function agentPolicyList(decider: Decider): unknown[] {
  return [...decider.policies.values()]
    .filter(({ policy }) => decider.agentOpen(policy.id))
    .map(({ policy }) => policyInfo(policy))
    .map(({ id, description, inputKeys, questions }) => ({
      id,
      description,
      inputKeys,
      questions,
    }));
}

/** `GET /v1/policies[?view=agent]`: the full list, or the agent-safe one for `view=agent`. */
const policiesHandler: Handler = async (req, res, { decider, engineControl }) => {
  if (agentViewParam(req)) {
    send(res, 200, agentPolicyList(decider));
    return;
  }
  send(
    res,
    200,
    [...decider.policies.values()].map(({ policy, mode }) => ({
      id: policy.id,
      mode,
      ...policyListFields(
        decider.engineOf(policy.id) ?? {
          engine: decider.engine.id,
          model: decider.engine.model,
          source: 'default',
        },
        engineControl?.policyChoice(policy.id) ?? DEFAULT_CHOICE,
      ),
      description: policy.description,
      mcp: decider.agentOpen(policy.id),
      questions: policyInfo(policy).questions,
      inputKeys: policy.state.sections.map((s) => s.from).filter((k) => k !== 'facts'),
      routes: policyRoutes(policy),
      thresholds: decider.thresholdsOf(policy.id),
      ...(policy.variantOf === undefined
        ? { variant: decider.activeVariant(policy.id), variants: decider.variantsOf(policy.id) }
        : { variantOf: policy.variantOf }),
    })),
  );
};

function identityRoute(key: string): Handler | undefined {
  if (key === 'GET /health' || key === 'GET /ping') {
    return async (_req, res, options) =>
      send(
        res,
        200,
        health(options.decider, options.engineControl, options.version, options.instance),
      );
  }
  if (key === 'GET /v1/status') {
    return async (_req, res, options) =>
      send(res, 200, {
        version: options.version ?? GATEWAY_VERSION,
        instance: options.instance ?? 'unknown',
        clients: clientRegistries.get(options)?.snapshot() ?? {},
      });
  }
  return agentRoute(key);
}

/**
 * `POST /v1/classify`: one question about one text with caller-supplied options. Harness `mcp`
 * is refused unless the user turned `mcp.classify` on; `cli` is always allowed (an authorised
 * HTTP caller can already sample the model through `/v1/systemone`).
 */
const classifyHandler: Handler = async (req, res, { decider, settings }) => {
  const signal = requestSignal(res);
  const parsed = parseClassifyRequest(await readJson(req));
  if (!parsed.ok) {
    throw new HttpError(400, parsed.error);
  }
  if (parsed.value.harness === 'mcp' && settings?.().mcp.classify !== true) {
    throw new HttpError(
      403,
      'classify is not available to agents; run local-decider config mcp-classify on',
    );
  }
  signal.throwIfAborted();
  send(res, 200, classifyView(await decider.decideAdHoc(parsed.value, signal)));
};

/** Routes for agents beyond policy decisions. */
function agentRoute(key: string): Handler | undefined {
  return key === 'POST /v1/classify' ? classifyHandler : undefined;
}

function route(method: string, path: string): Handler | undefined {
  const key = `${method} ${path}`;
  const identity = identityRoute(key);
  if (identity !== undefined) return identity;
  if (key === 'GET /models') {
    return async (_req, res, { decider, engineControl }) =>
      send(res, 200, {
        active: decider.engine.model,
        engine: decider.engine.id,
        device: engineControl?.current()?.device ?? null,
        switchable: engineControl?.switchable ?? false,
        totalMemoryGb: Math.round(totalmem() / 1e9),
        models: allModels().map((model) => ({
          ...model,
          fits: modelFits(model.id, totalmem(), undefined, model.engine),
        })),
      });
  }
  const control = controlRoute(key, path);
  if (control !== undefined) {
    return control;
  }
  if (key === 'GET /v1/policies') {
    return policiesHandler;
  }
  if (key === 'POST /v1/systemone' || key === 'POST /invocations') {
    return async (req, res, { decider }) => {
      const signal = requestSignal(res);
      const body = parseSystemOne(await readJson(req));
      signal.throwIfAborted();
      send(res, 200, await decider.systemOne(body, signal));
    };
  }
  if (key === 'POST /v1/usage') {
    return usageHandler;
  }
  if (key === 'POST /v1/outcomes') {
    return outcomeHandler;
  }
  const read = readRoute(key, path);
  if (read !== undefined) {
    return read;
  }
  if (path === '/mcp') {
    return async (req, res, { decider, settings }) =>
      handleMcpHttp(decider, req, res, method === 'POST' ? await readJson(req) : undefined, {
        classify: settings?.().mcp.classify === true,
      });
  }
  const match = method === 'POST' ? decideRoute.exec(path) : null;
  const policy = match?.[1];
  if (policy !== undefined) {
    return async (req, res, { decider, settings }) => {
      const config = settings?.();
      const signal = requestSignal(res);
      const parsed = parseDecideRequest(await readJson(req));
      signal.throwIfAborted();
      const request = config === undefined ? parsed : withConfiguredRoutes(config, parsed);
      const view = agentViewParam(req);
      assertAgentPolicy(decider, policy, request.harness);
      if (view) {
        send(res, 200, await decideAgentView(decider, policy, request, signal));
        return;
      }
      const response = await decider.decide(policy, request, signal);
      send(
        res,
        200,
        config === undefined ? response : withRoute(config, request.harness, response),
      );
    };
  }
  return undefined;
}

const limiters = new WeakMap<ServerOptions, Map<string, TokenBucket>>();

/** Unverified posts share one bucket per route and gateway; verified posts are never limited. */
function admitted(options: ServerOptions, routeName: string, verified: boolean): boolean {
  if (verified) {
    return true;
  }
  const buckets = limiters.get(options) ?? new Map<string, TokenBucket>();
  limiters.set(options, buckets);
  const bucket = buckets.get(routeName) ?? new TokenBucket(UNVERIFIED_PER_MINUTE, UNVERIFIED_BURST);
  buckets.set(routeName, bucket);
  return bucket.take();
}

function tooMany(res: ServerResponse): void {
  res.setHeader('retry-after', '1');
  send(res, 429, { error: 'too many unverified reports' });
}

/** `POST /v1/usage`: only for known decisions; rows are tagged by the report token. */
const usageHandler: Handler = async (req, res, options) => {
  const verified = validReportToken(req, options.reportToken);
  if (!admitted(options, 'usage', verified)) {
    tooMany(res);
    return;
  }
  const usage = parseUsage(await readJson(req));
  if (options.log.findDecision(usage.decisionId) === undefined) {
    throw new HttpError(404, 'unknown decision');
  }
  options.log.append({ ...usage, verified });
  send(res, 200, { ok: true });
};

/** `POST /v1/outcomes`: only for known decisions and valid labels; unverified ones are demoted. */
const outcomeHandler: Handler = async (req, res, options) => {
  const verified = validReportToken(req, options.reportToken);
  if (!admitted(options, 'outcomes', verified)) {
    tooMany(res);
    return;
  }
  const parsed = parseOutcome(await readJson(req));
  const decision = options.log.findDecision(parsed.decisionId);
  if (decision === undefined) {
    throw new HttpError(404, 'unknown decision');
  }
  if (!validOutcome(decision, parsed.outcome)) {
    throw new HttpError(400, 'unknown outcome value for this decision');
  }
  const outcome: OutcomeRecord = verified
    ? { ...parsed, verified: true }
    : { ...parsed, source: 'unverified', claimedSource: parsed.source, verified: false };
  options.log.append(outcome);
  options.decider.noteOutcome(outcome);
  send(res, 200, { ok: true, verified });
};

function validReportToken(req: IncomingMessage, token: string | undefined): boolean {
  const supplied = req.headers['x-local-decider-report'];
  if (token === undefined || typeof supplied !== 'string') {
    return false;
  }
  const expectedBytes = Buffer.from(token);
  const suppliedBytes = Buffer.from(supplied);
  return (
    expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes)
  );
}

function sendError(
  req: IncomingMessage,
  res: ServerResponse,
  error: unknown,
  options: Pick<ServerOptions, 'report' | 'decisionTimeoutMs'>,
): void {
  const report = options.report;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (
    error instanceof HttpError ||
    error instanceof EngineSwitchError ||
    error instanceof BenchmarkError ||
    error instanceof DownloadError
  ) {
    send(res, error.status, { error: error.message });
  } else if (error instanceof EngineBusyError) {
    send(res, 503, { error: error.message });
  } else if (error instanceof UnknownPolicyError) {
    send(res, 404, { error: error.message });
  } else if (error instanceof ClosedToAgentsError) {
    send(res, 403, { error: 'policy not available to agents' });
  } else if (error instanceof StatsTimeoutError) {
    send(res, 503, { error: error.message });
  } else if (error instanceof StatsFailedError) {
    reportOnce(report, error.detail === undefined ? undefined : `stats failed: ${error.detail}`);
    send(res, 500, { error: error.message });
  } else if (isAbort(error)) {
    report?.(`request aborted: ${abortCause(error, res, options)} (${requestLabel(req)})`);
    send(res, 502, { error: 'engine error' });
  } else {
    // The detail may echo engine output that contains request state: log it redacted, never send it.
    report?.(`engine error: ${loggableDetail(error)}`);
    send(res, 502, { error: 'engine error' });
  }
}

const reported = new WeakMap<(line: string) => void, Set<string>>();

/** Log a line once per reporter; a repeat (each `/v1/stats` poll) would only bury the first. */
function reportOnce(report: ((line: string) => void) | undefined, line: string | undefined): void {
  if (report === undefined || line === undefined) return;
  const seen = reported.get(report) ?? new Set<string>();
  reported.set(report, seen);
  if (seen.has(line)) return;
  seen.add(line);
  report(`${line} (logged once; later identical failures are not repeated)`);
}

function isAbort(error: unknown): error is Error {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

/**
 * What aborted a request: the decision deadline (a `TimeoutError`), the client hanging up (its
 * response closed first), or the gateway itself (an engine restart, switch or shutdown).
 */
function abortCause(
  error: Error,
  res: ServerResponse,
  options: Pick<ServerOptions, 'decisionTimeoutMs'>,
): string {
  if (error.name === 'TimeoutError') {
    const ms = options.decisionTimeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS;
    return `decision timeout (decisionTimeoutMs ${String(ms)})`;
  }
  if (res.destroyed) return 'the client disconnected before the answer';
  return `aborted by the gateway (engine restart, switch or shutdown): ${loggableDetail(error)}`;
}

/** Method, path (it names the policy) and the client's self-reported id, for the log. */
function requestLabel(req: IncomingMessage): string {
  const client = req.headers['x-local-decider-client'];
  const id = typeof client === 'string' ? `, client ${client.slice(0, 64)}` : '';
  return `${req.method ?? 'GET'} ${pathOf(req.url) ?? '?'}${id}`;
}

const MAX_LOGGED_ERROR_CHARS = 500;

/** First line of an error's message, secrets redacted and cut to a log-sized length. */
function loggableDetail(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactSecrets(raw.split('\n', 1)[0] ?? '').text.slice(0, MAX_LOGGED_ERROR_CHARS);
}

/** The request path, or null for a target `URL` cannot parse (it would throw in the listener). */
function pathOf(target: string | undefined): string | null {
  try {
    return new URL(target ?? '/', 'http://localhost').pathname;
  } catch {
    return null;
  }
}

/** Timeouts that stay above the longest legitimate request (a decision at its deadline). */
export function serverTimeouts(decisionTimeoutMs: number): {
  readonly headersTimeout: number;
  readonly requestTimeout: number;
  readonly keepAliveTimeout: number;
} {
  const requestTimeout = decisionTimeoutMs + REQUEST_GRACE_MS;
  return {
    headersTimeout: requestTimeout,
    requestTimeout,
    keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
  };
}

function dispatch(req: IncomingMessage, res: ServerResponse, options: ServerOptions): void {
  const path = pathOf(req.url);
  if (path === null) {
    send(res, 400, { error: 'bad request target' });
    return;
  }
  if (!authorised(req, options.token)) {
    send(res, 401, { error: 'unauthorised' });
    return;
  }
  const refused = browserGuard(req, options.token);
  if (refused !== undefined) {
    send(res, 403, { error: refused });
    return;
  }
  const handler = route(req.method ?? 'GET', path);
  if (handler === undefined) {
    send(res, 404, { error: 'not found' });
    return;
  }
  handler(req, res, options).catch((error: unknown) => sendError(req, res, error, options));
}

/** A synchronous throw must not escape the listener: log it redacted, answer 500 generically. */
function sendInternalError(
  res: ServerResponse,
  error: unknown,
  report?: (line: string) => void,
): void {
  report?.(`request error: ${loggableDetail(error)}`);
  if (res.headersSent) {
    res.destroy();
    return;
  }
  send(res, 500, { error: 'internal error' });
}

export function createGatewayHandler(
  options: ServerOptions,
): (req: IncomingMessage, res: ServerResponse) => void {
  const prepared = Object.create(options) as ServerOptions;
  const clients = new ClientRegistry();
  Object.defineProperties(prepared, {
    version: { value: options.version ?? GATEWAY_VERSION },
    instance: { value: options.instance ?? randomUUID() },
  });
  clientRegistries.set(prepared, clients);
  return (req, res) => {
    clients.note(req.headers['x-local-decider-client']);
    try {
      dispatch(req, res, prepared);
    } catch (error) {
      try {
        sendInternalError(res, error, prepared.report);
      } catch {
        res.destroy();
      }
    }
  };
}

export function createGatewayServer(options: ServerOptions): Server {
  return createServer(
    serverTimeouts(options.decisionTimeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS),
    createGatewayHandler(options),
  );
}
