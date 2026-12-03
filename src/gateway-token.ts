/**
 * The bearer token for a gateway started with LOCAL_DECIDER_TOKEN. Orca's worker does not inherit
 * Orca's environment, so the token lives in the plugin's secret store (`secrets:own`), written by
 * the panel; LOCAL_DECIDER_TOKEN is the fallback when the worker runs outside Orca. Both sources
 * must pass `isTokenValue`. Never throws and never logs; the value leaves this module only as
 * `GatewayToken.value`.
 */
import { within } from './bounded.ts';
import {
  GATEWAY_TOKEN_SECRET,
  isTokenValue,
  type TokenSource,
  type TokenStorage,
} from './panel-protocol.ts';
import type { HostCall } from './workspaces.ts';

const SECRET_TIMEOUT_MS = 1000;

export interface GatewayToken {
  readonly value: string | undefined;
  readonly source: TokenSource;
  readonly storage: TokenStorage;
}

/** LOCAL_DECIDER_TOKEN when it is a valid token, else none. */
export function tokenFromEnv(
  env: NodeJS.ProcessEnv,
  storage: TokenStorage = 'unknown',
): GatewayToken {
  const value = env['LOCAL_DECIDER_TOKEN'];
  return isTokenValue(value)
    ? { value, source: 'env', storage }
    : { value: undefined, source: 'none', storage };
}

async function ask(call: HostCall, method: string, params: unknown): Promise<unknown> {
  try {
    return await within(call(method, params), SECRET_TIMEOUT_MS);
  } catch {
    return undefined;
  }
}

function storedValue(reply: unknown): string | undefined {
  const value = (reply as { value?: unknown } | null | undefined)?.value;
  return isTokenValue(value) ? value : undefined;
}

function storageOf(reply: unknown): TokenStorage {
  const status = (reply as { status?: unknown } | null | undefined)?.status;
  return status === 'os-keyring' || status === 'unavailable' ? status : 'unknown';
}

/**
 * The stored secret when it is valid, else LOCAL_DECIDER_TOKEN, else none. A stored secret Orca
 * still returns is used even when protection reads `unavailable`: protection gates new writes only.
 */
export async function readGatewayToken(
  call: HostCall,
  env: NodeJS.ProcessEnv,
): Promise<GatewayToken> {
  const [secret, protection] = await Promise.all([
    ask(call, 'secrets.get', { key: GATEWAY_TOKEN_SECRET }),
    ask(call, 'secrets.protection', {}),
  ]);
  const storage = storageOf(protection);
  const value = storedValue(secret);
  return value === undefined ? tokenFromEnv(env, storage) : { value, source: 'secret', storage };
}
