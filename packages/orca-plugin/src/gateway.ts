import { gatewaySocketPathForEnv } from './launcher/socket-path.ts';
/**
 * A small fail-open client of the local-decider gateway: `POST /v1/decide/command-risk` and
 * `GET /health`. Every call has a hard timeout and resolves to `null` on any failure (gateway down,
 * slow, redirected, non-2xx, bad JSON), so the hook falls back to Orca's own behaviour. It never
 * throws, and never puts the token in a result or a log line.
 */
import { socketFetch } from './launcher/transport.ts';

/** The `command-risk` request, as `packages/core/src/decision.ts` `DecideRequest` accepts it. */
export interface DecideBody {
  readonly harness: 'orca';
  readonly sessionId?: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly workspace?: { readonly cwd: string };
  readonly call?: { readonly id: string };
}

export interface Decision {
  readonly decisionId: string;
  readonly mode: string;
  readonly action: string;
  readonly enforced: boolean;
  readonly answers: Readonly<Record<string, unknown>>;
  readonly error?: string;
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

export interface GatewayClient {
  /** The decision; null when the gateway is unreachable; `Rejected` on a 4xx refusal. */
  decide(policy: string, body: DecideBody, timeoutMs: number): Promise<DecideReply>;
  /** The gateway's `/health` status (`ok`, `degraded`, `down`), or null when unreachable. */
  health(timeoutMs: number): Promise<string | null>;
}

export interface ClientOptions {
  readonly url: string;
  readonly defaultEndpoint: boolean;
  readonly clientId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly token?: string | undefined;
  readonly fetch?: typeof fetch;
}

const DECISION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
/** Kept back from the call's timeout so the gateway answers before the client gives up. */
const ROUND_TRIP_MS = 300;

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

export function createGatewayClient(options: ClientOptions): GatewayClient {
  const base = baseOf(options.url);
  const socket = options.defaultEndpoint ? gatewaySocketPathForEnv(options.env) : null;
  const send = options.fetch ?? (socket === null ? globalThis.fetch : socketFetch(socket));
  const token = base === null ? undefined : tokenFor(base, options.token);
  const prefix = base === null ? '' : `${base.origin}${base.pathname.replace(/\/+$/, '')}`;

  async function call(
    path: string,
    timeoutMs: number,
    body?: unknown,
  ): Promise<{ readonly status: number; readonly body: unknown } | null> {
    if (base === null) return null;
    const headers = new Headers({
      'accept': 'application/json',
      'x-local-decider-client': options.clientId,
    });
    if (body !== undefined) headers.set('content-type', 'application/json');
    if (token !== undefined) headers.set('authorization', `Bearer ${token}`);
    try {
      const res = await send(prefix + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!res.ok) return { status: res.status, body: undefined };
      return { status: res.status, body: await res.json() };
    } catch {
      return null;
    }
  }

  return {
    async decide(policy, body, timeoutMs) {
      const budgetMs = timeoutMs - ROUND_TRIP_MS;
      const payload = budgetMs > 0 ? { ...body, budgetMs } : body;
      const reply = await call(`/v1/decide/${encodeURIComponent(policy)}`, timeoutMs, payload);
      if (reply !== null && isRefusal(reply.status)) return { rejected: reply.status };
      return asDecision(reply?.body);
    },
    async health(timeoutMs) {
      const reply = (await call('/health', timeoutMs))?.body;
      if (typeof reply !== 'object' || reply === null) return null;
      const status = (reply as Record<string, unknown>)['status'];
      return typeof status === 'string' ? status : null;
    },
  };
}
