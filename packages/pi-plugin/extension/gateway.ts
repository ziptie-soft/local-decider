/**
 * Fail-open client of the local-decider gateway. Every call has a hard timeout and resolves to
 * `null` or `false` on any failure (gateway down, slow, redirected, non-2xx, bad JSON, aborted),
 * so the extension falls back to pi's default behaviour. It never throws and never puts the token
 * in an error or return value. Uses only the global `fetch` and `AbortSignal`.
 */
import {
  engineIssueText,
  parseDoctorReport,
  parseEngineActions,
  type DoctorReport,
  type EngineActionInfo,
} from './core/engine-health.ts';
import { readControlToken } from './launcher/local-token.ts';
import { gatewaySocketPathForEnv } from './launcher/socket-path.ts';
import { socketFetch } from './launcher/transport.ts';

/** Mirrors `packages/core/src/decision.ts` (`Harness`, `DecideRequest`, `DecideResponse`). */
export interface DecideRequest {
  readonly harness: 'pi';
  readonly sessionId?: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly workspace?: { readonly cwd: string };
  readonly call?: { readonly id: string; readonly agent?: boolean };
  readonly budgetMs?: number;
}

export interface DecideReply {
  readonly decisionId: string;
  readonly policy?: string;
  readonly mode: string;
  readonly action: string;
  readonly enforced: boolean;
  readonly answers: Readonly<Record<string, unknown>>;
  readonly error?: string;
}

export interface GatewayOptions {
  readonly url: string;
  readonly clientId?: string;
  readonly defaultEndpoint?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  /** Bearer token; sent only over https or to a loopback host, never logged. */
  readonly token?: string | undefined;
  /** The local control token, read when a control call is made; loopback only, never logged. */
  readonly controlToken?: () => string | undefined;
  readonly fetch?: typeof fetch;
}

/** `POST /v1/engine/fix`: the gateway's message, or why it refused (409: not offered now). */
export type FixResult = { ok: true; message: string | null } | { ok: false; error: string };

/** `GET /v1/doctor`: the report; `notFound` on a gateway older than 3.8. */
export type DoctorResult =
  | { ok: true; report: DoctorReport }
  | { ok: false; notFound: boolean; error: string };

export interface CallOptions {
  readonly timeoutMs: number;
  /** Caller's abort signal, e.g. pi's `ctx.signal`; may be absent. */
  readonly signal?: AbortSignal | undefined;
}

export interface Gateway {
  decide(policy: string, request: DecideRequest, options: CallOptions): Promise<DecideReply | null>;
  reportOutcome(
    decisionId: string,
    outcome: 'allow' | 'decline',
    options: CallOptions,
  ): Promise<boolean>;
  health(options: CallOptions): Promise<boolean>;
  healthStatus?(options: CallOptions): Promise<string | null>;
  /** The engine diagnosis of the last `/health` (see `engineIssueText`); null from older gateways. */
  engineIssue?(): string | null;
  /** The fixes the last `/health` offered; empty from older gateways. */
  engineActions?(): EngineActionInfo[];
  engineFix?(action: string, options: CallOptions): Promise<FixResult>;
  doctor?(options: CallOptions): Promise<DoctorResult>;
  systemOne(body: unknown, options: CallOptions): Promise<unknown>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
/** Left between a decide `budgetMs` and the call's timeout for the round trip. */
const BUDGET_MARGIN_MS = 500;

/** `url` as `scheme://host[:port][/path]` without trailing slashes, or null when unusable. */
function normaliseUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function bearerAllowed(baseUrl: string): boolean {
  const { protocol, hostname } = new URL(baseUrl);
  return (
    protocol === 'https:' ||
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    LOOPBACK_V4.test(hostname)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDecideReply(value: unknown): value is DecideReply {
  return (
    isRecord(value) &&
    typeof value['decisionId'] === 'string' &&
    UUID.test(value['decisionId']) &&
    typeof value['action'] === 'string' &&
    typeof value['mode'] === 'string' &&
    typeof value['enforced'] === 'boolean' &&
    isRecord(value['answers']) &&
    (value['error'] === undefined || typeof value['error'] === 'string')
  );
}

/** A validated decision that was enforced (mode `act`), allowed, with no error. */
export function isEnforcedAllow(reply: unknown): reply is DecideReply {
  return (
    isDecideReply(reply) &&
    reply.enforced &&
    reply.mode === 'act' &&
    reply.action === 'allow' &&
    reply.error === undefined
  );
}

function isLoopback(baseUrl: string): boolean {
  const { hostname } = new URL(baseUrl);
  return hostname === 'localhost' || hostname === '[::1]' || LOOPBACK_V4.test(hostname);
}

const NO_CONTROL =
  "needs the gateway's local control token on this machine; run `local-decider doctor` in a terminal";

async function errorOf(res: Response): Promise<string> {
  const body: unknown = await res.json().catch(() => null);
  const error = isRecord(body) ? body['error'] : undefined;
  return typeof error === 'string' && error !== ''
    ? error.slice(0, 300)
    : `HTTP ${String(res.status)}`;
}

function messageOf(body: unknown): string | null {
  const message = isRecord(body) ? body['message'] : undefined;
  return typeof message === 'string' ? message.slice(0, 300) : null;
}

function signalFor(options: CallOptions): AbortSignal {
  const timeout = AbortSignal.timeout(options.timeoutMs);
  return options.signal === undefined ? timeout : AbortSignal.any([timeout, options.signal]);
}

function budgetFor(timeoutMs: number): number | undefined {
  const budget = Math.floor(timeoutMs - BUDGET_MARGIN_MS);
  return Number.isFinite(budget) && budget > 0 ? budget : undefined;
}

/** With an unusable URL every call resolves to `null` or `false` without any I/O. */
export function createGateway(options: GatewayOptions): Gateway {
  const baseUrl = normaliseUrl(options.url);
  const socketPath =
    options.defaultEndpoint === true ? gatewaySocketPathForEnv(options.env ?? process.env) : null;
  const doFetch =
    options.fetch ?? (socketPath === null ? globalThis.fetch : socketFetch(socketPath));
  const token =
    baseUrl !== null &&
    options.token !== undefined &&
    options.token !== '' &&
    bearerAllowed(baseUrl)
      ? options.token
      : undefined;

  async function send(
    base: string,
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    call: CallOptions & { readonly control?: string },
  ): Promise<Response> {
    const headers: Record<string, string> = { accept: 'application/json' };
    headers['x-local-decider-client'] = options.clientId ?? 'pi/0.0.0';
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (token !== undefined) headers['authorization'] = `Bearer ${token}`;
    if (call.control !== undefined) headers['x-local-decider-control'] = call.control;
    return doFetch(`${base}${path}`, {
      method,
      headers,
      redirect: 'error',
      signal: signalFor(call),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function request(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    call: CallOptions,
  ): Promise<unknown> {
    if (baseUrl === null) return null;
    try {
      const res = await send(baseUrl, method, path, body, call);
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  }

  const readToken =
    options.controlToken ??
    ((): string | undefined => readControlToken(options.env ?? process.env));

  /** A control call: loopback only, with the control token; the response or why it failed. */
  async function control(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    call: CallOptions,
  ): Promise<Response | string> {
    if (baseUrl === null) return 'the gateway URL is not a valid http(s) URL';
    const secret = isLoopback(baseUrl) ? readToken() : undefined;
    if (secret === undefined || secret === '') return NO_CONTROL;
    try {
      return await send(baseUrl, method, path, body, { ...call, control: secret });
    } catch (error) {
      return error instanceof Error && error.name === 'TimeoutError'
        ? 'the gateway did not answer in time'
        : 'the gateway is unreachable';
    }
  }

  async function engineFix(action: string, call: CallOptions): Promise<FixResult> {
    const res = await control('POST', '/v1/engine/fix', { action }, call);
    if (typeof res === 'string') return { ok: false, error: res };
    if (!res.ok) return { ok: false, error: await errorOf(res) };
    return { ok: true, message: messageOf(await res.json().catch(() => null)) };
  }

  async function doctor(call: CallOptions): Promise<DoctorResult> {
    const res = await control('GET', '/v1/doctor', undefined, call);
    if (typeof res === 'string') return { ok: false, notFound: false, error: res };
    if (!res.ok) return { ok: false, notFound: res.status === 404, error: await errorOf(res) };
    const report = parseDoctorReport(await res.json().catch(() => null));
    return report === undefined
      ? { ok: false, notFound: false, error: 'the gateway sent no diagnostics' }
      : { ok: true, report };
  }

  let lastIssue: string | null = null;
  let lastActions: EngineActionInfo[] = [];

  async function healthStatus(call: CallOptions): Promise<string | null> {
    const res = await request('GET', '/health', undefined, call);
    lastIssue = engineIssueText(res);
    lastActions = parseEngineActions(isRecord(res) ? res['engineActions'] : undefined);
    return isRecord(res) && typeof res['status'] === 'string' ? res['status'] : null;
  }

  return {
    async decide(policy, req, call) {
      const budgetMs = req.budgetMs ?? budgetFor(call.timeoutMs);
      const body = budgetMs === undefined ? req : { ...req, budgetMs };
      const res = await request('POST', `/v1/decide/${encodeURIComponent(policy)}`, body, call);
      return isDecideReply(res) ? res : null;
    },
    async reportOutcome(decisionId, outcome, call) {
      const res = await request(
        'POST',
        '/v1/outcomes',
        { decisionId, outcome, source: 'user' },
        call,
      );
      return res !== null;
    },
    healthStatus,
    engineIssue: () => lastIssue,
    engineActions: () => lastActions,
    engineFix,
    doctor,
    async health(call) {
      const status = await healthStatus(call);
      return status !== null && status !== undefined && status !== 'down';
    },
    systemOne: async (body, call) => request('POST', '/v1/systemone', body, call),
  };
}
