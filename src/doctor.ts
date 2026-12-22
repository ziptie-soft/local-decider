/** The `local-decider.doctor` command's text and the words the panel shares with it. */
import type { DoctorFinding } from './core/engine-health.ts';
import type { DoctorAnswer } from './panel-protocol.ts';

/** `ld.doctor` on a gateway without `GET /v1/doctor` (404). */
export const NO_DOCTOR =
  'This gateway version has no diagnostics; run `local-decider doctor` in a terminal';
export const DOCTOR_OK = 'ok: no engine problems found';
/** How many engine log lines the command prints; the panel shows them all, collapsed. */
const LOG_LINES = 10;

/** `error: <message>` and, indented below it, `Fix: <fix>`. */
function findingLines(finding: DoctorFinding): string[] {
  const head = `${finding.level}: ${finding.message}`;
  return finding.fix === undefined ? [head] : [head, `  Fix: ${finding.fix}`];
}

/** What `local-decider: Run diagnostics` prints, like `local-decider doctor`. */
export function doctorText(answer: DoctorAnswer): string {
  if ('unavailable' in answer) return `local-decider diagnostics: ${answer.unavailable}`;
  const { findings, log, actions } = answer.report;
  const lines = ['local-decider diagnostics'];
  if (findings.length === 0) lines.push(DOCTOR_OK);
  for (const finding of findings) lines.push(...findingLines(finding));
  if (actions.length > 0) {
    const labels = actions.map((a) => a.label).join(', ');
    lines.push(`Fixes in the panel (Gateway, Run diagnostics): ${labels}`);
  }
  if (log.length > 0) {
    const tail = log.slice(-LOG_LINES);
    lines.push(`Engine log (last ${tail.length} lines):`, ...tail.map((line) => `  ${line}`));
  }
  return lines.join('\n');
}
