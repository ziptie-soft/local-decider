/**
 * What the local-decider panel and the worker say to each other (`plugin.request`, `orca.panels`).
 * Plain types and guards only, so the panel can import it. A token value never appears here; at most where one comes from.
 */
import type { CliView } from './cli-command.ts';
import type { BenchmarkSummary } from './core/benchmark-summary.ts';
import type { DoctorReport } from './core/engine-health.ts';
import type { EngineSummary } from './core/engine-summary.ts';
import type { OrcaPresetInput } from './core/routing-presets.ts';
import type { GatewayHealth, PolicyMode } from './gateway.ts';
import type {
  AskAction,
  GateMode,
  RoutingSetting,
  StatusBarDisplay,
  TurnOutcomeSetting,
} from './settings.ts';
import type { Health } from './status.ts';

export const PANEL_REQUESTS = {
  state: 'ld.state',
  refresh: 'ld.refresh',
  start: 'ld.start',
  installYoung: 'ld.install-young',
  policyMode: 'ld.policy-mode',
  variant: 'ld.variant',
  engine: 'ld.engine',
  models: 'ld.models',
  presets: 'ld.presets',
  preset: 'ld.preset',
  defaultModel: 'ld.default-model',
  lifecycle: 'ld.lifecycle',
  modelFile: 'ld.model-file',
  benchmark: 'ld.benchmark',
  benchmarkRun: 'ld.benchmark-run',
  policyModel: 'ld.policy-model',
  stats: 'ld.stats',
  recent: 'ld.recent',
  token: 'ld.token',
  doctor: 'ld.doctor',
} as const;

/** Posted by the worker whenever the status changes; the payload is a `PanelState`. */
export const PANEL_CHANGED = 'ld.changed';

/** The plugin's secret (`secrets:own`) that holds the gateway's bearer token. */
export const GATEWAY_TOKEN_SECRET = 'gatewayToken';
/**
 * Plugin policy, not the gateway's rule for every bind: a bearer token has 16 to 4096 visible
 * ASCII characters. The gateway asks at least 16 for a non-loopback bind; the plugin asks it always.
 */
export const TOKEN_MIN_CHARS = 16;
export const TOKEN_MAX_CHARS = 4096;
/** Where the bearer token comes from: Orca's secret store, the worker's environment, or nowhere. */
export type TokenSource = 'secret' | 'env' | 'none';
/** `secrets.protection`: `unknown` when Orca did not say. */
export type TokenStorage = 'os-keyring' | 'unavailable' | 'unknown';

/** Where the bearer token comes from; never the value. */
export interface TokenState {
  readonly source: TokenSource;
  readonly storage: TokenStorage;
  /** False when no token is set, or the URL is plain http to another host so it is not sent. */
  readonly sent: boolean;
}

/** A value fit for an `authorization` header: visible ASCII, no spaces, 16 to 4096 characters. */
export function isTokenValue(x: unknown): x is string {
  return (
    typeof x === 'string' &&
    x.length >= TOKEN_MIN_CHARS &&
    x.length <= TOKEN_MAX_CHARS &&
    /^[\x21-\x7E]+$/.test(x)
  );
}

/** The policies the panel can change; the only values that become a path segment. */
export const DECISION_POLICIES = ['command-risk', 'routing', 'turn-outcome'] as const;
export type DecisionPolicy = (typeof DECISION_POLICIES)[number];

function isDecisionPolicy(x: unknown): x is DecisionPolicy {
  return DECISION_POLICIES.some((policy) => policy === x);
}

/** The policies that have variants the panel can choose between. */
export type VariantPolicy = 'command-risk' | 'routing';

/** One variant of a decision: a policy id and what it decides. */
export interface VariantInfo {
  readonly id: string;
  readonly description: string;
}

/** One decision the Decisions tab shows. */
export interface DecisionInfo {
  readonly id: DecisionPolicy;
  readonly mode: PolicyMode | 'unknown';
  /** The variant answering now; absent when the gateway lists none. */
  readonly variant?: string;
  /** Empty when the gateway lists no variants, or this policy has none. */
  readonly variants: readonly VariantInfo[];
  /** The model of its own this decision runs; null when it uses the default model. */
  readonly selection: {
    readonly engine: string;
    readonly model: string;
  } | null;
  /** `default`, `active`, `unavailable` or `off`; absent when the gateway lists none. */
  readonly selectionStatus?: string;
  /** Why its own model is not answering. */
  readonly selectionReason?: string;
}

export type ControlState = 'ok' | 'no-token' | 'remote';

export interface PanelState {
  readonly health: Health;
  readonly mode: GateMode;
  readonly askAction: AskAction;
  readonly gatewayMode: PolicyMode | 'unknown';
  /** The gateway's `routing` mode: act applies routes to launches, shadow only records them. */
  readonly routingMode: PolicyMode | 'unknown';
  /** The gateway's `turn-outcome` mode: act shows notifications, shadow only records decisions. */
  readonly turnOutcomeMode: PolicyMode | 'unknown';
  /** Every decision in `DECISION_POLICIES`, in that order. */
  readonly decisions: readonly DecisionInfo[];
  readonly url: string;
  readonly transport: 'socket' | 'tcp';
  readonly control: ControlState;
  readonly token: TokenState;
  readonly gateway?: GatewayHealth;
  /** The command that runs the local-decider CLI, or the install hint when none is found. */
  readonly cli: CliView;
  readonly lastDecision?: string;
  /** What routing did with the last agent launch. */
  readonly lastRoute?: string;
  readonly launch?: string;
  /** Launched Claude Code agents from which no agent status arrived (their hooks are hidden). */
  readonly hooksMissing?: number;
  readonly settings: {
    readonly timeoutMs: number;
    readonly autoStart: boolean;
    readonly autoInstall: boolean;
    readonly preloadModel: boolean;
    readonly routing: RoutingSetting;
    readonly turnOutcome: TurnOutcomeSetting;
    readonly statusBar: StatusBarDisplay;
    /** The Gateway URL as saved: empty for the local gateway. */
    readonly gatewayUrl: string;
  };
}

/** One policy's row of `GET /v1/stats`, cut down to what the panel shows. */
export interface PolicyStats {
  readonly decisions: number;
  readonly enforced: number;
  readonly actions: Readonly<Record<string, number>>;
  readonly errors: number;
  /** Decisions the gateway turned away because it was busy; 0 when the gateway does not say. */
  readonly busy: number;
  readonly p50Ms?: number;
  readonly p95Ms?: number;
  /** Routing: net dollars saved by enforced moves, when the gateway prices them. */
  readonly savedUsd?: number;
  /** Routing: net dollars shadow decisions would have saved, when the gateway prices them. */
  readonly potentialUsd?: number;
}

/** `ld.stats`: the 7-day row of each decision; null when the gateway has none. */
export interface StatsBundle {
  readonly commandRisk: PolicyStats | null;
  readonly routing: PolicyStats | null;
  readonly turnOutcome: PolicyStats | null;
}

/** The `command-risk` stats of the recent window, as the quick panel shows them. */
export interface RecentStats {
  readonly stats: PolicyStats;
  readonly window: 'last-24h' | 'since-yesterday';
  readonly fetchedAt: number;
}

export interface RecentInput {
  readonly force?: boolean;
}

export interface ActionResult {
  readonly ok: boolean;
  readonly message: string;
}

export interface PolicyModeInput {
  readonly policy: DecisionPolicy;
  readonly mode: PolicyMode;
}

/** `ld.policy-model` input: a catalog model for one decision, or null for the default model. */
export interface PolicyModelInput {
  readonly policy: DecisionPolicy;
  readonly model: { readonly engine: string; readonly model: string } | null;
}

export interface VariantInput {
  readonly policy: VariantPolicy;
  readonly variant: string;
}

/** The gateway's models, engines and downloads, as `GET /v1/engines` reports them. */
export type ModelsView = EngineSummary;

/** The gateway's benchmark job and results, as `GET /v1/benchmark` reports them. */
export type BenchmarkView = BenchmarkSummary;

/** `ld.benchmark-run` input: start a benchmark of the installed models, or cancel the running one. */
export interface BenchmarkRunInput {
  readonly action: 'start' | 'cancel';
}

/** One Orca routing preset: its Claude Code and Codex models and effort. */
export interface PresetRow {
  readonly preset: string;
  readonly claude?: string;
  readonly codex?: string;
  readonly thinking?: string;
  /** False when the preset has more than one model for an agent, which the panel would drop. */
  readonly editable: boolean;
}

/** The presets `routing.presets.orca` maps, with the active routing variant's routes. */
export interface PresetsView {
  readonly presets: readonly PresetRow[];
}

/** `ld.preset` input: one Orca preset's models and effort; empty models and effort remove it. */
export type PresetInput = OrcaPresetInput;

/** The `ld.preset` answer: the notice, and the presets as they are now when they could be read. */
export interface PresetResult extends ActionResult {
  readonly presets?: readonly PresetRow[];
}

/** `ld.models` input: `force` skips the worker's short cache. */
export interface ModelsInput {
  readonly force?: boolean;
}

/** An `ld.models` answer when the view cannot be read: why, in words for the panel. */
export interface Unavailable {
  readonly unavailable: string;
}

/** `ld.default-model` input: one catalog model, or `{auto: true}` for automatic selection. */
export type DefaultModelInput =
  | { readonly auto: true }
  | { readonly engine: string; readonly model: string; readonly device?: string };

/** `ld.lifecycle` input: minutes of idleness before the model unloads, or null to keep it loaded. */
export interface LifecycleInput {
  readonly minutes: number | null;
}

/** `ld.model-file` input: download or remove one catalog model; the worker checks the catalog. */
export interface ModelFileInput {
  readonly action: 'download' | 'remove';
  readonly engine: string;
  readonly model: string;
}

/**
 * `ld.engine`: load or unload the model, upgrade the managed engine (`outdated-engine`), or apply
 * one of the fixes `/health` offers (`engineActions`, `POST /v1/engine/fix`).
 */
export type EngineInput =
  | { readonly action: 'load' | 'unload' | 'upgrade' }
  | { readonly action: 'fix'; readonly id: string };

/** `ld.doctor`: what `GET /v1/doctor` found, or why there is no report. */
export type DoctorAnswer = { readonly report: DoctorReport } | Unavailable;

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

export function isPolicyModeInput(x: unknown): x is PolicyModeInput {
  return (
    isRecord(x) &&
    isDecisionPolicy(x['policy']) &&
    (x['mode'] === 'off' || x['mode'] === 'shadow' || x['mode'] === 'act')
  );
}

/** A decision and exactly an engine and a model id, or null; the worker checks the catalog. */
export function isPolicyModelInput(x: unknown): x is PolicyModelInput {
  if (!isRecord(x) || Object.keys(x).length !== 2 || !isDecisionPolicy(x['policy'])) return false;
  const model = x['model'];
  if (model === null) return true;
  return (
    isRecord(model) &&
    Object.keys(model).length === 2 &&
    isModelText(model['engine']) &&
    isModelText(model['model'])
  );
}

const PRESET_FIELD_MAX = 300;

/** Exactly a preset, two model texts and an effort; core's `orcaPresetBody` checks their content. */
export function isPresetInput(x: unknown): x is PresetInput {
  return (
    isRecord(x) &&
    Object.keys(x).length === 4 &&
    ['preset', 'claude', 'codex', 'thinking'].every((key) => {
      const value = x[key];
      return typeof value === 'string' && value.length <= PRESET_FIELD_MAX;
    })
  );
}

const VARIANT_ID = /^[a-z][a-z0-9_-]{0,63}$/;

export function isVariantInput(x: unknown): x is VariantInput {
  return (
    isRecord(x) &&
    (x['policy'] === 'command-risk' || x['policy'] === 'routing') &&
    typeof x['variant'] === 'string' &&
    VARIANT_ID.test(x['variant'])
  );
}

/** An `engineActions` id: `restart-engine`, `set-device:mps`, `remove-extra-arg:--no-batch-tune`. */
const FIX_ID = /^[a-z][a-z0-9-]*(:[A-Za-z0-9._-]{1,60})?$/;

export function isEngineInput(x: unknown): x is EngineInput {
  const action = isRecord(x) ? x['action'] : undefined;
  if (action === 'fix') {
    const id = (x as Record<string, unknown>)['id'];
    return typeof id === 'string' && id.length <= 100 && FIX_ID.test(id);
  }
  return action === 'load' || action === 'unload' || action === 'upgrade';
}

/** An `ld.doctor` answer: a report (findings, log, actions arrays) or an `unavailable` text. */
export function isDoctorAnswer(x: unknown): x is DoctorAnswer {
  if (!isRecord(x)) return false;
  if (typeof x['unavailable'] === 'string') return true;
  const report = x['report'];
  return (
    isRecord(report) &&
    Array.isArray(report['findings']) &&
    Array.isArray(report['log']) &&
    Array.isArray(report['actions'])
  );
}

const MODEL_TEXT_MAX = 300;

function isModelText(x: unknown): x is string {
  return typeof x === 'string' && x.length > 0 && x.length <= MODEL_TEXT_MAX;
}

/** `{auto: true}`, or an engine and a model id, with a device at most; the worker checks them against the catalog. */
export function isDefaultModelInput(x: unknown): x is DefaultModelInput {
  if (!isRecord(x)) return false;
  const keys = Object.keys(x);
  if (keys.length === 1 && x['auto'] === true) return true;
  const device = x['device'];
  const hasDevice = keys.length === 3 && isModelText(device);
  return (keys.length === 2 || hasDevice) && isModelText(x['engine']) && isModelText(x['model']);
}

/** `{minutes}` with null or an integer from 1 to 1440, the range the gateway accepts. */
export function isLifecycleInput(x: unknown): x is LifecycleInput {
  if (!isRecord(x) || Object.keys(x).length !== 1) return false;
  const minutes = x['minutes'];
  return (
    minutes === null ||
    (typeof minutes === 'number' && Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440)
  );
}

/** Exactly an action, an engine and a model id. */
export function isModelFileInput(x: unknown): x is ModelFileInput {
  return (
    isRecord(x) &&
    Object.keys(x).length === 3 &&
    (x['action'] === 'download' || x['action'] === 'remove') &&
    isModelText(x['engine']) &&
    isModelText(x['model'])
  );
}

/** Exactly an action. */
export function isBenchmarkRunInput(x: unknown): x is BenchmarkRunInput {
  return (
    isRecord(x) &&
    Object.keys(x).length === 1 &&
    (x['action'] === 'start' || x['action'] === 'cancel')
  );
}

/** `ld.models` takes nothing, or `{force}`; anything else is refused. */
export function isModelsInput(x: unknown): x is ModelsInput | null | undefined {
  return isRecentInput(x);
}

/** `ld.install-young` takes nothing: no input, or an empty object. */
export function isInstallYoungInput(x: unknown): x is null | undefined | Record<string, never> {
  return x === undefined || x === null || (isRecord(x) && Object.keys(x).length === 0);
}

/** Orca hands a request with no input to the handler as `null` or `undefined`. */
export function isRecentInput(x: unknown): x is RecentInput | null | undefined {
  if (x === undefined || x === null) return true;
  if (!isRecord(x)) return false;
  const keys = Object.keys(x);
  return keys.length === 0 || (keys.length === 1 && typeof x['force'] === 'boolean');
}

/** A `ld.recent` answer the panel can draw; anything else (such as a rejection) is not. */
export function isRecentStats(x: unknown): x is RecentStats {
  return (
    isRecord(x) &&
    isRecord(x['stats']) &&
    typeof x['stats']['decisions'] === 'number' &&
    isRecord(x['stats']['actions']) &&
    (x['window'] === 'last-24h' || x['window'] === 'since-yesterday')
  );
}
