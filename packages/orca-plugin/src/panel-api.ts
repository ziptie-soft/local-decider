/**
 * The worker's side of the panel: `orca.panels.handle` for every request the panel makes. Each
 * handler validates its input, calls a `Runtime`-style method and returns plain JSON. The panel
 * never sees a token value and never reaches the gateway itself; `ld.token` ignores its input.
 */
import type { Disposable, OrcaWorker } from './orca-types.ts';
import {
  isDefaultModelInput,
  isEngineInput,
  isLifecycleInput,
  isBenchmarkRunInput,
  isModelFileInput,
  isModelsInput,
  isPolicyModelInput,
  isPresetInput,
  isRecentInput,
  isInstallYoungInput,
  isPolicyModeInput,
  isVariantInput,
  PANEL_REQUESTS,
  type ActionResult,
  type DecisionPolicy,
  type PolicyStats,
  type StatsBundle,
  type BenchmarkRunInput,
  type BenchmarkView,
  type DefaultModelInput,
  type DoctorAnswer,
  type EngineInput,
  type LifecycleInput,
  type ModelFileInput,
  type ModelsView,
  type PolicyModelInput,
  type Unavailable,
  type PanelState,
  type PresetInput,
  type PresetResult,
  type PresetsView,
  type PolicyModeInput,
  type RecentStats,
  type VariantInput,
} from './panel-protocol.ts';

/** What the panel API needs from the worker. */
export interface PanelRuntime {
  panelState(): PanelState;
  refresh(): Promise<PanelState>;
  /** Re-read the stored bearer token; takes no input. */
  token(): Promise<PanelState>;
  start(): Promise<PanelState>;
  /** Install the pinned gateway release even when it is younger than 72 hours. */
  installYoung(): Promise<ActionResult>;
  applyMode(input: PolicyModeInput): Promise<ActionResult>;
  applyVariant(input: VariantInput): Promise<ActionResult>;
  loadEngine(input: EngineInput): Promise<ActionResult>;
  models(force: boolean): Promise<ModelsView | Unavailable>;
  presets(): Promise<PresetsView | Unavailable>;
  applyPreset(input: PresetInput): Promise<PresetResult>;
  applyDefaultModel(input: DefaultModelInput): Promise<ActionResult>;
  applyPolicyModel(input: PolicyModelInput): Promise<ActionResult>;
  applyLifecycle(input: LifecycleInput): Promise<ActionResult>;
  applyModelFile(input: ModelFileInput): Promise<ActionResult>;
  benchmark(): Promise<BenchmarkView | Unavailable>;
  applyBenchmarkRun(input: BenchmarkRunInput): Promise<ActionResult>;
  stats(): Promise<StatsBundle | null>;
  recent(force: boolean): Promise<RecentStats | null>;
  /** `GET /v1/doctor`; takes no input. */
  doctor(): Promise<DoctorAnswer>;
}

const REJECTED: ActionResult = { ok: false, message: 'invalid request' };

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function counts(v: unknown): Record<string, number> {
  if (typeof v !== 'object' || v === null) return {};
  const pairs = Object.entries(v).filter(([, n]) => num(n) !== undefined);
  return Object.fromEntries(pairs) as Record<string, number>;
}

function isRowOf(policy: DecisionPolicy): (row: unknown) => row is Record<string, unknown> {
  return (row: unknown): row is Record<string, unknown> =>
    typeof row === 'object' && row !== null && (row as { policy?: unknown }).policy === policy;
}

function usd(row: Record<string, unknown>, key: 'realized' | 'potential'): number | undefined {
  const savings = row['savings'];
  if (typeof savings !== 'object' || savings === null) return undefined;
  const totals = (savings as Record<string, unknown>)[key];
  if (typeof totals !== 'object' || totals === null) return undefined;
  const saved = (totals as { savedUsd?: unknown }).savedUsd;
  return typeof saved === 'number' && Number.isFinite(saved) ? saved : undefined;
}

/** One policy's row of `/v1/stats`, or null when it is missing or malformed. */
export function statsRow(
  rows: readonly unknown[] | null,
  policy: DecisionPolicy = 'command-risk',
): PolicyStats | null {
  const row = rows?.find(isRowOf(policy));
  if (row === undefined) return null;
  const decisions = num(row['decisions']);
  if (decisions === undefined) return null;
  const p50 = num(row['latencyP50Ms']);
  const p95 = num(row['latencyP95Ms']);
  const saved = usd(row, 'realized');
  const potential = usd(row, 'potential');
  return {
    decisions,
    enforced: num(row['enforced']) ?? 0,
    actions: counts(row['actions']),
    errors: num(row['errors']) ?? 0,
    busy: num(row['busy']) ?? 0,
    ...(p50 === undefined ? {} : { p50Ms: p50 }),
    ...(p95 === undefined ? {} : { p95Ms: p95 }),
    ...(saved === undefined ? {} : { savedUsd: saved }),
    ...(potential === undefined ? {} : { potentialUsd: potential }),
  };
}

/** Register the panel's handlers; the caller disposes them with the worker. */
export function registerPanelApi(orca: OrcaWorker, rt: PanelRuntime): Disposable[] {
  const panels = orca.panels;
  if (panels === undefined) return [];
  return [
    panels.handle(PANEL_REQUESTS.state, () => rt.panelState()),
    panels.handle(PANEL_REQUESTS.refresh, () => rt.refresh()),
    panels.handle(PANEL_REQUESTS.start, () => rt.start()),
    panels.handle(PANEL_REQUESTS.installYoung, (input) =>
      isInstallYoungInput(input) ? rt.installYoung() : REJECTED,
    ),
    panels.handle(PANEL_REQUESTS.policyMode, (input) =>
      isPolicyModeInput(input) ? rt.applyMode(input) : REJECTED,
    ),
    panels.handle(PANEL_REQUESTS.variant, (input) =>
      isVariantInput(input) ? rt.applyVariant(input) : REJECTED,
    ),
    panels.handle(PANEL_REQUESTS.engine, (input) =>
      isEngineInput(input) ? rt.loadEngine(input) : REJECTED,
    ),
    panels.handle(PANEL_REQUESTS.models, (input) =>
      isModelsInput(input) ? rt.models(input?.force ?? false) : REJECTED,
    ),
    panels.handle(PANEL_REQUESTS.presets, () => rt.presets()),
    panels.handle(PANEL_REQUESTS.preset, (input) =>
      isPresetInput(input) ? rt.applyPreset(input) : REJECTED,
    ),
    panels.handle(PANEL_REQUESTS.defaultModel, (input) =>
      isDefaultModelInput(input) ? rt.applyDefaultModel(input) : REJECTED,
    ),
    panels.handle(PANEL_REQUESTS.lifecycle, (input) =>
      isLifecycleInput(input) ? rt.applyLifecycle(input) : REJECTED,
    ),
    panels.handle(PANEL_REQUESTS.modelFile, (input) =>
      isModelFileInput(input) ? rt.applyModelFile(input) : REJECTED,
    ),
    panels.handle(PANEL_REQUESTS.benchmark, () => rt.benchmark()),
    panels.handle(PANEL_REQUESTS.benchmarkRun, (input) =>
      isBenchmarkRunInput(input) ? rt.applyBenchmarkRun(input) : REJECTED,
    ),
    panels.handle(PANEL_REQUESTS.policyModel, (input) =>
      isPolicyModelInput(input) ? rt.applyPolicyModel(input) : REJECTED,
    ),
    panels.handle(PANEL_REQUESTS.stats, () => rt.stats()),
    panels.handle(PANEL_REQUESTS.recent, (input) =>
      isRecentInput(input) ? rt.recent(input?.force ?? false) : REJECTED,
    ),
    panels.handle(PANEL_REQUESTS.token, () => rt.token()),
    panels.handle(PANEL_REQUESTS.doctor, () => rt.doctor()),
  ];
}
