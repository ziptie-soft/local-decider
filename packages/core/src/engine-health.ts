/**
 * How a client reads the engine diagnosis on `GET /health`: `engineError` (why the engine is not
 * running, with the fix) and `engineWarnings` (it runs, but something needs attention). Gateways
 * before these fields send only `detail`; `engineHealthSummary` falls back to it.
 */

const MAX_TEXT = 400;
const MAX_WARNINGS = 10;

/** Why the supervised engine is not running, classified from its exit and output. */
export interface EngineErrorInfo {
  /** `outdated-engine`, `unknown-option`, `missing-executable`, `missing-module`, `device-unavailable`, `model-not-found`, `port-in-use`, `out-of-memory`, `start-timeout` or `crashed`; new kinds may appear. */
  readonly kind: string;
  readonly message: string;
  /** What to do about it, in one line. */
  readonly hint?: string;
  /** The exact command that fixes it, when one does. */
  readonly command?: string;
  /** The engine's log file. */
  readonly logPath?: string;
  readonly exitCode?: number | null;
  readonly restarts?: number;
  /** The rejected flag, and whether config.yaml (`engine.extraArgs`) or the gateway passed it. */
  readonly flag?: string;
  readonly flagSource?: 'config' | 'gateway';
}

/** Something about the engine setup that works now but needs attention. */
export interface EngineWarningInfo {
  /** `outdated-engine`, `redundant-arg`, `unsupported-arg` or `device-mismatch`; new kinds may appear. */
  readonly kind: string;
  readonly message: string;
  readonly hint?: string;
  readonly command?: string;
}

/** One line for a status bar plus, when known, the fix. */
export interface EngineHealthSummary {
  /** Why the gateway is not `ok` (or what to watch), or null when there is nothing to say. */
  readonly reason: string | null;
  readonly hint: string | null;
  readonly command: string | null;
  /** The engineError kind, the first warning's kind, or null. */
  readonly kind: string | null;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== ''
    ? value.trim().slice(0, MAX_TEXT)
    : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

function exitCodeOf(value: unknown): number | null | undefined {
  return value === null || (typeof value === 'number' && Number.isInteger(value))
    ? value
    : undefined;
}

/** `/health`'s `engineError`, or undefined when absent or malformed. */
export function parseEngineError(value: unknown): EngineErrorInfo | undefined {
  const v = record(value);
  const kind = text(v?.['kind']);
  const message = text(v?.['message']);
  if (v === undefined || kind === undefined || message === undefined) return undefined;
  const restarts = v['restarts'];
  const source = v['flagSource'];
  const flagSource: 'config' | 'gateway' | undefined =
    source === 'config' || source === 'gateway' ? source : undefined;
  return {
    kind,
    message,
    ...optional('hint', text(v['hint'])),
    ...optional('command', text(v['command'])),
    ...optional('logPath', text(v['logPath'])),
    ...optional('exitCode', exitCodeOf(v['exitCode'])),
    ...optional(
      'restarts',
      typeof restarts === 'number' && Number.isInteger(restarts) ? restarts : undefined,
    ),
    ...optional('flag', text(v['flag'])),
    ...optional('flagSource', flagSource),
  };
}

/** `/health`'s `engineWarnings`; malformed entries are dropped. */
export function parseEngineWarnings(value: unknown): EngineWarningInfo[] {
  if (!Array.isArray(value)) return [];
  const out: EngineWarningInfo[] = [];
  for (const entry of value.slice(0, MAX_WARNINGS)) {
    const v = record(entry);
    const kind = text(v?.['kind']);
    const message = text(v?.['message']);
    if (v === undefined || kind === undefined || message === undefined) continue;
    out.push({
      kind,
      message,
      ...optional('hint', text(v['hint'])),
      ...optional('command', text(v['command'])),
    });
  }
  return out;
}

const NOTHING: EngineHealthSummary = { reason: null, hint: null, command: null, kind: null };

/**
 * The reason and fix to show for a `/health` body: `engineError` first, then (when not `ok`)
 * `detail`, then the first warning. An older gateway yields `detail` and no hint.
 */
export function engineHealthSummary(health: unknown): EngineHealthSummary {
  const h = record(health);
  if (h === undefined) return NOTHING;
  const error = parseEngineError(h['engineError']);
  if (error !== undefined) {
    return {
      reason: error.message,
      hint: error.hint ?? null,
      command: error.command ?? null,
      kind: error.kind,
    };
  }
  const detail = text(h['detail']);
  if (h['status'] !== 'ok' && detail !== undefined) {
    return { ...NOTHING, reason: detail };
  }
  const [warning] = parseEngineWarnings(h['engineWarnings']);
  if (warning === undefined) return NOTHING;
  return {
    reason: warning.message,
    hint: warning.hint ?? null,
    command: warning.command ?? null,
    kind: warning.kind,
  };
}

/** The fix in one phrase: the hint, plus the command when the hint does not already name it. */
export function fixText(
  hint: string | null | undefined,
  command: string | null | undefined,
): string | null {
  if (hint === null || hint === undefined) {
    return command === null || command === undefined ? null : `run ${command}`;
  }
  return command === null || command === undefined || hint.includes(command)
    ? hint
    : `${hint}; run ${command}`;
}

/**
 * `<reason>. Fix: <fix>` from `/health`'s engineError, or its first warning on an ok gateway,
 * cut to `max` characters; null when the gateway sends neither (older gateways send only `detail`).
 */
export function engineIssueText(health: unknown, max = 400): string | null {
  const summary = engineHealthSummary(health);
  if (summary.kind === null || summary.reason === null) return null;
  const reason = summary.reason.replace(/\.$/, '');
  const fix = fixText(summary.hint, summary.command);
  return (fix === null ? `${reason}.` : `${reason}. Fix: ${fix}`).slice(0, max);
}

const MAX_ACTIONS = 10;
const ACTION_ID = /^[a-z][a-z0-9-]*(?::[A-Za-z0-9._-]{1,60})?$/;

/** A fix the gateway can apply itself: send `{action: id}` to `POST /v1/engine/fix`. */
export interface EngineActionInfo {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

/** `/health`'s or `/v1/doctor`'s `engineActions`/`actions`; malformed entries are dropped. */
export function parseEngineActions(value: unknown): EngineActionInfo[] {
  if (!Array.isArray(value)) return [];
  const out: EngineActionInfo[] = [];
  for (const entry of value.slice(0, MAX_ACTIONS)) {
    const v = record(entry);
    const id = text(v?.['id']);
    const label = text(v?.['label']);
    if (v === undefined || id === undefined || label === undefined || !ACTION_ID.test(id)) continue;
    out.push({ id, label: label.slice(0, 60), ...optional('description', text(v['description'])) });
  }
  return out;
}

/** One line of `GET /v1/doctor` (`local-decider doctor`). */
export interface DoctorFinding {
  readonly level: 'error' | 'warn';
  readonly message: string;
  readonly fix?: string;
}

export interface DoctorReport {
  readonly findings: readonly DoctorFinding[];
  /** The last engine log lines, redacted by the gateway. */
  readonly log: readonly string[];
  readonly actions: readonly EngineActionInfo[];
}

const MAX_FINDINGS = 20;
const MAX_LOG_LINES = 20;

/** `GET /v1/doctor`'s body, bounded; undefined when it is not one. */
export function parseDoctorReport(value: unknown): DoctorReport | undefined {
  const v = record(value);
  if (v === undefined || !Array.isArray(v['findings'])) return undefined;
  const findings: DoctorFinding[] = [];
  for (const entry of v['findings'].slice(0, MAX_FINDINGS)) {
    const f = record(entry);
    const message = text(f?.['message']);
    if (f === undefined || message === undefined) continue;
    findings.push({
      level: f['level'] === 'error' ? 'error' : 'warn',
      message,
      ...optional('fix', text(f['fix'])),
    });
  }
  const log = Array.isArray(v['log'])
    ? v['log']
        .filter((line): line is string => typeof line === 'string')
        .slice(-MAX_LOG_LINES)
        .map((line) => line.slice(0, MAX_TEXT))
    : [];
  return { findings, log, actions: parseEngineActions(v['actions']) };
}
