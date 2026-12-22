import {
  parseDoctorReport,
  parseEngineActions,
  parseEngineError,
  parseEngineWarnings,
  type DoctorReport,
  type EngineActionInfo,
  type EngineErrorInfo,
  type EngineWarningInfo,
} from './core/engine-health.ts';
import { parsePolicyList, type PolicyRow } from './core/policy-list.ts';
import type { OrcaPresetBody } from './core/routing-presets.ts';
import { readControlToken } from './launcher/local-token.ts';
import { gatewaySocketPathForEnv } from './launcher/socket-path.ts';
/**
 * A small fail-open client of the local-decider gateway: `POST /v1/decide/command-risk` and
 * `GET /health`. Every call has a hard timeout and resolves to `null` on any failure (gateway down,
 * slow, redirected, non-2xx, bad JSON), so the hook falls back to Orca's own behaviour. It never
 * throws, and never puts the token in a result or a log line.
 */
import { socketFetch } from './launcher/transport.ts';

/** A decision request (`command-risk`, `routing`), as `packages/core/src/decision.ts` `DecideRequest` accepts it. */
export interface DecideBody {
  readonly harness: 'orca';
  readonly sessionId?: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly workspace?: { readonly cwd: string };
  readonly call?: { readonly id: string };
  /** The agent turn, so the gateway shares one answer with the hooks (see `turnKeyOfPane`). */
  readonly turn?: { readonly key: string };
  /** Routing only: the model the launch asks for, `<agent>/<model>`, for savings stats. */
  readonly models?: { readonly requested: string };
}

export interface Decision {
  readonly decisionId: string;
  readonly mode: string;
  readonly action: string;
  readonly enforced: boolean;
  readonly answers: Readonly<Record<string, unknown>>;
  readonly error?: string;
  /** Routing only: the config.yaml preset target for a `route:<preset>` action; not validated. */
  readonly route?: unknown;
}

/** The gateway answered with HTTP 4xx: it runs, but refuses this request (old, or wrong token). */
export interface Rejected {
  readonly rejected: number;
}
export type DecideReply = Decision | Rejected | null;

export function isDecision(reply: DecideReply): reply is Decision {
  return reply !== null && !('rejected' in reply);
}

/** 408 and 429 mean "busy", not "refused", so they count as unreachable. */
function isRefusal(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** `/health` fields the plugin shows; every field but `status` is optional. */
export interface GatewayHealth {
  readonly status: string;
  readonly version?: string;
  readonly engine?: string;
  readonly model?: string;
  readonly engineState?: string;
  readonly p50Ms?: number;
  readonly p95Ms?: number;
  /** Why the gateway is not ok, as older gateways report it. */
  readonly detail?: string;
  /** Why the engine is not running, with the fix; newer gateways only. */
  readonly engineError?: EngineErrorInfo;
  /** What about a running engine needs attention; absent when there is none. */
  readonly engineWarnings?: readonly EngineWarningInfo[];
  /** The managed engine's upgrade job, when one ran since the gateway started. */
  readonly engineUpgrade?: EngineUpgrade;
  /** Fixes the gateway offers now (`POST /v1/engine/fix`); absent when there is none. */
  readonly engineActions?: readonly EngineActionInfo[];
}

/** `/health`'s `engineUpgrade`: the `POST /v1/engine/upgrade` job. */
export interface EngineUpgrade {
  readonly state: 'running' | 'done' | 'failed';
  readonly from?: string;
  readonly to?: string;
  readonly message?: string;
}

/** `POST /v1/engine/upgrade`: started or already running (202), or already current (200). */
export type UpgradeResult =
  | { readonly ok: true; readonly status: 'started' | 'running' | 'current' }
  | { readonly ok: false; readonly status?: number; readonly message: string };

/** `POST /v1/engine/fix`: the gateway's message, or why it refused (409: not offered now). */
export type FixResult =
  | { readonly ok: true; readonly message: string }
  | { readonly ok: false; readonly status?: number; readonly message: string };

/** `GET /v1/doctor`: the report, or why there is none (404: an older gateway). */
export type DoctorResult =
  | { readonly ok: true; readonly report: DoctorReport }
  | { readonly ok: false; readonly status?: number; readonly message: string };

export type PolicyMode = 'off' | 'shadow' | 'act';
export type ControlResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status?: number; readonly message: string };

/** A control call's answer: the reply body on success, the gateway's error text otherwise. */
export type ControlBody =
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly status?: number; readonly message: string };

export interface GatewayClient {
  /** The decision; null when the gateway is unreachable; `Rejected` on a 4xx refusal. */
  decide(policy: string, body: DecideBody, timeoutMs: number): Promise<DecideReply>;
  /** The gateway's `/health` (`status` is `ok`, `degraded`, `down`), or null when unreachable. */
  health(timeoutMs: number): Promise<GatewayHealth | null>;
  /** The rows of `GET /v1/policies` in one request, or null when it fails. */
  policies(timeoutMs: number): Promise<PolicyRow[] | null>;
  /** `POST /v1/policies/:id/mode`. Gateway-wide; needs the local control token. */
  setPolicyMode(policy: string, mode: PolicyMode, timeoutMs: number): Promise<ControlResult>;
  /** `POST /v1/policies/:id/variant`. Gateway-wide; needs the local control token. */
  setPolicyVariant(policy: string, variant: string, timeoutMs: number): Promise<ControlResult>;
  /** A control-route GET (`/v1/engines`, `/v1/config`): the parsed body. Needs the local control token. */
  controlGet(path: string, timeoutMs: number): Promise<ControlBody>;
  /** `POST /v1/engine/load` or `/unload`; 200 and 202 are ok. */
  engineLoad(action: 'load' | 'unload', timeoutMs: number): Promise<ControlResult>;
  /** `POST /v1/engine/upgrade`: upgrade the managed engine venv. Gateway-wide; needs control. */
  engineUpgrade(timeoutMs: number): Promise<UpgradeResult>;
  /** `POST /v1/engine/fix` `{action}`: apply one of `engineActions`. Gateway-wide; needs control. */
  engineFix(action: string, timeoutMs: number): Promise<FixResult>;
  /** `GET /v1/doctor`: what `local-decider doctor` prints. Needs control. */
  doctor(timeoutMs: number): Promise<DoctorResult>;
  /** `POST /v1/engine`: run this catalog model as the default. Gateway-wide; needs control. */
  engineUse(
    engine: string,
    model: string,
    timeoutMs: number,
    device?: string,
  ): Promise<ControlResult>;
  /** `POST /v1/policies/:id/selection`: its own model, or `{clear: true}`. Gateway-wide. */
  setPolicySelection(
    policy: string,
    body: { readonly clear: true } | { readonly engine: string; readonly model: string },
    timeoutMs: number,
  ): Promise<ControlResult>;
  /** `POST /v1/routing/presets`: map or remove an Orca preset. Gateway-wide; needs control. */
  setRoutingPreset(body: OrcaPresetBody, timeoutMs: number): Promise<ControlResult>;
  /** `POST /v1/engine/mode`: automatic model selection. Gateway-wide; needs control. */
  engineAuto(timeoutMs: number): Promise<ControlResult>;
  /** `POST /v1/engine/lifecycle`: eager (never unload) or lazy with the idle minutes. Gateway-wide. */
  engineLifecycle(
    lifecycle: 'lazy' | 'eager',
    idleUnloadMinutes: number,
    timeoutMs: number,
  ): Promise<ControlResult>;
  /** `POST /v1/models/download`: start downloading a catalog model. Gateway-wide; needs control. */
  modelDownload(engine: string, model: string, timeoutMs: number): Promise<ControlResult>;
  /** `POST /v1/models/remove`: delete a downloaded model. Gateway-wide; needs control. */
  modelRemove(engine: string, model: string, timeoutMs: number): Promise<ControlResult>;
  /** `POST /v1/benchmark`: measure every installed model. Gateway-wide; needs control. */
  benchmarkStart(timeoutMs: number): Promise<ControlResult>;
  /** `POST /v1/benchmark/cancel`: stop the running benchmark. Gateway-wide; needs control. */
  benchmarkCancel(timeoutMs: number): Promise<ControlResult>;
  /** `GET /v1/stats?days= (plus `&hours=` for a rolling window): the rows, or null. */
  stats(days: number, timeoutMs: number, hours?: number): Promise<unknown[] | null>;
  /** Whether control calls can be sent: `remote` URLs never get the control token. */
  control(): 'ok' | 'no-token' | 'remote';
  /** Whether requests carry the bearer token: one is set and the URL is https or loopback. */
  bearer(): boolean;
}

export interface ClientOptions {
  readonly url: string;
  readonly defaultEndpoint: boolean;
  readonly clientId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly token?: string | undefined;
  readonly fetch?: typeof fetch;
  /** The control token, read per call; defaults to the gateway's config directory. */
  readonly controlToken?: () => string | undefined;
}

const DECISION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** Kept back from the call's timeout so the gateway answers before the client gives up. */
const ROUND_TRIP_MS = 300;
const MESSAGE_CHARS = 200;
const CONTROL_HEADER = 'x-local-decider-control';

function baseOf(raw: string): URL | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  const usable =
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.username === '' &&
    url.password === '';
  return usable ? url : null;
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/** The bearer token goes only to an https URL or a loopback host. */
function tokenFor(base: URL, token: string | undefined): string | undefined {
  if (token === undefined || token === '') return undefined;
  return base.protocol === 'https:' || isLoopback(base.hostname) ? token : undefined;
}

function asDecision(value: unknown): Decision | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const ok =
    typeof v['decisionId'] === 'string' &&
    DECISION_ID.test(v['decisionId']) &&
    typeof v['mode'] === 'string' &&
    typeof v['action'] === 'string' &&
    typeof v['enforced'] === 'boolean' &&
    typeof v['answers'] === 'object' &&
    v['answers'] !== null &&
    (v['error'] === undefined || typeof v['error'] === 'string');
  return ok ? (v as unknown as Decision) : null;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

const TEXT_MAX = 200;

function boundedText(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, TEXT_MAX) : undefined;
}

function asUpgrade(value: unknown): EngineUpgrade | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const state = v['state'];
  if (state !== 'running' && state !== 'done' && state !== 'failed') return undefined;
  const optional = {
    from: boundedText(v['from']),
    to: boundedText(v['to']),
    message: boundedText(v['message']),
  };
  const known = Object.entries(optional).filter(([, x]) => x !== undefined);
  return { state, ...Object.fromEntries(known) };
}

function warningsOf(value: unknown): readonly EngineWarningInfo[] | undefined {
  const warnings = parseEngineWarnings(value);
  return warnings.length === 0 ? undefined : warnings;
}

function actionsOf(value: unknown): readonly EngineActionInfo[] | undefined {
  const actions = parseEngineActions(value);
  return actions.length === 0 ? undefined : actions;
}

function fixMessage(body: unknown): string {
  const message =
    typeof body === 'object' && body !== null ? (body as { message?: unknown }).message : undefined;
  return boundedText(message) ?? 'done';
}

function asHealth(value: unknown): GatewayHealth | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const status = str(v['status']);
  if (status === undefined) return null;
  const optional = {
    version: str(v['version']),
    engine: str(v['engine']),
    model: str(v['model']),
    engineState: str(v['engineState']),
    p50Ms: num(v['p50Ms']),
    p95Ms: num(v['p95Ms']),
    detail: boundedText(v['detail']),
    engineError: parseEngineError(v['engineError']),
    engineWarnings: warningsOf(v['engineWarnings']),
    engineUpgrade: asUpgrade(v['engineUpgrade']),
    engineActions: actionsOf(v['engineActions']),
  };
  const known = Object.entries(optional).filter(([, x]) => x !== undefined);
  return { status, ...Object.fromEntries(known) };
}

/** The gateway's error text, with every copy of the control token and the bearer token taken out. */
function errorText(body: unknown, secrets: readonly string[]): string {
  const text =
    typeof body === 'object' && body !== null
      ? str((body as { error?: unknown }).error)
      : undefined;
  const raw = text ?? 'the gateway refused the request';
  const clean = secrets.reduce((t, s) => (s === '' ? t : t.replaceAll(s, '[redacted]')), raw);
  return clean.slice(0, MESSAGE_CHARS);
}

interface Reply {
  readonly status: number;
  readonly body: unknown;
}

interface CallOptions {
  readonly method?: 'GET' | 'POST';
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  /** Read the body of a non-2xx reply too, for its error text. */
  readonly errorBody?: boolean;
}

export function createGatewayClient(options: ClientOptions): GatewayClient {
  const base = baseOf(options.url);
  const socket = options.defaultEndpoint ? gatewaySocketPathForEnv(options.env) : null;
  const send = options.fetch ?? (socket === null ? globalThis.fetch : socketFetch(socket));
  const token = base === null ? undefined : tokenFor(base, options.token);
  const prefix = base === null ? '' : `${base.origin}${base.pathname.replace(/\/+$/, '')}`;

  const controlToken =
    options.controlToken ?? ((): string | undefined => readControlToken(options.env));
  const local = socket !== null || (base !== null && isLoopback(base.hostname));

  function requestHeaders(opts: CallOptions): Headers {
    const headers = new Headers({
      'accept': 'application/json',
      'x-local-decider-client': options.clientId,
      ...opts.headers,
    });
    if (opts.body !== undefined) headers.set('content-type', 'application/json');
    if (token !== undefined) headers.set('authorization', `Bearer ${token}`);
    return headers;
  }

  async function call(
    path: string,
    timeoutMs: number,
    opts: CallOptions = {},
  ): Promise<Reply | null> {
    if (base === null) return null;
    try {
      const res = await send(prefix + path, {
        method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
        headers: requestHeaders(opts),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
      });
      if (!res.ok && opts.errorBody !== true) return { status: res.status, body: undefined };
      return { status: res.status, body: await res.json().catch(() => undefined) };
    } catch {
      return null;
    }
  }

  function control(): 'ok' | 'no-token' | 'remote' {
    if (!local) return 'remote';
    return controlToken() === undefined ? 'no-token' : 'ok';
  }

  async function controlCall(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<ControlBody> {
    const state = control();
    if (state === 'remote') return { ok: false, message: 'needs a local gateway' };
    const secret = controlToken();
    if (state === 'no-token' || secret === undefined) {
      return { ok: false, message: 'needs the local control token' };
    }
    const reply = await call(path, timeoutMs, {
      method,
      ...(method === 'POST' ? { body } : {}),
      headers: { [CONTROL_HEADER]: secret },
      errorBody: true,
    });
    if (reply === null) return { ok: false, message: 'gateway unreachable' };
    if (reply.status >= 200 && reply.status < 300) return { ok: true, body: reply.body };
    return {
      ok: false,
      status: reply.status,
      message: errorText(reply.body, [secret, ...(token === undefined ? [] : [token])]),
    };
  }

  /** A POST whose answer body is not needed. */
  async function controlPost(
    path: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<ControlResult> {
    const reply = await controlCall('POST', path, body, timeoutMs);
    return reply.ok ? { ok: true } : reply;
  }

  return {
    async decide(policy, body, timeoutMs) {
      const budgetMs = timeoutMs - ROUND_TRIP_MS;
      const payload = budgetMs > 0 ? { ...body, budgetMs } : body;
      const reply = await call(`/v1/decide/${encodeURIComponent(policy)}`, timeoutMs, {
        body: payload,
      });
      if (reply !== null && isRefusal(reply.status)) return { rejected: reply.status };
      return asDecision(reply?.body);
    },
    async health(timeoutMs) {
      return asHealth((await call('/health', timeoutMs))?.body);
    },
    async policies(timeoutMs) {
      const reply = await call('/v1/policies', timeoutMs);
      return reply === null ? null : parsePolicyList(reply.body);
    },
    setPolicyMode(policy, mode, timeoutMs) {
      return controlPost(`/v1/policies/${encodeURIComponent(policy)}/mode`, { mode }, timeoutMs);
    },
    setPolicyVariant(policy, variant, timeoutMs) {
      return controlPost(
        `/v1/policies/${encodeURIComponent(policy)}/variant`,
        { variant },
        timeoutMs,
      );
    },
    controlGet(path, timeoutMs) {
      return controlCall('GET', path, undefined, timeoutMs);
    },
    engineLoad(action, timeoutMs) {
      return controlPost(`/v1/engine/${action}`, {}, timeoutMs);
    },
    async engineUpgrade(timeoutMs) {
      const reply = await controlCall('POST', '/v1/engine/upgrade', {}, timeoutMs);
      if (!reply.ok) return reply;
      const status =
        typeof reply.body === 'object' && reply.body !== null
          ? (reply.body as { status?: unknown }).status
          : undefined;
      return status === 'started' || status === 'running' || status === 'current'
        ? { ok: true, status }
        : { ok: true, status: 'started' };
    },
    async engineFix(action, timeoutMs) {
      const reply = await controlCall('POST', '/v1/engine/fix', { action }, timeoutMs);
      return reply.ok ? { ok: true, message: fixMessage(reply.body) } : reply;
    },
    async doctor(timeoutMs) {
      const reply = await controlCall('GET', '/v1/doctor', undefined, timeoutMs);
      if (!reply.ok) return reply;
      const report = parseDoctorReport(reply.body);
      return report === undefined
        ? { ok: false, message: 'the gateway sent no diagnostics' }
        : { ok: true, report };
    },
    engineUse(engine, model, timeoutMs, device) {
      return controlPost(
        '/v1/engine',
        device === undefined ? { engine, model } : { engine, model, device },
        timeoutMs,
      );
    },
    setPolicySelection(policy, body, timeoutMs) {
      return controlPost(`/v1/policies/${encodeURIComponent(policy)}/selection`, body, timeoutMs);
    },
    setRoutingPreset(body, timeoutMs) {
      return controlPost('/v1/routing/presets', body, timeoutMs);
    },
    engineAuto(timeoutMs) {
      return controlPost('/v1/engine/mode', { mode: 'auto' }, timeoutMs);
    },
    engineLifecycle(lifecycle, idleUnloadMinutes, timeoutMs) {
      return controlPost('/v1/engine/lifecycle', { lifecycle, idleUnloadMinutes }, timeoutMs);
    },
    modelDownload(engine, model, timeoutMs) {
      return controlPost('/v1/models/download', { engine, model }, timeoutMs);
    },
    modelRemove(engine, model, timeoutMs) {
      return controlPost('/v1/models/remove', { engine, model }, timeoutMs);
    },
    benchmarkStart(timeoutMs) {
      return controlPost('/v1/benchmark', { scope: 'installed', client: 'api' }, timeoutMs);
    },
    benchmarkCancel(timeoutMs) {
      return controlPost('/v1/benchmark/cancel', {}, timeoutMs);
    },
    async stats(days, timeoutMs, hours) {
      const window = hours === undefined ? '' : `&hours=${Math.trunc(hours)}`;
      const rows = (await call(`/v1/stats?days=${Math.trunc(days)}${window}`, timeoutMs))?.body;
      return Array.isArray(rows) ? (rows as unknown[]) : null;
    },
    control,
    bearer: () => token !== undefined,
  };
}
