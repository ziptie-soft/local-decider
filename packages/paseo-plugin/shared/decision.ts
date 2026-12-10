// fallow-ignore-file code-duplication
/**
 * Wire types of the local-decider gateway, copied from `@ziptie-soft/local-decider-core` (decision.ts,
 * policy.ts, systemone.ts, client.ts). Paseo's bundler applies its runtime-boundary rules to type
 * imports too, and the published plugin does not ship the workspace package, so the plugin keeps
 * its own copy. `test/types.test.ts` fails the typecheck when the two drift apart.
 */

export type Mode = 'off' | 'shadow' | 'act';

/** `allow|ask|deny|log|abstain|notify|route:<preset>`. */
export type Action = 'allow' | 'ask' | 'deny' | 'log' | 'abstain' | 'notify' | `route:${string}`;

export interface Answer {
  readonly type: 'noul' | 'choice' | 'score';
  readonly answer: string;
  readonly probabilities: Readonly<Record<string, number>>;
  readonly confidence: number;
  readonly score?: number;
}

export type Answers = Readonly<Record<string, Answer>>;

export interface DecideRequest {
  readonly harness: 'paseo';
  readonly sessionId?: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly workspace?: { readonly cwd: string };
  readonly models?: DecisionModels;
  /** The caller's wait in ms; a longer estimated queue wait fails open at once ("busy"). */
  readonly budgetMs?: number;
}

/**
 * A decision an agent asks for through the plugin's agent tools: harness `mcp`, so the gateway
 * never enforces it and keeps it out of stats and precedent.
 */
export interface AgentDecideRequest {
  readonly harness: 'mcp';
  readonly sessionId?: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly workspace?: { readonly cwd: string };
  readonly budgetMs?: number;
}

/**
 * What an agent may see of a decision (`?view=agent`): no rule or engine. Live answers for a
 * policy open to agents carry every option's probability; stored ones and older gateways do not.
 */
export interface AgentView {
  readonly decisionId: string;
  readonly policy: string;
  readonly action: Action;
  readonly enforced: boolean;
  readonly primary?: {
    readonly question: string;
    readonly answer: string;
    readonly confidence: number;
    readonly probabilities?: Readonly<Record<string, number>>;
  };
  readonly failedOpen: boolean;
  readonly truncated: boolean;
}

/** The body of `POST /v1/classify` for an agent: one question about one text. */
export interface AgentClassifyRequest {
  readonly question: string;
  readonly options: readonly string[];
  readonly criteria?: Readonly<Record<string, string>>;
  readonly text: string;
  readonly context?: string;
}

/** What `POST /v1/classify` returns; no answer, confidence or probabilities when it failed open. */
export interface ClassifyView {
  readonly decisionId: string;
  readonly answer?: string;
  readonly confidence?: number;
  readonly probabilities?: Readonly<Record<string, number>>;
  readonly failedOpen: boolean;
  readonly truncated: boolean;
}

/** One policy an agent may call (`GET /v1/policies?view=agent`). */
export interface AgentPolicy {
  readonly id: string;
  readonly description: string;
  readonly inputKeys: readonly string[];
  readonly questions: Readonly<
    Record<string, { readonly instructions: string; readonly options: readonly string[] }>
  >;
}

/** Models for savings stats (`provider/model`). Logged, never sent to the engine. */
export interface DecisionModels {
  /** The model the harness uses when the decision changes nothing. */
  readonly requested?: string;
  /** Action (`route:fast`) → the model the harness switches to when it is enforced. */
  readonly routes?: Readonly<Record<string, string>>;
  /** Paseo agent profile id → its `provider/model`, so profile presets resolve to a model. */
  readonly profiles?: Readonly<Record<string, string>>;
}

/** `POST /v1/usage`: one agent turn's tokens, for the decision that applied to the agent. */
export interface UsageReport {
  readonly decisionId: string;
  readonly turnId?: string;
  readonly model?: string;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly costUsd?: number;
}

/** A routing preset resolved for one harness (`routing.presets.<harness>.<preset>`). */
export interface RouteTarget {
  readonly preset: string;
  /** Paseo: `provider/model`; Claude Code and Codex: a model name or id. Absent with a profile. */
  readonly model?: string;
  /** Paseo only: provider mode id. */
  readonly mode?: string;
  /** Thinking or reasoning level (Paseo: thinking option id). */
  readonly thinking?: string;
  /** Paseo only: agent profile id; the plugin expands it. */
  readonly profile?: string;
}

/** Which model answered: the default, the decision's own, the default after its own failed, or none. */
export type ModelSource = 'default' | 'policy' | 'fallback' | 'unavailable';

export interface DecideResponse {
  readonly decisionId: string;
  readonly policy: string;
  /** The policy that answered when the user selected a variant of `policy`. */
  readonly variant?: string;
  readonly mode: Mode;
  readonly scope?: 'claude-auto';
  readonly action: Action;
  /** Where `action` (`route:<preset>`) sends this harness, from config.yaml; absent if unmapped. */
  readonly route?: RouteTarget;
  readonly enforced: boolean;
  readonly answers: Answers;
  readonly rule: number;
  readonly engine: string;
  readonly model: string;
  /** Absent from a gateway without per-decision models, and in mode `off`. */
  readonly modelSource?: ModelSource;
  readonly latencyMs: number;
  readonly cached: boolean;
  readonly precedent?: PrecedentTally;
  readonly precedentKey?: string;
  readonly error?: string;
  /** Labels of state sections cut, dropped or already truncated; absent when nothing was. */
  readonly truncated?: string[];
}

export interface PrecedentTally {
  readonly allows: number;
  readonly denies: number;
}

export interface GatewayHealth {
  readonly status: 'ok' | 'degraded' | 'down';
  readonly version?: string;
  readonly instance?: string;
  readonly engine?: string;
  /** Short engine name from the gateway, e.g. `NPU`. */
  readonly engineTag?: string;
  readonly model?: string;
  /** `stopped|starting|ready|failed`; `detail` says why it is not ready. */
  readonly engineState?: string;
  readonly detail?: string;
  readonly p50Ms?: number;
  /** `{completed, total}` while a benchmark runs; read leniently. */
  readonly benchmark?: unknown;
}

export type OutcomeSource =
  | 'user'
  | 'harness'
  | 'heuristic'
  | 'supervised'
  | 'classifier'
  | 'unverified';

/**
 * The plugin's copy of core's `isEnforcedAllow` (the published plugin cannot import core): an
 * enforced decision in `act` whose action is `allow`, with no error. The gateway client has
 * already validated the shape.
 */
export function isEnforcedAllow(res: DecideResponse): boolean {
  return res.enforced && res.mode === 'act' && res.action === 'allow' && res.error === undefined;
}
