/**
 * Claude Code `SessionStart`: one gateway health check, so a session that starts without the
 * gateway says so once. Healthy → no output. Never prints the URL's userinfo, path or the token.
 */
import {
  fixText,
  parseEngineError,
  parseEngineWarnings,
  str,
  type GatewayClient,
  type GatewayHealth,
} from '@ziptie-soft/local-decider-core';
import { isLoopbackUrl } from '@ziptie-soft/local-decider-launcher';
import { gatewaySocketPathForEnv } from '@ziptie-soft/local-decider-launcher/socket-path';

import { gatewayClient, hooksClientId } from './gateway-client.ts';
import { gatewayConfig, type Env } from './gateway-config.ts';
import type { HookHarness } from './mapping.ts';

/** Gateway health; `null` when unreachable, slow or erroring. */
export type Health = () => Promise<GatewayHealth | null>;

/** SessionStart has a short hook timeout: never spend more than this on the check. */
const HEALTH_TIMEOUT_MS = 1000;
const MAX_DETAIL = 120;
const MAX_STATUS = 20;
const MAX_REASON = 200;
const MAX_FIX = 240;
/** Warnings worth a line at every session start while the gateway is ok; the rest stay quiet. */
const NOTED_WARNINGS: ReadonlySet<string> = new Set(['outdated-engine', 'unsupported-arg']);
const GUIDE_URL_BASE = 'https://github.com/ziptie-soft/local-decider/blob/master/docs/';
export const LEGACY_DETAIL_PREFIX = 'an older gateway runs on';
/** Where to look next when the gateway diagnosed its engine; Claude Code has no buttons. */
const DIAGNOSE_HINT = 'Diagnose: local-decider doctor';

export function guideUrl(harness: HookHarness): string {
  return `${GUIDE_URL_BASE}install-${harness}.ai.md`;
}

export function healthFromEnv(
  env: Env,
  timeoutMs: number,
  harness: HookHarness = 'claude',
): Health {
  const config = gatewayConfig(env);
  const client = gatewayClient(env, Math.min(timeoutMs, HEALTH_TIMEOUT_MS), harness);
  const socketPath = config.defaultEndpoint ? gatewaySocketPathForEnv(env) : null;
  return () => socketAwareHealth(client, config.url, socketPath, harness);
}

async function socketAwareHealth(
  client: GatewayClient,
  url: string,
  socketPath: string | null,
  harness: HookHarness,
): Promise<GatewayHealth | null> {
  const health = await client.health();
  if (health !== null || socketPath === null) return health;
  return legacyHealth(url, harness);
}

async function legacyHealth(url: string, harness: HookHarness): Promise<GatewayHealth | null> {
  try {
    const response = await fetch(new URL('/health', url), {
      method: 'GET',
      redirect: 'error',
      headers: { 'x-local-decider-client': hooksClientId(harness) },
      signal: AbortSignal.timeout(250),
    });
    const value: unknown = await response.json();
    if (
      typeof value !== 'object' ||
      value === null ||
      typeof (value as Record<string, unknown>)['status'] !== 'string' ||
      (value as Record<string, unknown>)['instance'] !== undefined
    )
      return null;
    const port = new URL(url).port || '8765';
    return {
      status: 'down',
      detail: `${LEGACY_DETAIL_PREFIX} :${port} without a socket; run \`local-decider gateway restart\``,
    };
  } catch {
    return null;
  }
}

/** Gateway text, reduced to printable ASCII on one line and at most `max` characters. */
export function printable(text: string, max: number): string {
  return text
    .replace(/[^\x20-\x7e]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
}

function originOf(url: string): string {
  try {
    const { origin } = new URL(url);
    return origin === 'null' ? 'an invalid URL' : origin;
  } catch {
    return 'an invalid URL';
  }
}

function message(text: string): string {
  return `${JSON.stringify({ systemMessage: `local-decider: ${text}` })}\n`;
}

/** `<reason>. Fix: <fix>`, printable and bounded; '' when the reason has nothing printable. */
function withFix(info: { message: string; hint?: string; command?: string }): string {
  const reason = printable(info.message, MAX_REASON).replace(/\.$/, '');
  if (reason === '') return '';
  const fix = printable(fixText(info.hint, info.command) ?? '', MAX_FIX);
  return fix === '' ? reason : `${reason}. Fix: ${fix}`;
}

/** The gateway's diagnosis of its failed engine, with the fix; '' from an older gateway. */
function engineErrorText(health: GatewayHealth): string {
  const error = parseEngineError(health.engineError);
  return error === undefined ? '' : withFix(error);
}

/** One line about a setup warning worth knowing on an ok gateway, or null. */
function warningLine(health: GatewayHealth | null): string | null {
  if (health?.status !== 'ok') return null;
  const warning = parseEngineWarnings(health.engineWarnings).find((w) =>
    NOTED_WARNINGS.has(w.kind),
  );
  const text = warning === undefined ? '' : withFix(warning);
  return text === '' ? null : `engine warning: ${text}`;
}

/** What to tell the user about `health` at `at`; `null` when the gateway is healthy. */
function problem(health: GatewayHealth | null, at: string): string | null {
  if (typeof health !== 'object' || health === null) {
    return `${at} is not reachable; only the built-in command guard is active`;
  }
  if (health.status === 'ok') {
    return null;
  }
  const status = printable(str(health.status) ?? '', MAX_STATUS) || 'unhealthy';
  const raw = typeof health.detail === 'string' ? health.detail : health.engineState;
  const detail =
    engineErrorText(health) || (typeof raw === 'string' ? printable(raw, MAX_DETAIL) : '');
  return detail === '' ? `${at} is ${status}` : `${at} is ${status}: ${detail}`;
}

/** An older gateway on the port without a socket: restarting it is the fix, not starting one. */
function isLegacy(health: GatewayHealth | null): boolean {
  return (
    health?.status === 'down' &&
    typeof health.detail === 'string' &&
    health.detail.startsWith(LEGACY_DETAIL_PREFIX)
  );
}

/** `LOCAL_DECIDER_AUTOSTART` unset or not `0`/`off`/`false`. */
function autostartOn(env: Env): boolean {
  const autostart = env['LOCAL_DECIDER_AUTOSTART']?.toLowerCase();
  return autostart !== '0' && autostart !== 'off' && autostart !== 'false';
}

/** The hook's stdout: a `systemMessage` when the gateway is unreachable or not ok, else empty. */
export async function sessionStart(
  harness: HookHarness,
  env: Env,
  health: Health,
  startGateway?: () => void,
): Promise<string> {
  const url = gatewayConfig(env).url;
  const healthResult = await health();
  const found = problem(healthResult, `gateway at ${originOf(url)}`);
  if (found === null) return quietOrWarning(harness, healthResult);
  // A gateway that diagnosed its engine answers already: starting another cannot fix it.
  const diagnosed = parseEngineError(healthResult?.engineError) !== undefined;
  const legacy = isLegacy(healthResult);
  const shouldStart =
    !legacy && !diagnosed && startGateway !== undefined && isLoopbackUrl(url) && autostartOn(env);
  if (shouldStart) startGateway();
  if (harness !== 'claude') return '';
  if (shouldStart) return message(`${found}; the gateway is starting in the background`);
  if (diagnosed) return message(`${found}. ${DIAGNOSE_HINT}`);
  if (legacy) return message(found);
  return message(`${found}. Setup guide: ${guideUrl(harness)}`);
}

/** An ok gateway prints nothing, unless Claude Code should hear about a noted engine warning. */
function quietOrWarning(harness: HookHarness, health: GatewayHealth | null): string {
  const line = harness === 'claude' ? warningLine(health) : null;
  return line === null ? '' : message(line);
}
