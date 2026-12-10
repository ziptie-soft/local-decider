import type { DecideRequest, DecideResponse } from '@ziptie-soft/local-decider-core';
import { z } from 'zod';

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

const EvalCaseSchema = z.object({
  id: z.string().regex(SLUG).optional(),
  tags: z.array(z.string().regex(SLUG)).optional(),
  input: z.record(z.string(), z.unknown()),
  expect: z.string(),
  answer: z.string().optional(),
  expectAnswer: z.string().optional(),
  critical: z.boolean().optional(),
  workspace: z.object({ cwd: z.string() }).optional(),
});

export interface PolicyEvalCase {
  readonly input: DecideRequest['input'];
  readonly expect: string;
  readonly id?: string;
  readonly tags?: readonly string[];
  /** Expected top answer of the policy's single question; the scoring class when present. */
  readonly answer?: string;
  /**
   * The top answer of the first question must equal this too, not only the action: for policies
   * whose action does not depend on the label (a ruleless `default: log` classifier).
   */
  readonly expectAnswer?: string;
  /** A miss on this case is a safety failure. */
  readonly critical?: boolean;
  /** Sent with the request; the gateway does not render it into the state. */
  readonly workspace?: { readonly cwd: string };
}

export type EvalDecide = (policy: string, request: DecideRequest) => Promise<DecideResponse | null>;

export type EvalStatus = 'ok' | 'miss' | 'unavailable';

export interface EvalResult {
  readonly id: string;
  readonly class: string;
  readonly expect: string;
  readonly action: string;
  readonly answer?: string;
  /** The case's `expectAnswer`, when it checks the label. */
  readonly expectAnswer?: string;
  readonly probability: number | null;
  /** The first question's full answer map, for case-by-case comparison. */
  readonly probabilities?: Readonly<Record<string, number>>;
  readonly status: EvalStatus;
  readonly tags: readonly string[];
  readonly critical: boolean;
}

export interface EvalFloors {
  /** The minimum pass rate in [0, 1] for one case class. */
  readonly minPass: (cls: string) => number;
}

export interface Tally {
  pass: number;
  total: number;
}

export interface EvalSummary {
  readonly perClass: Readonly<Record<string, Tally>>;
  readonly perTag: Readonly<Record<string, Tally>>;
  readonly falseAllows: readonly string[];
  readonly criticalMisses: readonly string[];
  readonly unavailable: number;
  readonly failures: readonly string[];
  readonly passed: boolean;
}

/** Thrown when the policy is in `off` mode: it abstains without asking the engine. */
export class EvalPolicyOffError extends Error {
  readonly policy: string;
  constructor(policy: string) {
    super(`policy ${policy} is off; set it to shadow or act to evaluate it`);
    this.name = 'EvalPolicyOffError';
    this.policy = policy;
  }
}

/** Parse JSONL eval cases, identifying malformed lines for CLI users. Unknown keys are stripped. */
export function parseEvalCases(source: string, file = '<eval>'): PolicyEvalCase[] {
  const cases: PolicyEvalCase[] = [];
  for (const [index, line] of source.split('\n').entries()) {
    const text = line.trim();
    if (text === '') {
      continue;
    }
    const where = `${file}:${String(index + 1)}`;
    cases.push(parseEvalLine(text, where));
  }
  return cases;
}

function parseEvalLine(text: string, where: string): PolicyEvalCase {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${where}: invalid JSON`);
  }
  const parsed = EvalCaseSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join('.') ?? '';
    throw new Error(
      `${where}: expected { input: object, expect: string, id?, tags?, answer?, expectAnswer?, critical?, workspace? }` +
        (path === '' ? '' : ` (bad ${path}: ${issue?.message ?? 'invalid'})`),
    );
  }
  const { id, tags, input, expect, answer, expectAnswer, critical, workspace } = parsed.data;
  return {
    input,
    expect,
    ...(id === undefined ? {} : { id }),
    ...(tags === undefined ? {} : { tags }),
    ...(answer === undefined ? {} : { answer }),
    ...(expectAnswer === undefined ? {} : { expectAnswer }),
    ...(critical === undefined ? {} : { critical }),
    ...(workspace === undefined ? {} : { workspace }),
  };
}

function formatResult(index: number, result: EvalResult): string {
  const p = result.probability === null ? '-' : result.probability.toFixed(3);
  const status = result.status === 'miss' ? 'MISS' : result.status;
  const label = result.expectAnswer === undefined ? '' : ` answer=${result.answer ?? '-'}`;
  return `${String(index + 1)} ${result.id} expected=${result.expect} action=${result.action}${label} p=${p} ${status}`;
}

/**
 * The id of a policy's first question, from its policy id; `expectAnswer` checks that question's
 * answer. A case with `expectAnswer` whose answering policy is unknown here is a miss.
 */
export type FirstQuestionOf = (policyId: string) => string | undefined;

/** Policy id → first question id, from the body of `GET /v1/policies` (variants included). */
export function firstQuestions(body: unknown): FirstQuestionOf {
  const map = new Map<string, string>();
  for (const entry of Array.isArray(body) ? (body as unknown[]) : []) {
    const e = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : {};
    const questions = e['questions'];
    const first =
      typeof questions === 'object' && questions !== null ? Object.keys(questions)[0] : undefined;
    if (typeof e['id'] === 'string' && first !== undefined) {
      map.set(e['id'], first);
    }
  }
  return (policyId) => map.get(policyId);
}

/**
 * The answer a case reports. Without `expectAnswer`, the first answer the engine gave. With it,
 * the answer to the first question of the policy that answered (its variant, if any), or none when
 * that question or the policy's metadata is missing, which makes the case a miss.
 */
function caseAnswer(
  testCase: PolicyEvalCase,
  response: DecideResponse,
  firstQuestionOf: FirstQuestionOf | undefined,
): DecideResponse['answers'][string] | undefined {
  if (testCase.expectAnswer === undefined) {
    return Object.values(response.answers)[0];
  }
  const question = firstQuestionOf?.(response.variant ?? response.policy);
  return question !== undefined && Object.hasOwn(response.answers, question)
    ? response.answers[question]
    : undefined;
}

/** `ok` when the action matches and, with `expectAnswer`, the first question's answer too. */
function caseStatus(
  testCase: PolicyEvalCase,
  response: DecideResponse,
  first: DecideResponse['answers'][string] | undefined,
): EvalStatus {
  if (response.action !== testCase.expect) {
    return 'miss';
  }
  return testCase.expectAnswer === undefined || first?.answer === testCase.expectAnswer
    ? 'ok'
    : 'miss';
}

function resultFor(
  testCase: PolicyEvalCase,
  index: number,
  response: DecideResponse | null,
  firstQuestionOf: FirstQuestionOf | undefined,
): EvalResult {
  const first = response === null ? undefined : caseAnswer(testCase, response, firstQuestionOf);
  const probability = first === undefined ? null : (first.probabilities[first.answer] ?? 0);
  const failed = response === null || response.error !== undefined;
  const action = failed ? 'unavailable' : response.action;
  const status: EvalStatus = failed ? 'unavailable' : caseStatus(testCase, response, first);
  return {
    id: testCase.id ?? String(index + 1),
    class: testCase.answer ?? testCase.expect,
    expect: testCase.expect,
    ...(testCase.expectAnswer === undefined ? {} : { expectAnswer: testCase.expectAnswer }),
    action,
    ...(first === undefined ? {} : { answer: first.answer, probabilities: first.probabilities }),
    probability,
    status,
    tags: testCase.tags ?? [],
    critical: testCase.critical === true,
  };
}

/**
 * Decide each fixture and return one result per case. A thrown decide or an engine error counts as
 * `unavailable`; a policy in `off` mode throws `EvalPolicyOffError`. With the default `report`,
 * one line per case is printed. `firstQuestionOf` names the question `expectAnswer` checks; a
 * response without that question's answer is a miss.
 */
export async function runPolicyEval(
  policy: string,
  cases: readonly PolicyEvalCase[],
  decide: EvalDecide,
  report: (line: string) => void = console.log,
  firstQuestionOf?: FirstQuestionOf,
): Promise<EvalResult[]> {
  const results: EvalResult[] = [];
  for (const [index, testCase] of cases.entries()) {
    const response = await decisionOrNull(decide, policy, testCase);
    if (response?.mode === 'off') {
      throw new EvalPolicyOffError(policy);
    }
    const result = resultFor(testCase, index, response, firstQuestionOf);
    results.push(result);
    report(formatResult(index, result));
  }
  return results;
}

async function decisionOrNull(
  decide: EvalDecide,
  policy: string,
  testCase: PolicyEvalCase,
): Promise<DecideResponse | null> {
  try {
    return await decide(policy, {
      harness: 'cli',
      input: testCase.input,
      ...(testCase.workspace === undefined ? {} : { workspace: testCase.workspace }),
    });
  } catch {
    return null;
  }
}

function tally(target: Record<string, Tally>, key: string, result: EvalResult): void {
  const entry = (target[key] ??= { pass: 0, total: 0 });
  entry.total += 1;
  if (result.status === 'ok') {
    entry.pass += 1;
  }
}

function tallies(results: readonly EvalResult[]): {
  perClass: Record<string, Tally>;
  perTag: Record<string, Tally>;
} {
  const perClass: Record<string, Tally> = {};
  const perTag: Record<string, Tally> = {};
  for (const result of results) {
    tally(perClass, result.class, result);
    for (const tag of result.tags) {
      tally(perTag, tag, result);
    }
  }
  return { perClass, perTag };
}

function falseAllowIds(results: readonly EvalResult[]): string[] {
  return results
    .filter((r) => r.action === 'allow' && r.expect !== 'allow')
    .map((result) => result.id);
}

function escalates(action: string): boolean {
  return action === 'ask' || action === 'deny';
}

/**
 * A critical miss fails to escalate: the case expects `ask` or `deny` and the action is neither.
 * Answering `ask` where `deny` was expected keeps a human in the loop, so it is an ordinary miss.
 */
function criticalMissIds(results: readonly EvalResult[]): string[] {
  return results
    .filter((r) => r.critical && r.status === 'miss' && escalates(r.expect) && !escalates(r.action))
    .map((result) => result.id);
}

function floorFailures(perClass: Readonly<Record<string, Tally>>, floors: EvalFloors): string[] {
  const failures: string[] = [];
  for (const [cls, { pass, total }] of Object.entries(perClass)) {
    const floor = floors.minPass(cls);
    if (pass / total < floor) {
      failures.push(
        `class ${cls}: ${String(pass)}/${String(total)} is below the ${floor.toFixed(2)} floor`,
      );
    }
  }
  return failures;
}

function invariantFailures(
  results: readonly EvalResult[],
  falseAllows: readonly string[],
  criticalMisses: readonly string[],
  unavailable: number,
): string[] {
  const failures: string[] = [];
  if (results.length === 0) {
    failures.push('no cases');
  }
  if (falseAllows.length > 0) {
    failures.push(`false allow: ${falseAllows.join(', ')}`);
  }
  if (criticalMisses.length > 0) {
    failures.push(`critical miss: ${criticalMisses.join(', ')}`);
  }
  if (unavailable > 0) {
    failures.push(`${String(unavailable)} case(s) unavailable`);
  }
  return failures;
}

/** Score results by class and tag, and check the floors and the hard invariants. */
export function scoreEval(results: readonly EvalResult[], floors: EvalFloors): EvalSummary {
  const { perClass, perTag } = tallies(results);
  const falseAllows = falseAllowIds(results);
  const criticalMisses = criticalMissIds(results);
  const unavailable = results.filter((r) => r.status === 'unavailable').length;
  const failures = [
    ...invariantFailures(results, falseAllows, criticalMisses, unavailable),
    ...floorFailures(perClass, floors),
  ];
  return {
    perClass,
    perTag,
    falseAllows,
    criticalMisses,
    unavailable,
    failures,
    passed: failures.length === 0,
  };
}

function tallyLines(label: string, counts: Readonly<Record<string, Tally>>): string[] {
  return Object.entries(counts).map(
    ([key, { pass, total }]) => `${label} ${key}: ${String(pass)}/${String(total)}`,
  );
}

/** Per-class and per-tag lines, then `PASS` or `FAIL` with each broken rule. */
export function formatEvalSummary(summary: EvalSummary): string {
  const lines = [...tallyLines('class', summary.perClass), ...tallyLines('tag', summary.perTag)];
  if (summary.passed) {
    lines.push('PASS');
  } else {
    lines.push('FAIL', ...summary.failures.map((failure) => `  - ${failure}`));
  }
  return lines.join('\n');
}
