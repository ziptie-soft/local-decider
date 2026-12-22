/**
 * Quick troubleshooting: the fixes the gateway offers (`/health.engineActions`, applied with
 * `POST /v1/engine/fix`) and its diagnostics (`GET /v1/doctor`), as the client shows them.
 */
import { z } from 'zod';

/** The gateway's action ids: `upgrade-engine`, `set-device:mps`, `remove-extra-arg:--flag`. */
export const ACTION_ID = /^[a-z][a-z0-9-]*(:[A-Za-z0-9._-]{1,60})?$/;

export const NO_DIAGNOSTICS =
  'This gateway version has no diagnostics; run `local-decider doctor` in a terminal.';
export const NO_PROBLEMS = 'No engine problems found.';
export const NO_CONTROL =
  'Needs the local gateway and its control token on the daemon machine; run `local-decider doctor` there.';

/** How many engine log lines the diagnostics show. */
const LOG_LINES = 12;

export const engineActionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
});

export type EngineAction = z.output<typeof engineActionSchema>;

const doctorFindingSchema = z.object({
  level: z.enum(['error', 'warn']),
  message: z.string(),
  fix: z.string().optional(),
});

type DoctorFinding = z.output<typeof doctorFindingSchema>;

export const doctorResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().nullable(),
  /** The gateway has no `/v1/doctor` (older than 3.8). */
  unsupported: z.boolean(),
  findings: z.array(doctorFindingSchema),
  log: z.array(z.string()),
  actions: z.array(engineActionSchema),
});

export type DoctorResult = z.output<typeof doctorResultSchema>;

export const engineFixResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().nullable(),
  message: z.string().nullable(),
});

export type EngineFixResult = z.output<typeof engineFixResultSchema>;

/** `message. Fix: fix` for one finding. */
function findingText(finding: DoctorFinding): string {
  const message = finding.message.replace(/\.+$/u, '');
  return finding.fix === undefined ? `${message}.` : `${message}. Fix: ${finding.fix}`;
}

/** The last `LOG_LINES` lines, as one monospace block; null without a log. */
export function logTail(log: readonly string[]): string | null {
  const lines = log.slice(-LOG_LINES);
  return lines.length === 0 ? null : lines.join('\n');
}

export interface TroubleshootLine {
  readonly tone: 'error' | 'warning' | 'success' | 'info';
  readonly text: string;
}

/** A fix's result line: the gateway's message, or why it refused (e.g. a 409 "not offered"). */
export function fixLine(res: EngineFixResult): {
  readonly tone: 'error' | 'success';
  readonly text: string;
} {
  return res.ok
    ? { tone: 'success', text: res.message ?? 'Applied.' }
    : { tone: 'error', text: res.error ?? 'The gateway refused without a reason.' };
}

/** The diagnostics as lines: each finding with its fix, "no problems", or why there are none. */
export function doctorLines(result: DoctorResult): TroubleshootLine[] {
  if (!result.ok) {
    return [
      {
        tone: result.unsupported ? 'info' : 'error',
        text: result.error ?? 'The gateway did not answer.',
      },
    ];
  }
  if (result.findings.length === 0) return [{ tone: 'success', text: NO_PROBLEMS }];
  return result.findings.map((finding) => ({
    tone: finding.level === 'error' ? 'error' : 'warning',
    text: findingText(finding),
  }));
}
