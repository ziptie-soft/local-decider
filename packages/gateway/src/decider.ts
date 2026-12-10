import {
  buildState,
  type BuiltState,
  callFacts,
  CLASSIFY_POLICY_ID,
  classifyInput,
  classifyPolicy,
  type ClassifyRequest,
  type CLASSIFY_ERROR_CODES,
  type FactGroup,
  SHIPPED_FACTS,
  canonicalJson,
  CHARS_PER_TOKEN,
  evaluateRules,
  guardTruncation,
  inputHash,
  normaliseAnswers,
  type OutcomeRecord,
  policyQuestions,
  policySections,
  policyThresholds,
  redactDeep,
  redactionLabelCounts,
  redactSecrets,
  rulesHash,
  withThresholds,
  sortKeysDeep,
  type Answers,
  type DecideRequest,
  type Harness,
  type DecideResponse,
  type LogRecord,
  mcpOpen,
  minMode,
  type Mode,
  type ModelSource,
  type Policy,
  type PolicyThreshold,
  type PrecedentTally,
  type Questions,
  type Scope,
  type ShadowRecord,
  type SystemOneRequest,
  type SystemOneResponse,
  resolveSegments,
} from '@ziptie-soft/local-decider-core';
import { randomUUID } from 'node:crypto';

import {
  callAnswerKey,
  CallAnswers,
  CallStore,
  turnAnswerKey,
  TurnAnswers,
  type CallDecision,
} from './call-store.ts';
import {
  addEngineCounters,
  DecisionCounters,
  NO_ENGINE_COUNTERS,
  type DecisionCounter,
  type EngineCounters,
  type HealthCounters,
} from './counters.ts';
import { EngineBusyError } from './engine-busy.ts';
import {
  createLane,
  laneDepth,
  laneStat,
  PRIMARY_LANE,
  waitForIdle,
  type EngineLane,
  type LaneStat,
  type PolicyRoute,
} from './engine-lane.ts';
import { DRAIN_TIMEOUT_MS, type ManagedEngine } from './engines/lazy.ts';
import { ENGINE_BUSY_ERROR, isEngineBusy, type Engine, type EngineState } from './engines/types.ts';
import type { LogStore } from './log-store.ts';
import type { LoadedPolicy } from './policies.ts';
import { PrecedentStore } from './precedent.ts';
import {
  ABANDON_GRACE_MS,
  admissionLimit,
  LatencyWindow,
  QueueFullError,
  type Priority,
  type QueueLimits,
} from './queue.ts';

const CACHE_MAX = 500;
type PrecedentSettings = NonNullable<Policy['precedent']>;

/** Decisions waiting for or holding the engine before new ones are refused (fail open, logged). */
export const QUEUE_MAX = 8;
/**
 * Of QUEUE_MAX, slots `normal` decisions may not take. `low` ones may fill the queue: a `high`
 * decision arriving at QUEUE_MAX evicts the oldest waiting `low` one.
 */
const QUEUE_HIGH_RESERVE = 2;

/** Queue limits for an engine running `slots` jobs at once: the same 7 waiting places beyond them. */
function queueLimits(slots: number): QueueLimits {
  return { max: QUEUE_MAX - 1 + slots, highReserve: QUEUE_HIGH_RESERVE };
}

/**
 * Decisions waiting for or holding an engine, across every lane, before new ones are refused as
 * busy: lanes multiply admission, so the gateway as a whole is capped too.
 */
export const GLOBAL_QUEUE_MAX = 16;

/** Waiting places classify requests may hold beyond the engine's slots: the rest stay for hooks. */
const CLASSIFY_WAITING_MAX = 3;

/**
 * Classify requests admitted at once on an engine running `slots` jobs: one per slot plus
 * {@link CLASSIFY_WAITING_MAX} waiting. Throughput then follows the engine's speed; there is no
 * rate limit, and a request whose estimated wait exceeds its deadline is refused instead.
 */
export function classifyInFlightMax(slots: number): number {
  return slots + CLASSIFY_WAITING_MAX;
}
/** The engine's answers matched none of the declared options. */
const NO_ANSWER_ERROR = 'engine returned no usable answers';

type ClassifyErrorCode = (typeof CLASSIFY_ERROR_CODES)[number];

const QUEUE_FULL_ERROR = 'engine queue full';
const UNAVAILABLE_ERROR = 'policy model unavailable';
const TIMEOUT_ERROR = 'decision timed out';
const SWITCHING_ERROR = 'engine switching';

/** The counter an error decision belongs to: a typed `counter` marks refusals and deadlines. */
function counterFor(result: EngineResult): DecisionCounter {
  return result.counter ?? 'errors';
}

/** Pass-through jobs wait behind decisions. */
const PASS_THROUGH_PRIORITY: Priority = 'low';

/**
 * Milliseconds a new job waits for a slot: each full wave of `slots` jobs ahead of it takes one
 * mean service time. Zero while a slot is free or nothing has been timed yet.
 */
export function estimateWaitMs(
  depth: number,
  slots: number,
  meanServiceMs: number | undefined,
): number {
  return meanServiceMs === undefined ? 0 : Math.floor(depth / slots) * meanServiceMs;
}

function precedentWindow(policies: ReadonlyMap<string, LoadedPolicy>): number | undefined {
  let days: number | undefined;
  for (const { policy } of policies.values()) {
    const age = policy.precedent?.maxAgeDays;
    if (age !== undefined && (days === undefined || age > days)) {
      days = age;
    }
  }
  return days;
}

function samePrecedentSettings(
  current: ReadonlyMap<string, LoadedPolicy>,
  next: ReadonlyMap<string, LoadedPolicy>,
): boolean {
  const previous = precedentSettings(current);
  const replacement = precedentSettings(next);
  return (
    previous.size === replacement.size &&
    [...previous].every(([id, settings]) => replacement.get(id) === settings)
  );
}

function precedentSettings(policies: ReadonlyMap<string, LoadedPolicy>): Map<string, string> {
  const settings = new Map<string, string>();
  for (const [id, { policy }] of policies) {
    const precedent: PrecedentSettings | undefined = policy.precedent;
    if (precedent !== undefined) {
      settings.set(id, canonicalJson(precedent));
    }
  }
  return settings;
}

export class UnknownPolicyError extends Error {
  override readonly name = 'UnknownPolicyError';
}

/** Harness `mcp` asked for a policy that it, or its active variant, closes to agents. */
export class ClosedToAgentsError extends Error {
  override readonly name = 'ClosedToAgentsError';
}

export interface DeciderOptions {
  readonly engine: Engine;
  readonly policies: ReadonlyMap<string, LoadedPolicy>;
  readonly log: LogStore;
  readonly decisionTimeoutMs: number;
  readonly now?: () => Date;
  /** How long an engine job that ignores its deadline keeps the engine; default 1 s. For tests. */
  readonly queueGraceMs?: number;
  /** Fact groups derived for policies with a `facts` section; default {@link SHIPPED_FACTS} for the policy. */
  readonly facts?: readonly FactGroup[];
  /** How long retiring a lane waits for its decisions; default 10 s. For tests. */
  readonly laneDrainMs?: number;
}

/** The model a decision is served by: its lane, or none when the policy's own model is unavailable. */
interface Served {
  readonly lane: EngineLane | null;
  readonly engine: string;
  readonly model: string;
  readonly source: ModelSource;
  readonly reason?: string;
}

/** What answers for a policy: the engine and model, where they came from and why not, if so. */
export type ServedModel = Omit<Served, 'lane'>;

/** {@link ServedModel} with the state and queue depth of the lane that answers it. */
export interface ServingModel extends ServedModel {
  /** `stopped` when no lane answers. */
  readonly state: EngineState;
  /** Decisions waiting for or holding the answering lane (the primary's when it answers). */
  readonly queueDepth: number;
}

/** Nothing answers: the policy's configured model, with why it is not running. */
function unavailable(route: PolicyRoute, reason: string): Served {
  return {
    lane: null,
    engine: route.configured.engine,
    model: route.configured.model,
    source: 'unavailable',
    reason,
  };
}

interface CacheEntry {
  readonly answers: Answers;
  readonly expires: number;
}

interface EngineResult {
  readonly answers: Answers;
  readonly latencyMs: number;
  readonly cached: boolean;
  readonly error?: string;
  /** Which counter `error` belongs to when it is not a plain engine error. */
  readonly counter?: DecisionCounter;
  /** Admission to slot start, including any model load wait; absent unless the engine ran. */
  readonly queueMs?: number;
  /** The engine call's duration; absent unless the engine ran. */
  readonly engineMs?: number;
  /** True when another request for the same tool call and policy supplied the answers. */
  readonly shared?: boolean;
  /**
   * The decision was refused before the engine judged it: a hold, a full queue, an eviction, a
   * busy engine or a switch mid-flight. Classify turns it into a busy error, not a logged row.
   */
  readonly refused?: true;
}

/** How a decision enters the engine queue. */
interface Admission {
  readonly signal: AbortSignal;
  readonly priority: Priority;
  /** The caller's wait budget; a longer estimated queue wait refuses the decision as busy. */
  readonly budgetMs?: number;
  /** Never read the answer cache or join or register an in-flight call (classify). */
  readonly bypassCache?: true;
}

/** A policy resolved for one request: its effective mode, the answering policy and variant. */
interface Resolved {
  readonly mode: Mode;
  /** The answering policy with its threshold overrides applied. */
  readonly policy: Policy;
  readonly variant?: string;
  /** The answering policy as loaded: the active variant, else the requested policy. */
  readonly answering: Policy;
  /** Whether agents may run the requested policy now (see {@link Decider.agentOpen}). */
  readonly agentOpen: boolean;
}

/** A decision with what answered it and whether agents could run it, both as resolved. */
export interface AgentDecision {
  readonly response: DecideResponse;
  readonly answering: Policy;
  readonly agentOpen: boolean;
}

/** What {@link Decider} runs a decision as: its mode, the answering policy and variant. */
type RunTarget = Pick<Resolved, 'mode' | 'policy' | 'variant'>;

/** The response fields every decision outcome shares. */
type ResponseBase = Pick<
  DecideResponse,
  'decisionId' | 'policy' | 'variant' | 'mode' | 'scope' | 'engine' | 'model'
>;

const PRIORITY_RANK: Readonly<Record<Priority, number>> = { low: 0, normal: 1, high: 2 };

/** An engine call that identical concurrent requests share. */
interface SharedCall {
  readonly hash: string;
  readonly priority: Priority;
  readonly controller: AbortController;
  /** The lane running it, so retiring that lane drops it. */
  readonly lane: EngineLane;
  readonly promise: Promise<EngineResult>;
  /** The harness that started it; a turn's other clients may join, its own may not. */
  readonly harness?: Harness;
  waiters: number;
}

/** What a request's engine answers are shared under; `turn` when it is a per-turn key. */
interface ShareKey {
  readonly key: string;
  readonly harness: Harness;
  readonly turn: boolean;
}

interface PrecedentDecision {
  readonly key: string;
  readonly tally: PrecedentTally;
  readonly allows: boolean;
}

/** Strings pass through; everything else becomes key-sorted JSON. */
export function renderValue(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }
  return typeof value === 'string' ? value : canonicalJson(value);
}

/** The policy pipeline: redact → state → cache → engine (serial) → rules → shadow log. */
export class Decider {
  /** Engine lanes by key: the primary and one per distinct policy model. */
  readonly #lanes = new Map<string, EngineLane>();
  /** Policy id (or variant id) → where its decisions go; none means the primary. */
  #routes: ReadonlyMap<string, PolicyRoute> = new Map();
  readonly #queueGraceMs: number;
  readonly #laneDrainMs: number;
  #policies: Map<string, LoadedPolicy>;
  /** Policy id → the variant answering for it, when not the policy itself. */
  readonly #variants = new Map<string, string>();
  /** Policy id → rule threshold overrides by `<question>.<answer>`, for that policy's own rules. */
  readonly #thresholds = new Map<string, Readonly<Record<string, number>>>();
  readonly #log: LogStore;
  readonly #timeoutMs: number;
  readonly #now: () => Date;
  readonly #factGroups: ReadonlySet<FactGroup> | undefined;
  #holdReason: string | null = null;
  #switchReason: string | null = null;
  /** Bumped by hold and replaceEngine: answers computed before it must not enter the cache. */
  #generation = 0;
  readonly #latency = new LatencyWindow();
  /** Time to failure of engine calls that failed (not refusals or caller aborts). */
  readonly #errorLatency = new LatencyWindow();
  readonly #counters = new DecisionCounters();
  /** Restarts and hangs of engines replaced since start, so the totals never go down. */
  #retiredEngine: EngineCounters = NO_ENGINE_COUNTERS;
  /** Lane retirements in progress by key, so a second request joins the first. */
  readonly #retiring = new Map<string, Promise<void>>();
  readonly #cache = new Map<string, CacheEntry>();
  /**
   * Engine calls running now, by input hash or `call:<policy>:<call id>`; identical requests, and
   * requests for the same tool call under the same policy, join instead of calling again.
   */
  readonly #inflight = new Map<string, SharedCall>();
  /** Finished engine answers by tool call and policy, for a later client of the same call. */
  readonly #callAnswers = new CallAnswers();
  /** Finished engine answers by agent turn and policy, for another harness's client. */
  readonly #turnAnswers: TurnAnswers;
  readonly #precedent: PrecedentStore;
  /** Recent harness tool calls and what each policy decided for them. */
  readonly calls = new CallStore();
  /** Classify requests admitted and not yet settled. */
  #classifying = 0;
  #failureHandler: ((engine: Engine) => void) | undefined;
  #successHandler: ((engine: Engine) => void) | undefined;

  constructor(options: DeciderOptions) {
    this.#queueGraceMs = options.queueGraceMs ?? ABANDON_GRACE_MS;
    this.#laneDrainMs = options.laneDrainMs ?? DRAIN_TIMEOUT_MS;
    this.#lanes.set(PRIMARY_LANE, createLane(PRIMARY_LANE, options.engine, this.#queueGraceMs));
    this.#policies = new Map(options.policies);
    this.#log = options.log;
    this.#timeoutMs = options.decisionTimeoutMs;
    this.#now = options.now ?? (() => new Date());
    this.#turnAnswers = new TurnAnswers({ now: () => this.#now().getTime() });
    this.#factGroups = options.facts === undefined ? undefined : new Set(options.facts);
    this.#precedent = new PrecedentStore(
      (id) => this.#policies.get(id)?.policy.precedent,
      () => this.#now().getTime(),
    );
  }

  get policies(): ReadonlyMap<string, LoadedPolicy> {
    return this.#policies;
  }

  get engine(): Engine {
    return this.#primary.engine;
  }

  get #primary(): EngineLane {
    const lane = this.#lanes.get(PRIMARY_LANE);
    if (lane === undefined) {
      throw new Error('decider has no primary lane');
    }
    return lane;
  }

  /** Why decisions currently fail open, or null. */
  get held(): string | null {
    return this.#blocked;
  }

  /** Fail open while a gateway operation temporarily owns the engine. */
  hold(reason: string | null): void {
    this.#holdReason = reason;
    this.#invalidate();
  }

  /**
   * The same fail-open hold for an engine switch, kept apart from `hold` so a benchmark's release
   * cannot end it early and vice versa.
   */
  holdSwitch(reason: string | null): void {
    this.#switchReason = reason;
    this.#invalidate();
  }

  #invalidate(): void {
    this.#generation += 1;
    this.#cache.clear();
    this.#callAnswers.clear();
    this.#turnAnswers.clear();
    this.#inflight.clear();
  }

  /** The reason decisions fail open now, from either hold. */
  get #blocked(): string | null {
    return this.#holdReason ?? this.#switchReason;
  }

  /**
   * Throws for a call whose engine was replaced or held since it was admitted: a global hold or
   * generation change, or its lane blocked or retired.
   */
  #assertCurrent(generation: number, lane: EngineLane, laneGeneration: number): void {
    const reason = this.#blocked;
    if (reason !== null) {
      throw new EngineBusyError(reason);
    }
    if (generation !== this.#generation) {
      throw new EngineBusyError(SWITCHING_ERROR);
    }
    if (lane.blocked !== null) {
      throw new EngineBusyError(lane.blocked);
    }
    if (lane.generation !== laneGeneration || lane.retired) {
      throw new EngineBusyError(SWITCHING_ERROR);
    }
  }

  /** Called with the engine that errored, so a supervisor can check its health. */
  onEngineFailure(handler: (engine: Engine) => void): void {
    this.#failureHandler = handler;
  }

  /** Called with the engine that answered, so a supervisor knows a lazy engine is healthy. */
  onEngineSuccess(handler: (engine: Engine) => void): void {
    this.#successHandler = handler;
  }

  /** Change a policy's run mode in place; false when the policy is unknown. */
  setMode(id: string, mode: Mode): boolean {
    const loaded = this.#policies.get(id);
    if (loaded === undefined) {
      return false;
    }
    this.#policies.set(id, { ...loaded, mode });
    return true;
  }

  /** Set the per-scope mode caps of policy `id`; `{}` clears them. False for an unknown policy. */
  setScopeModes(id: string, modes: Partial<Record<Scope, Mode>>): boolean {
    const loaded = this.#policies.get(id);
    if (loaded === undefined) {
      return false;
    }
    this.#policies.set(id, { ...loaded, scopes: modes });
    return true;
  }

  /** The mode policy `id` runs in for `scope`: its own, capped by the scope's (default shadow). */
  effectiveMode(id: string, scope?: Scope): Mode {
    const loaded = this.#policies.get(id);
    const mode = loaded?.mode ?? 'off';
    return scope === undefined ? mode : minMode(mode, loaded?.scopes?.[scope] ?? 'shadow');
  }

  /**
   * Override rule thresholds of policy `id` (its own rules, also when it answers as a variant);
   * `{}` restores the file's. Keys naming no rule are dropped. False when the policy is unknown.
   */
  setThresholds(id: string, thresholds: Readonly<Record<string, number>>): boolean {
    const loaded = this.#policies.get(id);
    if (loaded === undefined) {
      return false;
    }
    const known = new Set(policyThresholds(loaded.policy).map((t) => t.key));
    const kept = Object.entries(thresholds).filter(([key]) => known.has(key));
    if (kept.length === 0) {
      this.#thresholds.delete(id);
    } else {
      this.#thresholds.set(id, Object.fromEntries(kept));
    }
    return true;
  }

  /** The rule thresholds of policy `id` with their defaults and values in effect. */
  thresholdsOf(id: string): PolicyThreshold[] {
    const loaded = this.#policies.get(id);
    return loaded === undefined
      ? []
      : policyThresholds(loaded.policy, this.#thresholds.get(id) ?? {});
  }

  /** Answer `id` with policy `variant` (`id` itself restores the default); false when it can't. */
  setVariant(id: string, variant: string): boolean {
    if (!this.#canAnswer(id, variant)) {
      return false;
    }
    if (variant === id) {
      this.#variants.delete(id);
    } else {
      this.#variants.set(id, variant);
    }
    return true;
  }

  /** The policy that answers for `id` now. */
  activeVariant(id: string): string {
    return this.#variants.get(id) ?? id;
  }

  /**
   * Whether agents (harness `mcp`) may run `id` now: it and the variant that answers for it are
   * both loaded and open to MCP.
   */
  agentOpen(id: string): boolean {
    const base = this.#policies.get(id);
    const active = this.#policies.get(this.activeVariant(id));
    return (
      base !== undefined && mcpOpen(base.policy) && active !== undefined && mcpOpen(active.policy)
    );
  }

  /** Policies that can answer for `id`: itself first, then its variants by id. */
  variantsOf(id: string): string[] {
    const variants = [...this.#policies.values()]
      .filter(({ policy }) => policy.variantOf === id)
      .map(({ policy }) => policy.id)
      .toSorted();
    const base = this.#policies.get(id);
    return base === undefined || base.policy.variantOf !== undefined ? [] : [id, ...variants];
  }

  /**
   * Serve reloaded policies. Cached answers belong to the old questions and are dropped, and a
   * variant choice whose policy is gone falls back to the default, and threshold overrides keep
   * only keys that still name a rule. Modes come with `next`.
   */
  replacePolicies(next: ReadonlyMap<string, LoadedPolicy>): void {
    const precedentChanged = !samePrecedentSettings(this.#policies, next);
    this.#policies = new Map(next);
    this.#cache.clear();
    for (const [id, thresholds] of this.#thresholds) {
      if (!this.setThresholds(id, thresholds)) {
        this.#thresholds.delete(id);
      }
    }
    for (const [id, variant] of this.#variants) {
      if (!this.#canAnswer(id, variant)) {
        this.#variants.delete(id);
      }
    }
    if (precedentChanged) {
      this.#precedent.rebuild(this.#recentPrecedentRecords());
    }
  }

  /** Rebuild precedent once from the append-only decision log during startup. */
  /** Rebuild from the selected backend, allowing SQLite to query only verified outcomes. */
  rebuildPrecedent(records?: readonly LogRecord[]): void {
    this.#precedent.rebuild(records ?? this.#recentPrecedentRecords());
  }

  /** Add a reported outcome to recent precedent evidence. */
  noteOutcome(outcome: OutcomeRecord): void {
    this.#precedent.noteOutcome(outcome);
  }

  #canAnswer(id: string, variant: string): boolean {
    const base = this.#policies.get(id);
    if (base === undefined || base.policy.variantOf !== undefined) {
      return false;
    }
    return variant === id || this.#policies.get(variant)?.policy.variantOf === id;
  }

  #recentPrecedentRecords(): LogRecord[] {
    const days = precedentWindow(this.#policies);
    if (days === undefined) {
      return [];
    }
    const now = this.#now().getTime();
    return this.#log.readVerifiedPrecedent(days, now);
  }

  /**
   * The requested policy's mode with the selected variant's questions and rules, the rules with
   * that variant's threshold overrides. Harness `mcp` is refused a policy closed to agents,
   * judged with the variant that answers now.
   */
  #resolve(policyId: string, scope?: Scope, harness?: string): Resolved {
    const loaded = this.#policies.get(policyId);
    if (loaded === undefined) {
      throw new UnknownPolicyError(`unknown policy "${policyId}"`);
    }
    const agentOpen = this.agentOpen(policyId);
    if (harness === 'mcp' && !agentOpen) {
      throw new ClosedToAgentsError('policy not available to agents');
    }
    const selected = this.#policies.get(this.activeVariant(policyId));
    const answering = selected ?? loaded;
    const policy = withThresholds(
      answering.policy,
      this.#thresholds.get(answering.policy.id) ?? {},
    );
    // Agents calling through MCP or the plugin's tools never enforce anything: shadow at most.
    const capped = this.effectiveMode(policyId, scope);
    const mode = harness === 'mcp' ? minMode(capped, 'shadow') : capped;
    const common = { mode, policy, answering: answering.policy, agentOpen };
    return answering === loaded ? common : { ...common, variant: answering.policy.id };
  }

  /**
   * Serve later decisions from `next` and drop cached answers, which belong to the old model.
   * Stopping the old engine is the caller's job; decisions already queued on it fail open.
   */
  replaceEngine(next: Engine): Engine {
    const old = this.#primary;
    const previous = old.engine;
    this.#retiredEngine = addEngineCounters(
      this.#retiredEngine,
      previous.counters?.() ?? NO_ENGINE_COUNTERS,
    );
    old.retired = true;
    old.generation += 1;
    this.#lanes.set(PRIMARY_LANE, createLane(PRIMARY_LANE, next, this.#queueGraceMs));
    this.#generation += 1;
    this.#cache.clear();
    this.#callAnswers.clear();
    this.#turnAnswers.clear();
    this.#inflight.clear();
    return previous;
  }

  /**
   * Add a policy lane with a fresh queue, service window and generation. EngineControl owns the
   * engine: it starts it, and retires the lane before dropping it.
   */
  installLane(key: string, engine: ManagedEngine): void {
    if (this.#lanes.has(key)) {
      throw new Error(`lane "${key}" is already installed`);
    }
    this.#lanes.set(key, createLane(key, engine, this.#queueGraceMs));
  }

  /**
   * Take a policy lane out of service: its decisions fail open with `reason`, its routes go, and
   * once its calls finish (bounded) its engine is drained and retired for good. Other lanes and
   * the cache are untouched. The primary is replaced, never retired.
   */
  retireLane(key: string, reason: string): Promise<void> {
    if (key === PRIMARY_LANE) {
      return Promise.reject(new Error('the primary lane is replaced, not retired'));
    }
    const running = this.#retiring.get(key);
    if (running !== undefined) {
      return running;
    }
    const lane = this.#lanes.get(key);
    if (lane === undefined || lane.retired) {
      return Promise.resolve();
    }
    // Out of service synchronously: the lane's routes stay, answering as fallback or unavailable.
    lane.blocked = reason;
    lane.generation += 1;
    lane.retired = true;
    this.#dropSharedCalls(lane);
    const done = this.#finishRetire(key, lane).finally(() => {
      this.#retiring.delete(key);
    });
    this.#retiring.set(key, done);
    return done;
  }

  /** Let the lane's calls finish (bounded), then drain and retire its engine; always remove it. */
  async #finishRetire(key: string, lane: EngineLane): Promise<void> {
    try {
      await waitForIdle(lane, this.#laneDrainMs);
      await lane.engine.drain?.(this.#laneDrainMs);
      await (lane.engine.retire?.() ?? lane.engine.stop());
    } finally {
      this.#retiredEngine = addEngineCounters(
        this.#retiredEngine,
        lane.engine.counters?.() ?? NO_ENGINE_COUNTERS,
      );
      if (this.#lanes.get(key) === lane) {
        this.#lanes.delete(key);
      }
    }
  }

  /** Forget the lane's running shared calls so no new request joins them. */
  #dropSharedCalls(lane: EngineLane): void {
    for (const [hash, call] of this.#inflight) {
      if (call.lane === lane) {
        this.#inflight.delete(hash);
      }
    }
  }

  /** Replace where each policy's decisions go. No global invalidation: lanes are independent. */
  setPolicyRoutes(routes: ReadonlyMap<string, PolicyRoute>): void {
    this.#routes = new Map(routes);
  }

  /** State of every lane in service, the primary first. */
  laneStats(): LaneStat[] {
    return this.#serving().map(laneStat);
  }

  /** What answers for policy `id` now (through its selected variant), or undefined if unknown. */
  engineOf(id: string): ServedModel | undefined {
    if (!this.#policies.has(id)) {
      return undefined;
    }
    const { engine, model, source, reason } = this.#routeFor(id, this.activeVariant(id));
    return { engine, model, source, ...(reason === undefined ? {} : { reason }) };
  }

  /** What answers for policy `id` now, with its lane's state and depth; undefined if unknown. */
  servingOf(id: string): ServingModel | undefined {
    if (!this.#policies.has(id)) {
      return undefined;
    }
    const { lane, engine, model, source, reason } = this.#routeFor(id, this.activeVariant(id));
    return {
      engine,
      model,
      source,
      ...(reason === undefined ? {} : { reason }),
      state: lane === null ? 'stopped' : lane.engine.health().state,
      queueDepth: lane === null ? 0 : laneDepth(lane),
    };
  }

  /**
   * Where a decision for `policyId` (answered as `variant`) goes: the variant's route, then the
   * base policy's, else the primary. A route whose lane is retired or gone never answers as
   * `default`: with `fallback: default` the primary answers as `fallback`, else it is unavailable.
   */
  #routeFor(policyId: string, variant: string | undefined): Served {
    const route =
      (variant === undefined ? undefined : this.#routes.get(variant)) ?? this.#routes.get(policyId);
    if (route === undefined) {
      return this.#servedBy(this.#primary, 'default');
    }
    const lane = route.laneKey === null ? undefined : this.#lanes.get(route.laneKey);
    if (route.source === 'unavailable' || lane === undefined || lane.retired) {
      const reason = route.reason ?? 'its engine is not running';
      return route.source !== 'unavailable' && route.fallback === 'default'
        ? { ...this.#servedBy(this.#primary, 'fallback'), reason }
        : unavailable(route, reason);
    }
    return {
      ...this.#servedBy(lane, route.source),
      ...(route.reason === undefined ? {} : { reason: route.reason }),
    };
  }

  #servedBy(lane: EngineLane, source: ModelSource): Served {
    return { lane, engine: lane.engine.id, model: lane.engine.model, source };
  }

  /** Stop the primary and every lane, for shutdown or unload; every one is tried. */
  async stopAll(): Promise<void> {
    const results = await Promise.allSettled(
      [...this.#lanes.values()].map((lane) => lane.engine.stop()),
    );
    const failed = results.find((r) => r.status === 'rejected');
    if (failed !== undefined) {
      throw failed.reason;
    }
  }

  /** Lanes in service: the primary first, none retired. */
  #serving(): EngineLane[] {
    return [...this.#lanes.values()].filter((lane) => !lane.retired);
  }

  /** Decisions waiting for or holding an engine on any lane in service (retired lanes drain apart). */
  get queueDepth(): number {
    return this.#serving().reduce((sum, lane) => sum + laneDepth(lane), 0);
  }

  /** Engine calls that run at once, from the engine's own setting. */
  get slots(): number {
    return this.#primary.queue.concurrency;
  }

  latency(p: number): number | undefined {
    return this.#latency.percentile(p);
  }

  /** Percentile of the time failed engine calls took; the success window is `latency`. */
  errorLatency(p: number): number | undefined {
    return this.#errorLatency.percentile(p);
  }

  /** Monotonic counters since gateway start: decisions, log store and engine restarts. */
  counters(): HealthCounters {
    // Every lane still held, draining ones too: a retired lane is folded into the total on removal.
    const engine = [...this.#lanes.values()].reduce(
      (total, lane) => addEngineCounters(total, lane.engine.counters?.() ?? NO_ENGINE_COUNTERS),
      this.#retiredEngine,
    );
    const log = this.#log.counters?.() ?? { logWriteFailures: 0, logDropped: 0 };
    return { ...this.#counters.snapshot(), ...log, ...engine };
  }

  /**
   * Pass-through `/v1/systemone`: keys sorted, strings redacted. Admitted like a decision (same
   * queue limits, priority `low`) and reported to the failure and success handlers; a full or
   * busy engine throws `EngineBusyError` (503). Never cached or logged: the payload is the
   * caller's.
   */
  async systemOne(request: SystemOneRequest, signal: AbortSignal): Promise<SystemOneResponse> {
    const lane = this.#primary;
    const generation = this.#generation;
    const laneGeneration = lane.generation;
    this.#assertCurrent(generation, lane, laneGeneration);
    const engine = lane.engine;
    const clean = sortKeysDeep(redactDeep(request));
    const started = performance.now();
    const bounded = this.#signal(signal);
    try {
      const response = await lane.queue.run(
        bounded,
        () => {
          this.#assertCurrent(generation, lane, laneGeneration);
          return this.#timed(lane, () => lane.engine.decide(clean, bounded), bounded);
        },
        PASS_THROUGH_PRIORITY,
        queueLimits(lane.queue.concurrency),
      );
      this.#latency.add(performance.now() - started);
      this.#successHandler?.(engine);
      return response;
    } catch (error) {
      throw this.#passThroughFailure(error, engine, started, signal);
    }
  }

  /** Map a pass-through error: queue full and busy become 503s, others reach the handler. */
  #passThroughFailure(
    error: unknown,
    engine: Engine,
    started: number,
    caller: AbortSignal,
  ): unknown {
    if (error instanceof QueueFullError) {
      this.#counters.inc('queueFull');
      return new EngineBusyError(QUEUE_FULL_ERROR);
    }
    if (isEngineBusy(error)) {
      this.#counters.inc('busy');
      return new EngineBusyError(ENGINE_BUSY_ERROR);
    }
    if (error instanceof EngineBusyError) {
      return error;
    }
    if (!caller.aborted) {
      // A caller that hung up is not an engine failure (a timeout is: it fires `bounded` only).
      this.#failureHandler?.(engine);
      this.#counters.inc('passThroughErrors');
      this.#errorLatency.add(performance.now() - started);
    }
    return error;
  }

  async decide(
    policyId: string,
    request: DecideRequest,
    signal: AbortSignal,
  ): Promise<DecideResponse> {
    return (await this.#decideResolved(policyId, request, signal)).response;
  }

  /**
   * {@link decide}, also returning the policy that answered and whether agents could run it, both
   * as resolved when the decision started: a policy reload while it runs changes neither.
   */
  decideForAgent(
    policyId: string,
    request: DecideRequest,
    signal: AbortSignal,
  ): Promise<AgentDecision> {
    return this.#decideResolved(policyId, request, signal);
  }

  async #decideResolved(
    policyId: string,
    request: DecideRequest,
    signal: AbortSignal,
  ): Promise<AgentDecision> {
    const resolved = this.#resolve(policyId, request.scope, request.harness);
    const { answering, agentOpen } = resolved;
    if (resolved.mode === 'off') {
      return { response: this.#abstained(policyId, resolved, request), answering, agentOpen };
    }
    const response = await this.#run(
      policyId,
      resolved,
      request,
      signal,
      admission(resolved.mode, resolved.policy, signal, request.budgetMs),
      this.#routeFor(policyId, resolved.variant),
    );
    return { response, answering, agentOpen };
  }

  /** A fresh decision id and the response fields every outcome shares. */
  #responseBase(
    policyId: string,
    { mode, variant }: RunTarget,
    request: DecideRequest,
  ): ResponseBase {
    return {
      decisionId: randomUUID(),
      policy: policyId,
      ...(variant === undefined ? {} : { variant }),
      mode,
      ...(request.scope === undefined ? {} : { scope: request.scope }),
      engine: this.engine.id,
      model: this.engine.model,
    };
  }

  /** A decision for a policy that is off: abstain, unlogged, but noted under its call id. */
  #abstained(policyId: string, resolved: Resolved, request: DecideRequest): DecideResponse {
    const base = this.#responseBase(policyId, resolved, request);
    this.#noteCall(request, policyId, {
      decisionId: base.decisionId,
      action: 'abstain',
      enforced: false,
      answered: false,
    });
    return {
      ...base,
      action: 'abstain',
      enforced: false,
      answers: {},
      rule: -1,
      latencyMs: 0,
      cached: false,
    };
  }

  /**
   * Redact, build state, ask the engine (or the cache, or a shared call) and record the decision.
   * `caller` is the requester's own signal; `admitted` is what the queue waits on (detached for
   * shadow decisions, which outlive their caller).
   */
  async #run(
    policyId: string,
    resolved: RunTarget,
    request: DecideRequest,
    caller: AbortSignal,
    admitted: Admission,
    served: Served,
    classify = false,
  ): Promise<DecideResponse> {
    const { policy, mode } = resolved;
    const base = this.#responseBase(policyId, resolved, request);
    const input = redactDeep(request.input);
    const precedent = this.#precedentFor(policy, input, request.workspace?.cwd);
    const { state, questions, hash, truncated, criticalCut } = this.#state(
      policy,
      input,
      request.workspace?.cwd,
    );
    const result = await this.#sharedAnswers(
      shareKeyOf(policyId, request),
      served,
      { state, questions },
      hash,
      policy.cache.ttlSeconds,
      admitted,
    );
    this.#countError(result, caller);
    // Classify stores a fixed code, never engine text, and throws for a refusal or a cancel.
    const error = classify ? this.#classifyOutcome(result, caller) : result.error;
    // Cached answers are stored without this: the guard runs on every call, hits included.
    const match = guardTruncation(
      evaluateRules(policy, result.answers, { precedentAllows: precedent?.allows ?? false }),
      criticalCut,
    );
    const enforced = mode === 'act' && result.error === undefined;
    const response: DecideResponse = {
      ...base,
      engine: served.engine,
      model: served.model,
      modelSource: served.source,
      action: match.action,
      enforced,
      answers: result.answers,
      rule: match.rule,
      latencyMs: result.latencyMs,
      cached: result.cached,
      ...(precedent === undefined
        ? {}
        : { precedentKey: precedent.key, precedent: precedent.tally }),
      ...(error === undefined ? {} : { error }),
      ...(truncated.length === 0 ? {} : { truncated }),
    };
    this.#record(request, response, {
      hash,
      stateTokens: Math.ceil(state.length / CHARS_PER_TOKEN),
      explain: explainFields(request.input, input, policy),
      shared: sharedFields(result),
      ...(result.queueMs === undefined ? {} : { queueMs: result.queueMs }),
      ...(result.engineMs === undefined ? {} : { engineMs: result.engineMs }),
    });
    this.#noteCall(request, policyId, {
      decisionId: base.decisionId,
      action: response.action,
      enforced: response.enforced,
      answered: response.error === undefined,
    });
    return response;
  }

  /**
   * What a classify request reports for an engine result: a caller that left gets its abort
   * reason (checked first), a refusal is a busy error, and any other failure a fixed code.
   */
  #classifyOutcome(result: EngineResult, caller: AbortSignal): ClassifyErrorCode | undefined {
    if (caller.aborted) {
      throw caller.reason;
    }
    if (result.refused === true) {
      throw new EngineBusyError(result.error ?? ENGINE_BUSY_ERROR);
    }
    if (result.error === undefined) {
      return undefined;
    }
    if (result.counter === 'timeouts') {
      return 'timeout';
    }
    return result.error === NO_ANSWER_ERROR ? 'no_answer' : 'engine_error';
  }

  /**
   * Classify one text against caller-supplied options: a synthetic shadow policy on the primary
   * engine at `low` priority, never cached or shared, capped in flight by the engine's slots and
   * refused when the lane's measured wait would outlast its budget (default: the decision
   * deadline). Throws {@link EngineBusyError} when refused and the caller's abort reason when it
   * left.
   */
  async decideAdHoc(request: ClassifyRequest, signal: AbortSignal): Promise<DecideResponse> {
    // A caller that already left takes no place and is not told the decider is busy.
    signal.throwIfAborted();
    if (this.#classifying >= classifyInFlightMax(this.slots)) {
      throw new EngineBusyError('too many classifications; retry later');
    }
    this.#classifying += 1;
    try {
      const budget = request.budgetMs === undefined ? {} : { budgetMs: request.budgetMs };
      return await this.#run(
        CLASSIFY_POLICY_ID,
        { mode: 'shadow', policy: classifyPolicy(request) },
        { harness: request.harness, input: classifyInput(request), ...budget },
        signal,
        {
          signal,
          priority: 'low',
          bypassCache: true,
          budgetMs: request.budgetMs ?? this.#timeoutMs,
        },
        this.#servedBy(this.#primary, 'default'),
        true,
      );
    } finally {
      this.#classifying -= 1;
    }
  }

  /** A caller that hung up also reads as a timeout; only the decision deadline counts. */
  #countError(result: EngineResult, caller: AbortSignal): void {
    if (result.error !== undefined && !(caller.aborted && result.counter === 'timeouts')) {
      this.#counters.inc(counterFor(result));
    }
  }

  /** Derived facts for a policy that reads them, redacted again; `''` when none apply. */
  #facts(
    policy: Policy,
    input: Readonly<Record<string, unknown>>,
    cwd: string | undefined,
  ): string {
    if (!policy.state.sections.some((s) => s.from === 'facts')) {
      return '';
    }
    const request = input['request'];
    const tool = typeof input['tool'] === 'string' ? input['tool'] : undefined;
    const text = callFacts(
      tool,
      typeof request === 'object' && request !== null ? request : input['command'],
      cwd,
      this.#factGroups ??
        new Set(Object.hasOwn(SHIPPED_FACTS, policy.id) ? SHIPPED_FACTS[policy.id] : []),
    );
    return redactSecrets(text).text;
  }

  /** What the model reads for `input` (redacted), the questions, their hash and what was cut. */
  #state(
    policy: Policy,
    input: Readonly<Record<string, unknown>>,
    cwd: string | undefined,
  ): BuiltState & { questions: Questions; hash: string; state: string } {
    const modelInput = { ...input };
    delete modelInput['subject'];
    // `facts` is derived here from the redacted input; a client-sent value is never used.
    delete modelInput['facts'];
    const facts = this.#facts(policy, input, cwd);
    if (facts !== '') {
      modelInput['facts'] = facts;
    }
    if (policy.precedent !== undefined) {
      delete modelInput[policy.precedent.from];
    }
    const built = buildState(
      policySections(policy, modelInput, renderValue),
      policy.state.maxTokens,
    );
    const state = built.text;
    const questions = sortKeysDeep(policyQuestions(policy));
    const hash = inputHash({ id: policy.id, version: policy.version, state, questions });
    return { ...built, state, questions, hash };
  }

  /** Index the decision under the request's call id, even if its HTTP caller is gone. */
  #noteCall(request: DecideRequest, policyId: string, decision: CallDecision): void {
    if (request.call !== undefined) {
      this.calls.note(request.call.id, policyId, decision, request.call.permissionMode);
    }
  }

  #precedentFor(
    policy: Policy,
    input: Readonly<Record<string, unknown>>,
    cwd?: string,
  ): PrecedentDecision | undefined {
    const settings = policy.precedent;
    if (settings === undefined || cwd === undefined || cwd.trim() === '') {
      return undefined;
    }
    const subject = renderValue(input[settings.from]);
    if (subject === '') {
      return undefined;
    }
    // The tag stays `v2`: the key is persisted (`precedent_key`) and rebuilt from the log, so a
    // new tag would orphan all learned precedent. It cannot alias the decision cache key, whose
    // hash input begins with the `cache:v1` tag.
    const key = inputHash(['v2', policy.id, `/${resolveSegments('', cwd).join('/')}`, subject]);
    const tally = this.#precedent.tally(key);
    return {
      key,
      tally,
      allows: tally.allows >= settings.minAllows && tally.denies === 0,
    };
  }

  /**
   * The engine answers for a decision. A request with a call id shares them with every other
   * request for the same tool call and policy (the same call seen by another client): it joins the
   * running engine call or reuses the finished answers. A request with a turn key (and no call)
   * does the same with another harness's request for the same agent turn, briefly and once per
   * harness. Only the answers are shared; the caller still evaluates its own rules, guard, mode
   * and `enforced`.
   */
  async #sharedAnswers(
    share: ShareKey | undefined,
    served: Served,
    request: SystemOneRequest,
    stateHash: string,
    ttlSeconds: number,
    admitted: Admission,
  ): Promise<EngineResult> {
    const { lane } = served;
    if (share === undefined || lane === null) {
      return this.#answers(served, request, stateHash, ttlSeconds, admitted);
    }
    const finished = this.#finishedAnswers(share);
    if (finished !== undefined) {
      return { answers: finished, latencyMs: 0, cached: true, shared: true };
    }
    const running = this.#inflight.get(share.key);
    const generation = this.#generation;
    const run = (signal: AbortSignal): Promise<EngineResult> =>
      this.#answers(served, request, stateHash, ttlSeconds, { ...admitted, signal }).then(
        (result) => {
          this.#noteShared(share, result, generation);
          return result;
        },
      );
    if (running !== undefined) {
      return this.#joinRunning(share, running, run, admitted);
    }
    // The shared call has its own signal: it aborts only once every waiter has left.
    const controller = new AbortController();
    const call: SharedCall = {
      hash: share.key,
      priority: admitted.priority,
      controller,
      lane,
      harness: share.harness,
      waiters: 0,
      promise: run(controller.signal).finally(() => {
        if (this.#inflight.get(share.key) === call) {
          this.#inflight.delete(share.key);
        }
      }),
    };
    this.#inflight.set(share.key, call);
    return this.#join(call, admitted.signal);
  }

  /** The answers a finished call or turn left for this request, if any. */
  #finishedAnswers(share: ShareKey): Answers | undefined {
    return share.turn
      ? this.#turnAnswers.take(share.key, share.harness)
      : this.#callAnswers.get(share.key);
  }

  /** Join the running shared call, or run alone when the call cannot be joined. */
  async #joinRunning(
    share: ShareKey,
    running: SharedCall,
    run: (signal: AbortSignal) => Promise<EngineResult>,
    admitted: Admission,
  ): Promise<EngineResult> {
    // A turn is joined only by another harness: the same one is already on its next turn.
    if (share.turn && running.harness === share.harness) {
      return run(admitted.signal);
    }
    // A more urgent request runs on its own, as for identical states.
    if (PRIORITY_RANK[admitted.priority] > PRIORITY_RANK[running.priority]) {
      return run(admitted.signal);
    }
    const shared = await this.#join(running, admitted.signal);
    if (share.turn && shared.error === undefined) {
      // The joiner took this turn's answers: its next turn must not reuse them again.
      this.#turnAnswers.markReused(share.key, share.harness);
    }
    // The call ran under the first caller's admission (budget, signal): a failure there is
    // not this caller's. Unless its own signal fired, it asks the engine itself.
    return shared.error === undefined || admitted.signal.aborted
      ? asShared(shared)
      : run(admitted.signal);
  }

  /** Keep a usable answer for the call's or turn's next client, unless the engine changed meanwhile. */
  #noteShared(share: ShareKey, result: EngineResult, generation: number): void {
    if (result.error !== undefined || generation !== this.#generation) {
      return;
    }
    if (share.turn) {
      this.#turnAnswers.set(share.key, result.answers, share.harness);
    } else {
      this.#callAnswers.set(share.key, result.answers);
    }
  }

  async #answers(
    served: Served,
    request: SystemOneRequest,
    stateHash: string,
    ttlSeconds: number,
    admitted: Admission,
  ): Promise<EngineResult> {
    const { signal, priority, budgetMs } = admitted;
    const { lane } = served;
    if (lane === null) {
      // The policy's own model is unavailable and nothing else answers: fail open, no engine.
      return {
        answers: {},
        latencyMs: 0,
        cached: false,
        error: `${UNAVAILABLE_ERROR}: ${served.reason ?? 'unknown'}`,
      };
    }
    const blocked = this.#blocked ?? lane.blocked;
    if (blocked !== null) {
      return { answers: {}, latencyMs: 0, cached: false, error: blocked, refused: true };
    }
    // Cache and in-flight key: the logged state hash scoped to the serving engine and model.
    const hash = inputHash(['cache:v1', lane.engine.id, lane.engine.model, stateHash]);
    if (admitted.bypassCache === true) {
      return this.#uncached(lane, request, hash, admitted);
    }
    const hit = this.#cacheGet(hash);
    if (hit !== undefined) {
      return { answers: hit.answers, latencyMs: 0, cached: true };
    }
    const running = ttlSeconds <= 0 ? undefined : this.#inflight.get(hash);
    // The queue cannot re-prioritise a running call: a more urgent request runs on its own.
    if (running !== undefined && PRIORITY_RANK[priority] <= PRIORITY_RANK[running.priority]) {
      return this.#join(running, signal);
    }
    const busy = this.#refusal(lane, budgetMs, priority);
    if (busy !== undefined) {
      return busy;
    }
    if (ttlSeconds <= 0 || running !== undefined) {
      return this.#compute(lane, request, hash, ttlSeconds, signal, priority);
    }
    // The shared call has its own signal: it aborts only once every waiter has left.
    const controller = new AbortController();
    const call: SharedCall = {
      hash,
      priority,
      controller,
      lane,
      waiters: 0,
      promise: this.#compute(lane, request, hash, ttlSeconds, controller.signal, priority).finally(
        () => {
          if (this.#inflight.get(hash) === call) {
            this.#inflight.delete(hash);
          }
        },
      ),
    };
    this.#inflight.set(hash, call);
    return this.#join(call, signal);
  }

  /** An engine call that reads, joins and leaves nothing for others: no cache, no in-flight entry. */
  async #uncached(
    lane: EngineLane,
    request: SystemOneRequest,
    hash: string,
    { signal, priority, budgetMs }: Admission,
  ): Promise<EngineResult> {
    const refusal = this.#refusal(lane, budgetMs, priority);
    if (refusal !== undefined) {
      return refusal;
    }
    const generation = this.#generation;
    const laneGeneration = lane.generation;
    const result = await this.#compute(lane, request, hash, 0, signal, priority);
    return this.#stillCurrent(result, generation, lane, laneGeneration);
  }

  /**
   * An uncached result from an engine that was held or replaced while it ran is refused, so it is
   * never recorded as the current engine's answer.
   */
  #stillCurrent(
    result: EngineResult,
    generation: number,
    lane: EngineLane,
    laneGeneration: number,
  ): EngineResult {
    try {
      this.#assertCurrent(generation, lane, laneGeneration);
      return result;
    } catch (error) {
      const reason = error instanceof Error ? error.message : SWITCHING_ERROR;
      return {
        answers: {},
        latencyMs: result.latencyMs,
        cached: false,
        error: reason,
        refused: true,
      };
    }
  }

  /**
   * Refuse a request before it takes a place: when the whole gateway is at {@link GLOBAL_QUEUE_MAX}
   * (`high` ones get {@link QUEUE_HIGH_RESERVE} more), or its caller will not wait out the lane's
   * estimated queue time. The same fail-open result as the engine's own 503, not an engine failure.
   */
  #refusal(
    lane: EngineLane,
    budgetMs: number | undefined,
    priority: Priority,
  ): EngineResult | undefined {
    const cap = GLOBAL_QUEUE_MAX + (priority === 'high' ? QUEUE_HIGH_RESERVE : 0);
    return this.queueDepth >= cap || this.#overBudget(lane, budgetMs)
      ? {
          answers: {},
          latencyMs: 0,
          cached: false,
          error: ENGINE_BUSY_ERROR,
          counter: 'busy',
          refused: true,
        }
      : undefined;
  }

  /** Whether `budgetMs` is shorter than the lane's estimated wait for a slot. */
  #overBudget(lane: EngineLane, budgetMs: number | undefined): boolean {
    return (
      budgetMs !== undefined &&
      estimateWaitMs(laneDepth(lane), lane.queue.concurrency, lane.service.mean()) > budgetMs
    );
  }

  /** Wait for a shared call; return early (not abort it) when this caller's signal fires. */
  async #join(call: SharedCall, signal: AbortSignal): Promise<EngineResult> {
    call.waiters += 1;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<EngineResult>((resolve) => {
      onAbort = (): void => {
        call.waiters -= 1;
        if (call.waiters === 0) {
          // Unlist it now: a newcomer must not join a call that is already aborted.
          if (this.#inflight.get(call.hash) === call) {
            this.#inflight.delete(call.hash);
          }
          call.controller.abort(signal.reason);
        }
        resolve({
          answers: {},
          latencyMs: 0,
          cached: false,
          error: errorMessage(signal.reason),
          ...timeoutCounter(signal.reason),
        });
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    try {
      return await Promise.race([call.promise, aborted]);
    } finally {
      if (onAbort !== undefined) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  async #compute(
    lane: EngineLane,
    request: SystemOneRequest,
    hash: string,
    ttlSeconds: number,
    signal: AbortSignal,
    priority: Priority,
  ): Promise<EngineResult> {
    // A managed engine (ensureReady) loads on demand, outside the queue; others must be up.
    // The lane was resolved once, by the route: nothing below reads a mutable Decider field.
    const engine = lane.engine;
    const generation = this.#generation;
    const laneGeneration = lane.generation;
    if (engine.ensureReady === undefined && engine.health().state !== 'ready') {
      return { answers: {}, latencyMs: 0, cached: false, error: `engine ${engine.health().state}` };
    }
    const started = performance.now();
    const timing: { jobStarted?: number; engineMs?: number } = {};
    try {
      const bounded = this.#signal(signal);
      this.#assertCurrent(generation, lane, laneGeneration);
      if (engine.ensureReady !== undefined && engine.health().state !== 'ready') {
        await this.#prepare(lane, bounded, priority);
        this.#assertCurrent(generation, lane, laneGeneration);
      }
      // If the engine unloads between #prepare and the job, ManagedEngine.decide loads inside the
      // slot (rare; the old behaviour).
      const response = await lane.queue.run(
        bounded,
        () => {
          this.#assertCurrent(generation, lane, laneGeneration);
          timing.jobStarted = performance.now();
          return this.#timed(
            lane,
            () => lane.engine.decide(request, bounded),
            bounded,
            (ms) => {
              timing.engineMs = ms;
            },
          );
        },
        priority,
        queueLimits(lane.queue.concurrency),
      );
      const answers = normaliseAnswers(request.questions, response);
      const latencyMs = performance.now() - started;
      this.#latency.add(latencyMs);
      const timings = engineTimings(started, timing);
      if (Object.keys(answers).length === 0) {
        return {
          answers,
          latencyMs,
          cached: false,
          error: NO_ANSWER_ERROR,
          ...timings,
        };
      }
      if (this.#unchanged(generation, lane, laneGeneration)) {
        this.#remember(hash, answers, ttlSeconds);
      }
      this.#noteSuccess(lane);
      return { answers, latencyMs, cached: false, ...timings };
    } catch (error) {
      return this.#failed(error, lane, started, signal);
    }
  }

  /** Tell the supervisor the primary answered; policy lanes are not its business. */
  #noteSuccess(lane: EngineLane): void {
    if (lane.key === PRIMARY_LANE) {
      this.#successHandler?.(lane.engine);
    }
  }

  /** Whether neither the gateway nor the lane changed since the call was admitted. */
  #unchanged(generation: number, lane: EngineLane, laneGeneration: number): boolean {
    return (
      generation === this.#generation &&
      lane.generation === laneGeneration &&
      !lane.retired &&
      lane.blocked === null
    );
  }

  /**
   * Run an engine call, adding its duration to the service window when it answers or when its
   * signal fires (timeout or caller abort, so a hanging engine raises the mean). Immediate
   * non-abort errors are not sampled. At most one sample per call.
   */
  async #timed<T>(
    lane: EngineLane,
    call: () => Promise<T>,
    signal: AbortSignal,
    onDone?: (ms: number) => void,
  ): Promise<T> {
    const started = performance.now();
    let recorded = false;
    const record = (): void => {
      if (!recorded) {
        recorded = true;
        lane.service.add(performance.now() - started);
      }
    };
    signal.addEventListener('abort', record, { once: true });
    try {
      const result = await call();
      record();
      return result;
    } finally {
      signal.removeEventListener('abort', record);
      onDone?.(performance.now() - started);
    }
  }

  /**
   * Wait for a managed engine to load before taking a queue slot, so a cold load blocks no one.
   * Waiters count toward queueDepth and the same limits as the queue; `high` ones are never
   * refused here (they evict a waiting `low` once the engine is ready).
   */
  async #prepare(lane: EngineLane, signal: AbortSignal, priority: Priority): Promise<void> {
    // Checked apart from the queue's limits: a burst that finishes a cold load is re-checked by
    // the queue itself, and `high` waiting for the load is bounded only by decisionTimeoutMs.
    if (
      priority !== 'high' &&
      lane.queue.depth + lane.preparing >=
        admissionLimit(priority, queueLimits(lane.queue.concurrency))
    ) {
      throw new QueueFullError();
    }
    lane.preparing += 1;
    try {
      await lane.engine.ensureReady?.(signal);
    } finally {
      lane.preparing -= 1;
    }
  }

  /**
   * A full queue is not an engine failure: no failure handler, and `latencyMs: 0` even for a
   * decision evicted after waiting (kept out of latency stats on purpose).
   */
  #failed(error: unknown, lane: EngineLane, started: number, caller: AbortSignal): EngineResult {
    if (error instanceof QueueFullError) {
      return {
        answers: {},
        latencyMs: 0,
        cached: false,
        error: QUEUE_FULL_ERROR,
        counter: 'queueFull',
        refused: true,
      };
    }
    if (isEngineBusy(error)) {
      // Transient load (the engine's queue timeout): fail open, but not an engine failure.
      return {
        answers: {},
        latencyMs: performance.now() - started,
        cached: false,
        error: ENGINE_BUSY_ERROR,
        counter: 'busy',
        refused: true,
      };
    }
    if (!caller.aborted) {
      // A caller that hung up is not an engine failure; a decision timeout (bounded signal) is.
      // Only the primary feeds the supervisor: a policy model's failure never triggers fallback.
      if (lane.key === PRIMARY_LANE) {
        this.#failureHandler?.(lane.engine);
      }
      this.#errorLatency.add(performance.now() - started);
    }
    return {
      answers: {},
      latencyMs: performance.now() - started,
      cached: false,
      error: errorMessage(error),
      ...timeoutCounter(error),
      // A switch or hold mid-flight: counted and handled as above, but never judged.
      ...(error instanceof EngineBusyError ? { refused: true as const } : {}),
    };
  }

  #remember(hash: string, answers: Answers, ttlSeconds: number): void {
    if (ttlSeconds <= 0) {
      return;
    }
    this.#cache.delete(hash);
    if (this.#cache.size >= CACHE_MAX) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) {
        this.#cache.delete(oldest);
      }
    }
    this.#cache.set(hash, { answers, expires: Date.now() + ttlSeconds * 1000 });
  }

  /** A live entry, moved to most-recent so the least recently used one is evicted first. */
  #cacheGet(hash: string): CacheEntry | undefined {
    const hit = this.#cache.get(hash);
    if (hit === undefined) {
      return undefined;
    }
    this.#cache.delete(hash);
    if (hit.expires <= Date.now()) {
      return undefined;
    }
    this.#cache.set(hash, hit);
    return hit;
  }

  #signal(caller: AbortSignal): AbortSignal {
    return AbortSignal.any([caller, AbortSignal.timeout(this.#timeoutMs)]);
  }

  #record(
    request: DecideRequest,
    response: DecideResponse,
    state: {
      hash: string;
      stateTokens: number;
      explain: ExplainFields;
      shared: Pick<ShadowRecord, 'sharedCall'>;
      queueMs?: number;
      engineMs?: number;
    },
  ): void {
    const record: ShadowRecord = {
      kind: 'decision',
      ts: this.#now().toISOString(),
      decisionId: response.decisionId,
      harness: request.harness,
      ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
      policy: response.policy,
      ...(response.variant === undefined ? {} : { variant: response.variant }),
      mode: response.mode,
      ...callFields(request),
      inputHash: state.hash,
      ...(response.precedentKey === undefined ? {} : { precedentKey: response.precedentKey }),
      ...(response.precedent === undefined ? {} : { precedent: response.precedent }),
      rule: response.rule,
      cached: response.cached,
      ...state.explain,
      ...state.shared,
      stateTokens: state.stateTokens,
      ...modelFields(request, response.action),
      answers: response.answers,
      action: response.action,
      enforced: response.enforced,
      engine: response.engine,
      model: response.model,
      ...(response.modelSource === undefined ? {} : { modelSource: response.modelSource }),
      latencyMs: Math.round(response.latencyMs),
      ...(state.queueMs === undefined ? {} : { queueMs: Math.round(state.queueMs) }),
      ...(state.engineMs === undefined ? {} : { engineMs: Math.round(state.engineMs) }),
      ...(response.error === undefined ? {} : { error: response.error }),
      ...(response.truncated === undefined ? {} : { truncated: response.truncated }),
    };
    this.#log.append(record);
    this.#precedent.noteDecision(record);
  }
}

type ExplainFields = Pick<ShadowRecord, 'redactions' | 'rulesHash' | 'tool'>;

const TOOL_NAME = /^[\w.:-]{1,64}$/;

/**
 * What explain shows beyond the answers: redaction label counts, the hash of the rules in force
 * and the tool name. None of them holds request text (the tool name must be a plain identifier).
 */
function explainFields(
  raw: Readonly<Record<string, unknown>>,
  redacted: Readonly<Record<string, unknown>>,
  policy: Policy,
): ExplainFields {
  const counts = redactionLabelCounts(raw, redacted);
  const tool = redacted['tool'];
  return {
    ...(Object.keys(counts).length === 0 ? {} : { redactions: counts }),
    rulesHash: rulesHash(policy),
    ...(typeof tool === 'string' && TOOL_NAME.test(tool) ? { tool } : {}),
  };
}

/** Queue wait and engine time of a call that ran; empty when the job never started. */
function engineTimings(
  started: number,
  timing: { jobStarted?: number; engineMs?: number },
): { queueMs?: number; engineMs?: number } {
  const { jobStarted, engineMs } = timing;
  return {
    ...(jobStarted === undefined ? {} : { queueMs: Math.max(0, jobStarted - started) }),
    ...(engineMs === undefined ? {} : { engineMs }),
  };
}

/**
 * Nobody acts on a shadow decision, so it outlives a caller that gave up (a hook's 1.5 s budget
 * is shorter than a CPU decision), is still logged within decisionTimeoutMs, and yields to
 * decisions someone waits on.
 */
function admission(
  mode: Mode,
  policy: Policy,
  signal: AbortSignal,
  budgetMs: number | undefined,
): Admission {
  // A shadow decision has no caller waiting, so a budget never refuses it.
  return mode === 'shadow'
    ? { signal: new AbortController().signal, priority: 'low' }
    : { signal, priority: policy.priority, ...(budgetMs === undefined ? {} : { budgetMs }) };
}

/**
 * The key a request's engine answers are shared under: its tool call, else its agent turn; none
 * without either.
 */
function shareKeyOf(policyId: string, request: DecideRequest): ShareKey | undefined {
  const { harness, call, turn } = request;
  if (call !== undefined) {
    return { key: callAnswerKey(policyId, call.id), harness, turn: false };
  }
  return turn === undefined
    ? undefined
    : { key: turnAnswerKey(policyId, turn.key), harness, turn: true };
}

/**
 * What a request that took another's engine call shows: no queue or engine time of its own, and
 * `cached` unless the shared call failed.
 */
function asShared(result: EngineResult): EngineResult {
  return {
    answers: result.answers,
    latencyMs: result.latencyMs,
    cached: result.error === undefined,
    shared: true,
    ...(result.error === undefined ? {} : { error: result.error }),
    ...(result.counter === undefined ? {} : { counter: result.counter }),
  };
}

function sharedFields(result: EngineResult): Pick<ShadowRecord, 'sharedCall'> {
  return result.shared === true ? { sharedCall: true } : {};
}

/** `scope`, `callId`, `permissionMode` and `subagent`, from the request's `scope` and `call`. */
function callFields(
  request: DecideRequest,
): Pick<ShadowRecord, 'scope' | 'callId' | 'permissionMode' | 'subagent'> {
  const { call, scope } = request;
  return {
    ...(scope === undefined ? {} : { scope }),
    ...(call === undefined ? {} : { callId: call.id }),
    ...(call?.permissionMode === undefined ? {} : { permissionMode: call.permissionMode }),
    ...(call?.agent === undefined ? {} : { subagent: call.agent }),
  };
}

/** `requestedModel` and the model `action` routes to, from the request's `models`. */
function modelFields(
  request: DecideRequest,
  action: string,
): { requestedModel?: string; routedModel?: string } {
  const requested = request.models?.requested;
  const routed = request.models?.routes?.[action];
  return {
    ...(requested === undefined ? {} : { requestedModel: requested }),
    ...(routed === undefined ? {} : { routedModel: routed }),
  };
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

function timeoutCounter(error: unknown): { counter?: DecisionCounter } {
  return isTimeout(error) ? { counter: 'timeouts' } : {};
}

function errorMessage(error: unknown): string {
  if (isTimeout(error)) {
    return TIMEOUT_ERROR;
  }
  // The text may echo engine output (HTTP error bodies) and reaches responses and the log.
  return redactSecrets(error instanceof Error ? error.message : String(error)).text;
}
