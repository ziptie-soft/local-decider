/**
 * The gateway's policy API (`POST /v1/decide/:policy`), shared by the gateway and every harness
 * adapter, and the shadow-log records it writes.
 */
import type { Action, Mode } from './policy.ts';
import type { Answers } from './systemone.ts';

export const HARNESSES = ['paseo', 'claude-code', 'codex', 'pi', 'orca', 'mcp', 'cli'] as const;
export type Harness = (typeof HARNESSES)[number];

/** Claude Code permission modes a decide request's `call` may report. */
export const PERMISSION_MODES = [
  'default',
  'plan',
  'acceptEdits',
  'auto',
  'dontAsk',
  'bypassPermissions',
] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** Request scopes: a scope has its own enforcement ceiling (`policies.<id>.scopes.<scope>.mode`). */
export const SCOPES = ['claude-auto'] as const;
export type Scope = (typeof SCOPES)[number];

/** The harness tool call a decision belongs to, so other callers can look the decision up. */
export interface DecideCall {
  /** The harness's tool-use id (`^[\w-]{1,128}$`). */
  readonly id: string;
  readonly permissionMode?: PermissionMode;
  /** True when a subagent made the call, or the call is a subagent's result (SubagentResult). */
  readonly agent?: boolean;
}

/** The agent turn a decision is about, so clients of one turn can share an engine answer. */
export interface DecideTurn {
  /**
   * An opaque key for the agent turn this decision is about (for Orca, a hash of the pane key),
   * `^[\w-]{1,128}$` like a call id. Requests with the same key and policy from different
   * harnesses within a short window share one engine answer.
   */
  readonly key: string;
}

export interface DecideRequest {
  readonly harness: Harness;
  /** Harness session or agent id, for joining outcomes later. Never sent to the engine. */
  readonly sessionId?: string;
  /** Structured, untrusted input; the policy's `state.sections` say which keys become state. */
  readonly input: Readonly<Record<string, unknown>>;
  /** Execution working directory for precedent grouping; kept outside model state. */
  readonly workspace?: { readonly cwd: string };
  /** The tool call this decision is about; the gateway keeps it for `GET /v1/calls/:id`. */
  readonly call?: DecideCall;
  /** The agent turn this decision is about; ignored for sharing when `call` is set. */
  readonly turn?: DecideTurn;
  /** Caps the effective mode at `policies.<id>.scopes.<scope>.mode` (default shadow). */
  readonly scope?: Scope;
  /** Models for savings stats (`provider/model`). Logged, never sent to the engine. */
  readonly models?: DecisionModels;
  /**
   * How long the caller will wait, in ms (its timeout minus a margin). When the queue's estimated
   * wait is longer, the gateway answers at once, fail open, with `error: "engine busy (503)"`.
   */
  readonly budgetMs?: number;
}

/** Margin a client keeps between `budgetMs` and its own timeout for the round trip. */
const BUDGET_MARGIN_MS = 500;

/** `budgetMs` for a client with `timeoutMs`; undefined when that leaves no positive budget. */
export function budgetFor(timeoutMs: number): number | undefined {
  const budget = Math.floor(timeoutMs - BUDGET_MARGIN_MS);
  return Number.isFinite(budget) && budget > 0 ? budget : undefined;
}

export interface DecisionModels {
  /** The model the harness uses when the decision changes nothing. */
  readonly requested?: string;
  /** Action (`route:fast`) → the model the harness switches to when it is enforced. */
  readonly routes?: Readonly<Record<string, string>>;
  /** Harness agent profile id → its `provider/model`, so profile presets resolve to a model. */
  readonly profiles?: Readonly<Record<string, string>>;
}

/** A routing preset resolved for one harness (`routing.presets.<harness>.<preset>`). */
export interface RouteTarget {
  readonly preset: string;
  /** Paseo: `provider/model`; Claude Code and Codex: a model name or id. Absent with a profile. */
  readonly model?: string;
  /** Orca only: further `<agent>/<model>` entries after `model`; a launch uses the first for its agent. */
  readonly models?: readonly string[];
  /** Paseo only: provider mode id. */
  readonly mode?: string;
  /** Thinking or reasoning level (Paseo: thinking option id). */
  readonly thinking?: string;
  /** Paseo only: agent profile id; the plugin expands it. */
  readonly profile?: string;
}

/**
 * Which model answered a decision: `default` the default model with no override, `policy` the
 * decision's own model, `fallback` the default model for an own model that is unavailable, and
 * `unavailable` no model at all (the decision failed open).
 */
export type ModelSource = 'default' | 'policy' | 'fallback' | 'unavailable';

export interface DecideResponse {
  readonly decisionId: string;
  readonly policy: string;
  /** The policy that answered when the user selected a variant of `policy`. */
  readonly variant?: string;
  /** The effective mode: the policy's, capped by the request scope's. */
  readonly mode: Mode;
  /** Echoes `DecideRequest.scope`. */
  readonly scope?: Scope;
  readonly action: Action;
  /** Where `action` (`route:<preset>`) sends this harness, from config.yaml; absent if unmapped. */
  readonly route?: RouteTarget;
  /**
   * True only in `act` mode with an engine answer. Adapters must not change harness behaviour
   * unless this is true; in shadow mode the action is what *would* have happened.
   */
  readonly enforced: boolean;
  readonly answers: Answers;
  /** Matching rule index, -1 for the policy default. */
  readonly rule: number;
  readonly engine: string;
  readonly model: string;
  /** Which model answered; absent when no model was consulted (mode `off`) or on older gateways. */
  readonly modelSource?: ModelSource;
  readonly latencyMs: number;
  readonly cached: boolean;
  /** Exact-match precedent count used to evaluate this decision, when configured. */
  readonly precedent?: PrecedentTally;
  /** SHA-256 of the format tag, policy id, normalized workspace cwd and subject. */
  readonly precedentKey?: string;
  /** Set when the engine failed; the action is then the policy default and never enforced. */
  readonly error?: string;
  /** Labels of state sections cut, dropped or already truncated; absent when nothing was. */
  readonly truncated?: string[];
}

export interface ShadowRecord {
  readonly kind: 'decision';
  readonly ts: string;
  readonly decisionId: string;
  readonly harness: Harness;
  readonly sessionId?: string;
  readonly policy: string;
  readonly variant?: string;
  readonly mode: Mode;
  readonly scope?: Scope;
  /** `DecideRequest.call.id`, to join the record with the harness's own tool call. */
  readonly callId?: string;
  readonly permissionMode?: PermissionMode;
  /** True when a subagent made the call. */
  readonly subagent?: boolean;
  readonly inputHash: string;
  /** Exact-match precedent hash, never the subject itself. */
  readonly precedentKey?: string;
  readonly precedent?: PrecedentTally;
  /** Matching rule index, -1 for the policy default; absent before F6 or when not recorded. */
  readonly rule?: number;
  /** True when the engine answers came from the decision cache. */
  readonly cached?: boolean;
  /**
   * True when another request for the same tool call and policy supplied the engine answers
   * (see `callId`): the call is counted once, by that request, in stats.
   */
  readonly sharedCall?: boolean;
  /** `[REDACTED:<kind>]` labels the redaction added to the input, per kind (approximate). */
  readonly redactions?: Readonly<Record<string, number>>;
  /** 16 hex of the rules in force (see `rulesHash`), to tell later whether they changed. */
  readonly rulesHash?: string;
  /** The harness's tool name (`Bash`, `mcp__x__y`), kept only when it is a plain identifier. */
  readonly tool?: string;
  /** Estimated tokens of the state sent to the engine. */
  readonly stateTokens?: number;
  /** `DecideRequest.models.requested`. */
  readonly requestedModel?: string;
  /** The model `action` routes to, when the request mapped it. */
  readonly routedModel?: string;
  readonly answers: Answers;
  readonly action: Action;
  readonly enforced: boolean;
  readonly engine: string;
  readonly model: string;
  /** Which model answered; absent on rows written before it was recorded. */
  readonly modelSource?: ModelSource;
  readonly latencyMs: number;
  /** Time from admission to an engine slot starting the job; absent for cached answers. */
  readonly queueMs?: number;
  /** Time the engine call itself took; absent for cached answers. */
  readonly engineMs?: number;
  readonly error?: string;
  /** Labels of state sections cut, dropped or already truncated; absent when nothing was. */
  readonly truncated?: string[];
}

/** What actually happened, reported later by an adapter (e.g. the user allowed the request). */
export interface OutcomeRecord {
  readonly kind: 'outcome';
  readonly ts: string;
  readonly decisionId: string;
  /** The ground-truth answer for the policy's primary question, in its answer space. */
  readonly outcome: string;
  readonly source: OutcomeSource;
  /** Caller supplied source retained when the report token did not verify it. */
  readonly claimedSource?: OutcomeSource;
  /** True only when the gateway's private report token authenticated the reporter. */
  readonly verified?: boolean;
}

export type OutcomeSource =
  | 'user'
  | 'harness'
  | 'heuristic'
  | 'supervised'
  | 'classifier'
  | 'unverified';

export interface PrecedentTally {
  readonly allows: number;
  readonly denies: number;
}

/**
 * Tokens one agent turn used, reported by an adapter for the agent a decision applied to (e.g.
 * the agent a routing decision created). Numbers only: no prompt or response text.
 */
export interface UsageRecord {
  readonly kind: 'usage';
  readonly ts: string;
  readonly decisionId: string;
  /** Adapter-scoped turn id; a repeated (decisionId, turnId) pair is counted once. */
  readonly turnId?: string;
  /** The model the turn ran on (`provider/model`), when the harness says. */
  readonly model?: string;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  /** The harness's own cost figure for the turn, when it has one. */
  readonly costUsd?: number;
  /** True only when the gateway's private report token authenticated the reporter. */
  readonly verified?: boolean;
}

export type LogRecord = ShadowRecord | OutcomeRecord | UsageRecord;
