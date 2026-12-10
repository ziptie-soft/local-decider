/**
 * The agent side of `POST /v1/classify`: what the plugin sends, how it reads the answer, and the
 * fixed text an agent sees when the gateway refuses. Nothing the gateway or the network says is
 * relayed as is; a 400 shows only diagnostics from the gateway parser's own fixed set, rebuilt
 * here.
 */
import type { AgentClassifyRequest, ClassifyView } from './decision.ts';

export const CLASSIFY_INVALID = 'invalid classify request';
export const CLASSIFY_UNREACHABLE = 'local-decider gateway unreachable or too slow';
export const CLASSIFY_UNEXPECTED = 'unexpected gateway response';

const CLASSIFY_REFUSALS: Readonly<Record<number, string>> = {
  401: 'the gateway refused the plugin token',
  403: 'classify is off for agents; turn it on with: local-decider config mcp-classify on',
  404: 'gateway too old for classify; update local-decider',
  413: 'classify request too large',
  503: 'decider busy, retry later',
};

/** The message for any classify refusal: fixed text, and a 400's known diagnostics. */
export function classifyRefusal(status: number, body: unknown): string {
  if (status === 400) {
    const error = typeof body === 'object' && body !== null ? Reflect.get(body, 'error') : null;
    const issues = typeof error === 'string' ? classifyDiagnostics(error) : null;
    return issues === null ? CLASSIFY_INVALID : `${CLASSIFY_INVALID}: ${issues.join('; ')}`;
  }
  return CLASSIFY_REFUSALS[status] ?? `classify failed (gateway HTTP ${String(status)})`;
}

/** Field diagnostics of the gateway's classify parser (core `adhoc.ts`), word for word. */
const FIELD_DIAGNOSTICS: readonly string[] = [
  'body: must be a JSON object with only question, options, criteria, text, context, harness and budgetMs',
  'harness: must be "mcp" or "cli"',
  'question: must be a string of 1..300 characters with non-whitespace',
  'question: holds too many secret-like values',
  'options: must be a list of 2..10 option ids',
  'criteria: must map option ids to descriptions of 1..200 characters each',
  'criteria: keys must be option ids',
  'criteria: must total at most 1200 characters',
  'text: must be a string of 1..32000 characters with non-whitespace',
  'context: must be a string of at most 4000 characters',
];

/** Diagnostics about one option, as `options.<index>: <message>`. */
const OPTION_DIAGNOSTICS: readonly string[] = [
  'must be a lowercase id of at most 40 characters (a-z, 0-9, _ or -) starting with a letter',
  'repeats an earlier option',
  'looks like a secret; use a descriptive id',
];

const MAX_ISSUES = 3;
const MAX_ERROR_CHARS = 1000;
const OPTION_PREFIX = /^options\.(\d{1,2}): /;

/** The known diagnostic at the start of `text`, rebuilt locally, and how much of `text` it took. */
function leadingDiagnostic(text: string): { issue: string; length: number } | null {
  const field = FIELD_DIAGNOSTICS.find((d) => text.startsWith(d));
  if (field !== undefined) {
    return { issue: field, length: field.length };
  }
  const prefix = OPTION_PREFIX.exec(text);
  if (prefix?.[1] === undefined) {
    return null;
  }
  const rest = text.slice(prefix[0].length);
  const message = OPTION_DIAGNOSTICS.find((d) => rest.startsWith(d));
  return message === undefined
    ? null
    : {
        issue: `options.${String(Number(prefix[1]))}: ${message}`,
        length: prefix[0].length + message.length,
      };
}

/**
 * The gateway's 400 text as its 1..3 diagnostics (joined there with `; `), or null when any part
 * is not one of the parser's fixed diagnostics.
 */
export function classifyDiagnostics(error: string): string[] | null {
  if (error.length > MAX_ERROR_CHARS) {
    return null;
  }
  const issues: string[] = [];
  let rest = error;
  while (issues.length < MAX_ISSUES) {
    const found = leadingDiagnostic(rest);
    if (found === null) {
      return null;
    }
    issues.push(found.issue);
    rest = rest.slice(found.length);
    if (rest === '') {
      return issues;
    }
    if (!rest.startsWith('; ')) {
      return null;
    }
    rest = rest.slice(2);
  }
  return null;
}

/** The body `POST /v1/classify` accepts from an agent, built key by key (the parser is strict). */
export function classifyBody(
  req: AgentClassifyRequest,
  budgetMs: number | undefined,
): Record<string, unknown> {
  return {
    harness: 'mcp',
    question: req.question,
    options: req.options,
    ...(req.criteria === undefined ? {} : { criteria: req.criteria }),
    text: req.text,
    ...(req.context === undefined ? {} : { context: req.context }),
    ...(budgetMs === undefined ? {} : { budgetMs }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isUnit = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

/** Probabilities over requested options only, each in 0..1, the answer's among them. */
function parseDistribution(
  value: unknown,
  options: readonly string[],
  answer: string,
): Record<string, number> | null {
  if (!isRecord(value)) {
    return null;
  }
  const entries = Object.entries(value);
  const valid =
    entries.every(([option, p]) => options.includes(option) && isUnit(p)) &&
    Object.hasOwn(value, answer);
  return valid ? Object.fromEntries(entries as [string, number][]) : null;
}

/** An answered view: a requested option, its confidence and the distribution. */
function parseAnswered(
  value: Record<string, unknown>,
  options: readonly string[],
): Pick<ClassifyView, 'answer' | 'confidence' | 'probabilities'> | null {
  const answer = value['answer'];
  const confidence = value['confidence'];
  if (typeof answer !== 'string' || !options.includes(answer) || !isUnit(confidence)) {
    return null;
  }
  const probabilities = parseDistribution(value['probabilities'], options, answer);
  return probabilities === null ? null : { answer, confidence, probabilities };
}

/**
 * The classify view, rebuilt field by field. It is either answered (`failedOpen: false` with a
 * label from `options`, a confidence and probabilities over `options`, all in 0..1) or failed
 * open (`failedOpen: true` and none of them). Anything else is a mismatch.
 */
export function parseClassifyView(value: unknown, options: readonly string[]): ClassifyView | null {
  if (
    !isRecord(value) ||
    typeof value['decisionId'] !== 'string' ||
    typeof value['failedOpen'] !== 'boolean' ||
    typeof value['truncated'] !== 'boolean'
  ) {
    return null;
  }
  const base = {
    decisionId: value['decisionId'],
    failedOpen: value['failedOpen'],
    truncated: value['truncated'],
  };
  if (base.failedOpen) {
    const bare = ['answer', 'confidence', 'probabilities'].every((k) => value[k] === undefined);
    return bare ? base : null;
  }
  const answered = parseAnswered(value, options);
  return answered === null ? null : { ...base, ...answered };
}
