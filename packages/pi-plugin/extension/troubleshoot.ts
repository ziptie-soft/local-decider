/**
 * `/local-decider doctor` and `/local-decider fix <id>`: the gateway's diagnostics and the fixes
 * it offers, as plain text for pi's notifications.
 */
import type { EngineActionInfo } from './core/engine-health.ts';
import type { DoctorResult, FixResult } from './gateway.ts';

/** The gateway's action ids: `upgrade-engine`, `set-device:mps`, `remove-extra-arg:--flag`. */
export const ACTION_ID = /^[a-z][a-z0-9-]*(:[A-Za-z0-9._-]{1,60})?$/;

const LOG_LINES = 12;

const NO_DIAGNOSTICS =
  'local-decider: this gateway version has no diagnostics; run `local-decider doctor` in a terminal';

/** `fix: /local-decider fix <id>` for each offered fix; empty without any. */
export function fixHints(actions: readonly EngineActionInfo[]): string[] {
  return actions.map((action) => `fix: /local-decider fix ${action.id}`);
}

function actionLines(actions: readonly EngineActionInfo[]): string[] {
  if (actions.length === 0) return [];
  return [
    'Fixes:',
    ...actions.map((action) => {
      const about = action.description === undefined ? '' : ` (${action.description})`;
      return `  /local-decider fix ${action.id}: ${action.label}${about}`;
    }),
  ];
}

/** The doctor report: findings with their fixes, the log tail and the offered fixes. */
export function doctorText(result: DoctorResult): string {
  if (!result.ok) {
    return result.notFound ? NO_DIAGNOSTICS : `local-decider: diagnostics failed: ${result.error}`;
  }
  const { findings, log, actions } = result.report;
  const lines =
    findings.length === 0
      ? ['No engine problems found.']
      : findings.map((f) => {
          const message = `${f.level}: ${f.message.replace(/\.+$/u, '')}.`;
          return f.fix === undefined ? message : `${message} Fix: ${f.fix}`;
        });
  const tail = log.slice(-LOG_LINES);
  return [
    'local-decider doctor:',
    ...lines,
    ...(tail.length === 0 ? [] : ['Engine log:', ...tail.map((line) => `  ${line}`)]),
    ...actionLines(actions),
  ].join('\n');
}

/** The fix's result as a notification and its level. */
export function fixText(id: string, result: FixResult): { text: string; ok: boolean } {
  return result.ok
    ? { text: `local-decider: ${result.message ?? `applied ${id}`}`, ok: true }
    : { text: `local-decider: fix ${id} failed: ${result.error}`, ok: false };
}
