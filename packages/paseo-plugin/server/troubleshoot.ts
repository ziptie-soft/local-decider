/** Daemon-side RPC handlers for the quick troubleshooting actions: engine fixes and diagnostics. */
import {
  ACTION_ID,
  NO_CONTROL,
  NO_DIAGNOSTICS,
  type DoctorResult,
  type EngineFixResult,
} from '../shared/troubleshoot.ts';
import { parseDoctorReport } from './core/engine-health.ts';
import type { HookDeps } from './deps.ts';

type Deps = Pick<HookDeps, 'gateway' | 'log'>;

const BAD_URL = 'The gateway URL in settings is not a valid http(s) URL.';
// An upgrade reinstalls the engine before it answers; stay under the 30 s RPC limit.
const FIX_TIMEOUT_MS = 25_000;
const DOCTOR_TIMEOUT_MS = 10_000;
const MAX_MESSAGE = 300;

function messageOf(body: unknown): string | null {
  const message = (body as { message?: unknown } | null)?.message;
  return typeof message === 'string' ? message.slice(0, MAX_MESSAGE) : null;
}

/** Apply fix `action`; an id the gateway could never offer is refused here, unsent. */
export async function engineFix(deps: Deps, action: string): Promise<EngineFixResult> {
  if (!ACTION_ID.test(action)) {
    return { ok: false, error: 'Not a fix the gateway offers.', message: null };
  }
  const gateway = await deps.gateway();
  if (gateway === null) {
    return { ok: false, error: BAD_URL, message: null };
  }
  if (!gateway.control) {
    return { ok: false, error: NO_CONTROL, message: null };
  }
  const res = await gateway.engineFix(action, { timeoutMs: FIX_TIMEOUT_MS });
  deps.log(`engine fix ${action}: ${res.ok ? 'applied' : res.error}`);
  return res.ok
    ? { ok: true, error: null, message: messageOf(res.body) ?? 'Applied.' }
    : { ok: false, error: res.error, message: null };
}

function failed(error: string, unsupported = false): DoctorResult {
  return { ok: false, error, unsupported, findings: [], log: [], actions: [] };
}

/** The gateway's findings, log tail and offered fixes; an older gateway says it has none. */
export async function runDoctor(deps: Pick<HookDeps, 'gateway'>): Promise<DoctorResult> {
  const gateway = await deps.gateway();
  if (gateway === null) return failed(BAD_URL);
  if (!gateway.control) return failed(NO_CONTROL);
  const res = await gateway.doctor({ timeoutMs: DOCTOR_TIMEOUT_MS });
  if (!res.ok) {
    return res.notFound ? failed(NO_DIAGNOSTICS, true) : failed(res.error);
  }
  const report = parseDoctorReport(res.body);
  if (report === undefined) return failed('The gateway sent no diagnostics.');
  return {
    ok: true,
    error: null,
    unsupported: false,
    findings: [...report.findings],
    log: [...report.log],
    actions: [...report.actions],
  };
}
