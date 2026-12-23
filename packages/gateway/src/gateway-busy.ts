/**
 * `gateway run` when another gateway already writes the database (`run/db.lock`). A service
 * manager restarts a failed start (launchd's KeepAlive, systemd's Restart=on-failure), so failing
 * while a healthy gateway serves would loop forever: yield to it and exit 0 instead.
 */
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { OwnerLockBusyError, ownerLockHolder } from './owner-lock.ts';

const DB_LOCK_NAME = 'db.lock';

/** How long to wait for a holder that is still starting (it takes the lock before it listens). */
const HEALTH_WAIT_MS = 15_000;
const HEALTH_STEP_MS = 500;

export interface BusyDeps {
  readonly holder?: (path: string) => { readonly pid: number; readonly live: boolean } | undefined;
  /** Whether something answers `url` over HTTP. */
  readonly answers?: (url: string) => Promise<boolean>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly waitMs?: number;
}

/** `/health` on the configured port, a wildcard bind reached through loopback. */
export function healthUrl(config: { readonly host: string; readonly port: number }): string {
  const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  const formatted = host.includes(':') ? `[${host}]` : host;
  return `http://${formatted}:${String(config.port)}/health`;
}

async function answersHttp(url: string): Promise<boolean> {
  try {
    await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(1000) });
    return true;
  } catch {
    return false;
  }
}

async function waitForAnswer(url: string, deps: BusyDeps): Promise<boolean> {
  const answers = deps.answers ?? answersHttp;
  const pause = deps.sleep ?? sleep;
  const steps = Math.max(1, Math.ceil((deps.waitMs ?? HEALTH_WAIT_MS) / HEALTH_STEP_MS));
  for (let step = 0; step < steps; step += 1) {
    if (await answers(url)) return true;
    await pause(HEALTH_STEP_MS);
  }
  return answers(url);
}

export type BusyOutcome =
  | { readonly kind: 'yield'; readonly message: string }
  | { readonly kind: 'fail'; readonly error: Error };

/**
 * What to do when the gateway failed to start with `error`: undefined when it is not the database
 * lock (rethrow it), `yield` when a live gateway holds the lock and answers `/health`, else `fail`
 * with the holder named.
 */
export async function busyGatewayOutcome(
  error: unknown,
  config: { readonly host: string; readonly port: number },
  deps: BusyDeps = {},
): Promise<BusyOutcome | undefined> {
  if (!(error instanceof OwnerLockBusyError) || basename(error.lockPath) !== DB_LOCK_NAME) {
    return undefined;
  }
  const holder = (deps.holder ?? ownerLockHolder)(error.lockPath);
  if (holder === undefined || !holder.live) return undefined;
  const url = healthUrl(config);
  const pid = String(holder.pid);
  if (await waitForAnswer(url, deps)) {
    return {
      kind: 'yield',
      message: `another gateway (pid ${pid}) holds ${error.lockPath} and answers ${url}; not starting a second one`,
    };
  }
  return {
    kind: 'fail',
    error: new Error(
      `${error.message}: held by pid ${pid}, which does not answer ${url} (another port, or hung); stop it or wait for it to exit`,
      { cause: error },
    ),
  };
}
