/**
 * Orca worker entry (`orca-plugin.json` `main`). It guards Claude Code tool calls made in Orca
 * terminals through the `agent.tool.before` hook, shows the gateway's state in the status bar and
 * offers two commands. The model never runs here: decisions come from the local-decider gateway,
 * and every failure lets the call through to Orca's and Claude Code's own prompts.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createAgentTerminals, type AgentTerminals } from './agent-terminals.ts';
import { cliView, gatewayCliPaths, type CliView, type GatewayCliPaths } from './cli-command.ts';
import { parseBenchmarkSummary } from './core/benchmark-summary.ts';
import { parseEngineSummary } from './core/engine-summary.ts';
import { modeOf, type PolicyRow } from './core/policy-list.ts';
import { orcaPresetBody } from './core/routing-presets.ts';
import { doctorText, NO_DOCTOR } from './doctor.ts';
import { createGate, type Gate } from './gate.ts';
import { readGatewayToken, tokenFromEnv, type GatewayToken } from './gateway-token.ts';
import {
  createGatewayClient,
  type DecideReply,
  type Decision,
  type GatewayClient,
  type GatewayHealth,
  type PolicyMode,
  type Rejected,
} from './gateway.ts';
import { createHookWatch, type HookWatch } from './hook-watch.ts';
import { hostCalls } from './host-calls.ts';
import { routableAgent } from './launch-command.ts';
import { findGatewayCli, launchGateway, type LaunchResult } from './launcher/launch.ts';
import { gatewaySocketPathForEnv } from './launcher/socket-path.ts';
import type {
  Disposable,
  LaunchBeforeEvent,
  LaunchBeforeResult,
  OrcaWorker,
  TerminalSendEvent,
} from './orca-types.ts';
import { registerPanelApi, statsRow } from './panel-api.ts';
import {
  DECISION_POLICIES,
  PANEL_CHANGED,
  type DecisionInfo,
  type ActionResult,
  type PolicyStats,
  type StatsBundle,
  type DefaultModelInput,
  type DoctorAnswer,
  type EngineInput,
  type LifecycleInput,
  type BenchmarkRunInput,
  type BenchmarkView,
  type ModelFileInput,
  type ModelsView,
  type PresetInput,
  type PresetResult,
  type PresetsView,
  type Unavailable,
  type PanelState,
  type PolicyModelInput,
  type RecentStats,
  type PolicyModeInput,
  type VariantInput,
  type TokenState,
} from './panel-protocol.ts';
import { controlReason } from './panel/model.ts';
import { NOT_SWITCHABLE_NOTE } from './panel/models-model.ts';
import { presetRows } from './presets.ts';
import { createRouter, ROUTING_POLICY, type Router } from './routing.ts';
import { createSendGuard, type SendGuard } from './send-guard.ts';
import { DEFAULT_SETTINGS, parseSettings, type Settings } from './settings.ts';
import {
  atLeast,
  ORCA_GATEWAY_MIN,
  pollHealth,
  replyHealth,
  statusParams,
  statusNotification,
  statusReport,
  type Health,
  type StatusState,
} from './status.ts';
import { createTurnWatcher, TURN_POLICY, type TurnWatcher } from './turn-outcome.ts';
import { createWorkspacePaths, type HostCall } from './workspaces.ts';
import { withWrapperEnv } from './wrapper-env.ts';

export const STATUS_ITEM = 'status';
export const STATUS_COMMAND = 'local-decider.status';
export const START_COMMAND = 'local-decider.start-gateway';
export const ACT_COMMAND = 'local-decider.command-risk-act';
export const SHADOW_COMMAND = 'local-decider.command-risk-shadow';
export const DOCTOR_COMMAND = 'local-decider.doctor';
const HEALTH_TIMEOUT_MS = 1500;
const POLICY = 'command-risk';
const CONTROL_TIMEOUT_MS = 5000;
/** A decision's own model may have to load before the gateway answers. */
const SELECTION_TIMEOUT_MS = 30_000;
const STATS_DAYS = 7;
/** How long the press message waits for the 24-hour counts. */
const STATUS_RECENT_MS = 1500;
/** `ld.recent`: how long a fetched window is reused, and the least time between gateway calls. */
const RECENT_TTL_MS = 60_000;
const EMPTY_STATS: PolicyStats = {
  decisions: 0,
  enforced: 0,
  actions: {},
  errors: 0,
  busy: 0,
};
const RECENT_MIN_GAP_MS = 5_000;
/** `ld.models`: how long a read of `GET /v1/engines` is reused, and while a download runs. */
const MODELS_TTL_MS = 10_000;
const MODELS_DOWNLOAD_TTL_MS = 2_000;
const MODELS_TIMEOUT_MS = 3_000;
const DOWNLOAD_START_TIMEOUT_MS = 10_000;
const REMOVE_TIMEOUT_MS = 90_000;
const BENCHMARK_TIMEOUT_MS = 10_000;
const AUTO_NOTICE =
  'Automatic selection is on: the gateway picks the best model for this computer.';
/** The idle minutes sent with `eager` when the gateway reports none. */
const DEFAULT_IDLE_MINUTES = 15;
/** The first gateway whose `/v1/stats` takes `hours` for a rolling window. */
const HOURS_SINCE = '3.6.0';

/** At most one `ld.changed` post per interval; Orca allows 200 per 10 s. */
const PANEL_POST_MS = 250;
const POLL_MS = 60_000;
const RECENT_EVERY_TICKS = 5;
const GUIDE_URL =
  'https://github.com/ziptie-soft/local-decider/blob/master/packages/orca-plugin/README.md';
/** Used when `package.json` cannot be read; release-please keeps the file current. */
const FALLBACK_GATEWAY = ORCA_GATEWAY_MIN;

export interface WorkerOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  /** Resolves after `ms`, for the end-of-turn wait; defaults to a timer. */
  readonly delay?: (ms: number) => Promise<void>;
  /** Runs `fn` after `ms`; returns a cancel function. Defaults to an unref'd `setTimeout`. */
  readonly after?: (fn: () => void, ms: number) => () => void;
  readonly launch?: typeof launchGateway;
  /** Finds the gateway CLI; defaults to the launcher's finder. */
  readonly findCli?: typeof findGatewayCli;
  /** The plugin folder; defaults to the folder above `src/`. */
  readonly root?: string;
}

function readJson(path: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function versions(root: string): { plugin: string; gateway: string } {
  const plugin = readJson(join(root, 'orca-plugin.json'))['version'];
  const pinned = (
    readJson(join(root, 'package.json'))['localDecider'] as {
      gateway?: unknown;
    }
  )?.gateway;
  return {
    plugin: typeof plugin === 'string' ? plugin : '0.0.0',
    gateway: typeof pinned === 'string' ? pinned : FALLBACK_GATEWAY,
  };
}

function replyLabel(reply: Decision | Rejected): string {
  return 'rejected' in reply
    ? `rejected by the gateway (HTTP ${reply.rejected})`
    : `${reply.action} (${reply.decisionId})`;
}

function defaultAfter(fn: () => void, ms: number): () => void {
  const handle = setTimeout(fn, ms);
  handle.unref();
  return () => clearTimeout(handle);
}

/** `rt.recent()`, or null when it takes longer than the press message waits. */
function recentWithin(
  rt: Runtime,
  after: (fn: () => void, ms: number) => () => void,
): Promise<RecentStats | null> {
  return new Promise((resolve) => {
    const cancel = after(() => resolve(null), STATUS_RECENT_MS);
    rt.recent().then(
      (recent) => {
        cancel();
        resolve(recent);
      },
      () => {
        cancel();
        resolve(null);
      },
    );
  });
}

/**
 * The launcher's environment: a fresh copy of the worker's, without the gateway's bearer token
 * (the launcher hands its env to the `gateway ensure` child), and with
 * `LOCAL_DECIDER_AUTOINSTALL=1` only when Install the gateway is on. Never changes `env`.
 */
export function launcherEnv(env: NodeJS.ProcessEnv, settings: Settings): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  delete copy['LOCAL_DECIDER_TOKEN'];
  delete copy['LOCAL_DECIDER_AUTOINSTALL'];
  if (settings.autoInstall) copy['LOCAL_DECIDER_AUTOINSTALL'] = '1';
  return copy;
}

/** The worker's state: settings, gateway client, gate and what the status bar shows. */
class Runtime {
  settings: Settings = DEFAULT_SETTINGS;
  health: Health = 'unknown';
  /** The rows of the last `GET /v1/policies`; empty when it failed or the gateway is down. */
  policies: readonly PolicyRow[] = [];
  gatewayMode: PolicyMode | 'unknown' = 'unknown';
  routingMode: PolicyMode | 'unknown' = 'unknown';
  turnOutcomeMode: PolicyMode | 'unknown' = 'unknown';
  lastRoute: string | undefined;
  gateway: GatewayHealth | undefined;
  lastDecision: string | undefined;
  launch: string | undefined;
  youngInstalling = false;
  lastPostAt = Number.NEGATIVE_INFINITY;
  lastStatusKey: string | undefined;
  pollTicks = 0;
  recentCache: RecentStats | undefined;
  recentCalledAt = Number.NEGATIVE_INFINITY;
  recentFlight: Promise<RecentStats | null> | undefined;
  /** The CLI the local gateway reported, once asked; `undefined` until a `GET /v1/config` answered. */
  gatewayCli: GatewayCliPaths | null | undefined;
  /** The gateway version that returned a decision, so a dev build that reports an old one isn't `outdated`. */
  orcaAccepted: string | undefined;
  modelsCache: { readonly view: ModelsView; readonly at: number } | undefined;
  postTimer: (() => void) | undefined;
  disposed = false;
  client: GatewayClient;
  /** The bearer token and where it came from; only `makeClient` reads `.value`. */
  token: GatewayToken;
  readonly gate: Gate;
  readonly sendGuard: SendGuard;
  /** Terminals an agent runs in, from `agent.status.changed`, confirmed by `agents.list`. */
  readonly agentTerminals: AgentTerminals;
  readonly router: Router;
  readonly hookWatch: HookWatch;
  readonly turns: TurnWatcher;
  readonly orca: OrcaWorker;
  readonly options: WorkerOptions;
  readonly version: { plugin: string; gateway: string };
  readonly env: NodeJS.ProcessEnv;
  readonly call: HostCall;

  constructor(orca: OrcaWorker, options: WorkerOptions) {
    this.orca = orca;
    this.options = options;
    this.env = options.env ?? process.env;
    this.call = hostCalls(orca);
    this.token = tokenFromEnv(this.env);
    this.version = versions(options.root ?? join(import.meta.dirname, '..'));
    this.client = this.makeClient();
    const workspaces = createWorkspacePaths(this.call);
    this.gate = createGate({
      settings: () => this.settings,
      gateway: () => this.client,
      cwdFor: (id, ms) => workspaces.cwdFor(id, ms),
      now: options.now ?? Date.now,
      onReply: (reply) => this.onReply(reply),
    });
    this.agentTerminals = createAgentTerminals(this.call);
    this.sendGuard = createSendGuard({
      settings: () => this.settings,
      isAgentTerminal: (id) => this.agentTerminals.isAgent(id),
    });
    this.router = createRouter({
      settings: () => this.settings,
      gateway: () => this.client,
      cwdFor: (id, ms) => workspaces.cwdFor(id, ms),
      routingMode: () => (this.health === 'offline' ? 'off' : this.routingMode),
      now: options.now ?? Date.now,
      onRoute: (note) => this.onRoute(note),
      onReply: (reply) => this.onReply(reply),
    });
    this.hookWatch = createHookWatch({
      after: options.after ?? defaultAfter,
      log: (message) => this.orca.log(message),
      onChange: () => this.postPanel(),
    });
    this.turns = createTurnWatcher({
      settings: () => this.settings,
      gateway: () => this.client,
      cwdFor: (id, ms) => workspaces.cwdFor(id, ms),
      call: this.call,
      now: options.now ?? Date.now,
      ...(options.delay === undefined ? {} : { delay: options.delay }),
      onOutcome: (note) => this.orca.log(`local-decider: ${note}`),
    });
  }

  /** `agent.launch.before`: launch with the routed command, or unchanged. */
  async onLaunch(
    event: LaunchBeforeEvent,
    next: (event?: LaunchBeforeEvent) => LaunchBeforeResult,
  ): Promise<LaunchBeforeResult> {
    const command = await this.router.route(event);
    const env = this.launchEnv(event);
    if (command === undefined && env === undefined) return undefined;
    return next({
      ...event,
      ...(command === undefined ? {} : { command }),
      ...(env === undefined ? {} : { env }),
    });
  }

  /**
   * The launch `env` with the PTY-wrapper switches added, or `undefined` for no change: Mode
   * `off`, nothing to add, or any error. Also starts waiting for a Claude Code agent's hooks.
   */
  launchEnv(event: LaunchBeforeEvent): Record<string, string> | undefined {
    if (this.settings.mode === 'off') return undefined;
    try {
      if (typeof event.terminalId === 'string' && routableAgent(event.agent) === 'claude') {
        this.hookWatch.launched(event.terminalId);
      }
      return withWrapperEnv(event.env);
    } catch {
      return undefined;
    }
  }

  /** `terminal.send`: refuse a risky shell command typed into a terminal; log only the reason. */
  async onTerminalSend(event: TerminalSendEvent): Promise<{ readonly deny: string } | undefined> {
    const result = await this.sendGuard.check(event);
    if (result !== undefined) {
      this.orca.log(`local-decider: refused a terminal send: ${result.deny}`);
    }
    return result;
  }

  onRoute(note: string): void {
    this.lastRoute = note;
    this.orca.log(`local-decider: routing ${note}`);
    this.postPanel();
  }

  makeClient(): GatewayClient {
    return createGatewayClient({
      url: this.settings.url,
      defaultEndpoint: this.settings.defaultEndpoint,
      clientId: `orca/${this.version.plugin}`,
      env: this.env,
      token: this.token.value,
      ...(this.options.fetch === undefined ? {} : { fetch: this.options.fetch }),
    });
  }

  state(): StatusState {
    return {
      mode: this.settings.mode,
      health: this.health,
      gatewayMode: this.health === 'offline' ? 'unknown' : this.gatewayMode,
      gateway: this.gateway,
      url: this.settings.url,
      lastDecision: this.lastDecision,
      launch: this.launch,
      ...(this.health === 'outdated' && this.client.control() !== 'remote'
        ? { cli: this.cliView() }
        : {}),
    };
  }

  /** Never awaited by the hook: the decision is already made. */
  onReply(reply: DecideReply): void {
    if (reply !== null) this.lastDecision = replyLabel(reply);
    if (reply !== null && !('rejected' in reply)) this.orcaAccepted = this.gateway?.version;
    const health = replyHealth(reply, this.health);
    if (health !== this.health) {
      this.health = health;
      this.showStatus();
    }
  }

  private decisions(): DecisionInfo[] {
    return DECISION_POLICIES.map((id) => {
      const row = this.policies.find((r) => r.id === id);
      const variants = (row?.variants ?? []).map((v) => ({
        id: v,
        description: this.policies.find((r) => r.id === v)?.description ?? '',
      }));
      return {
        id,
        mode: this.health === 'offline' ? 'unknown' : modeOf(this.policies, id),
        ...(row?.variant === undefined ? {} : { variant: row.variant }),
        variants: this.health === 'offline' ? [] : variants,
        selection: this.health === 'offline' ? null : (row?.selection ?? null),
        ...(row?.selectionStatus === undefined ? {} : { selectionStatus: row.selectionStatus }),
        ...(row?.selectionReason === undefined ? {} : { selectionReason: row.selectionReason }),
      };
    });
  }

  /** What the panel shows. Never holds a token value: only whether control calls can go out. */
  panelState(): PanelState {
    const { gateway, lastDecision, lastRoute, launch } = this;
    const silent = this.hookWatch.silent();
    const socket = this.settings.defaultEndpoint && gatewaySocketPathForEnv(this.env) !== null;
    return {
      health: this.health,
      mode: this.settings.mode,
      askAction: this.settings.askAction,
      gatewayMode: this.health === 'offline' ? 'unknown' : this.gatewayMode,
      routingMode: this.health === 'offline' ? 'unknown' : this.routingMode,
      turnOutcomeMode: this.health === 'offline' ? 'unknown' : this.turnOutcomeMode,
      decisions: this.decisions(),
      url: this.settings.url,
      transport: socket ? 'socket' : 'tcp',
      control: this.client.control(),
      token: this.tokenState(),
      cli: this.cliView(),
      ...(gateway === undefined ? {} : { gateway }),
      ...(lastDecision === undefined ? {} : { lastDecision }),
      ...(lastRoute === undefined ? {} : { lastRoute }),
      ...(launch === undefined ? {} : { launch }),
      ...(silent === 0 ? {} : { hooksMissing: silent }),
      settings: {
        timeoutMs: this.settings.timeoutMs,
        autoStart: this.settings.autoStart,
        autoInstall: this.settings.autoInstall,
        preloadModel: this.settings.preloadModel,
        routing: this.settings.routing,
        turnOutcome: this.settings.turnOutcome,
        statusBar: this.settings.statusBar,
        gatewayUrl: this.settings.defaultEndpoint ? '' : this.settings.url,
      },
    };
  }

  /**
   * The CLI command to print: the local gateway's own, else the one the launcher finds. While
   * `outdated`, never the stale gateway's own CLI: it would restart the same old release.
   */
  cliView(): CliView {
    const find = this.options.findCli ?? findGatewayCli;
    return cliView({
      gateway: this.health === 'outdated' ? null : (this.gatewayCli ?? null),
      found: find(this.env, this.version.gateway),
      version: this.version.gateway,
    });
  }

  /** Ask a reachable local gateway for its CLI, once per settings load. */
  async probeCli(): Promise<void> {
    if (this.gatewayCli !== undefined || this.client.control() !== 'ok') return;
    const reply = await this.client.controlGet('/v1/config', MODELS_TIMEOUT_MS);
    if (reply.ok) this.gatewayCli = gatewayCliPaths(reply.body);
  }

  async refresh(): Promise<PanelState> {
    await this.checkHealth();
    return this.panelState();
  }

  /** Where the bearer token comes from, for the panel; never its value. */
  tokenState(): TokenState {
    return { source: this.token.source, storage: this.token.storage, sent: this.client.bearer() };
  }

  /** `ld.token`: the panel changed the stored token; read it again and re-check the gateway. */
  async reloadToken(): Promise<PanelState> {
    await this.loadSettings();
    await this.checkHealth();
    return this.panelState();
  }

  async startForPanel(): Promise<PanelState> {
    await this.start();
    return this.panelState();
  }

  /**
   * `ld.install-young`: the person chose to install a release younger than 72 hours. Only for the
   * local default endpoint with Install the gateway on, one at a time; nothing else sets the flag.
   */
  async installYoung(): Promise<ActionResult> {
    if (this.youngInstalling) return { ok: false, message: 'An install is already running.' };
    if (!this.settings.defaultEndpoint) {
      return { ok: false, message: 'Only the local gateway can be installed from here.' };
    }
    if (!this.settings.autoInstall) {
      return {
        ok: false,
        message:
          'Turn on Install the gateway in Settings → Plugins → local-decider, then try again.',
      };
    }
    this.youngInstalling = true;
    try {
      const result = await this.start(true);
      return { ok: result.ok, message: `Gateway ${result.status}: ${result.message}` };
    } finally {
      this.youngInstalling = false;
    }
  }

  async applyMode(input: PolicyModeInput): Promise<ActionResult> {
    const { policy, mode } = input;
    const result = await this.client.setPolicyMode(policy, mode, CONTROL_TIMEOUT_MS);
    await this.checkHealth();
    return result.ok
      ? { ok: true, message: `${policy} is now ${mode} for every client of this gateway` }
      : { ok: false, message: result.message };
  }

  async applyVariant(input: VariantInput): Promise<ActionResult> {
    const { policy, variant } = input;
    const listed = this.policies.find((r) => r.id === policy)?.variants ?? [];
    if (!listed.includes(variant)) {
      return { ok: false, message: `${variant} is not a variant of ${policy}` };
    }
    const result = await this.client.setPolicyVariant(policy, variant, CONTROL_TIMEOUT_MS);
    await this.checkHealth();
    return result.ok
      ? { ok: true, message: `${policy} now answers with ${variant} for every client` }
      : { ok: false, message: result.message };
  }

  async loadEngine(input: EngineInput): Promise<ActionResult> {
    if (input.action === 'upgrade') return this.upgradeEngine();
    if (input.action === 'fix') return this.fixEngine(input.id);
    const result = await this.client.engineLoad(input.action, CONTROL_TIMEOUT_MS);
    await this.checkHealth();
    return result.ok
      ? { ok: true, message: `model ${input.action} requested` }
      : { ok: false, message: result.message };
  }

  /** `ld.engine` `upgrade`: `POST /v1/engine/upgrade`; the job's progress shows on `/health`. */
  private async upgradeEngine(): Promise<ActionResult> {
    const result = await this.client.engineUpgrade(CONTROL_TIMEOUT_MS);
    await this.checkHealth();
    if (!result.ok) return { ok: false, message: result.message };
    return result.status === 'current'
      ? { ok: true, message: 'the engine is already current' }
      : { ok: true, message: 'engine upgrade started; the gateway restarts the engine when done' };
  }

  /** `ld.engine` `fix`: `POST /v1/engine/fix`; the gateway refuses an id it does not offer now. */
  private async fixEngine(id: string): Promise<ActionResult> {
    const result = await this.client.engineFix(id, CONTROL_TIMEOUT_MS);
    await this.checkHealth();
    return { ok: result.ok, message: result.message };
  }

  /** `ld.doctor` and the doctor command: `GET /v1/doctor`, or why there is no report. */
  async doctor(): Promise<DoctorAnswer> {
    const result = await this.client.doctor(CONTROL_TIMEOUT_MS);
    if (result.ok) return { report: result.report };
    return { unavailable: result.status === 404 ? NO_DOCTOR : result.message };
  }

  /** `ld.default-model`: run a catalog model as the gateway's default, or turn automatic on. */
  async applyDefaultModel(input: DefaultModelInput): Promise<ActionResult> {
    if ('auto' in input) {
      const result = await this.client.engineAuto(CONTROL_TIMEOUT_MS);
      this.modelsCache = undefined;
      return result.ok
        ? { ok: true, message: AUTO_NOTICE }
        : { ok: false, message: result.message };
    }
    const view = await this.models(true);
    if ('unavailable' in view) return { ok: false, message: view.unavailable };
    if (!view.switchable) return { ok: false, message: NOT_SWITCHABLE_NOTE };
    const row = view.models.find((m) => m.engine === input.engine && m.id === input.model);
    if (row === undefined) return { ok: false, message: `${input.model} is not in the catalog` };
    if (!row.installed || !row.fits) {
      return { ok: false, message: `${row.label} is not downloaded or does not fit this computer` };
    }
    const { device } = input;
    if (device !== undefined) {
      const known = view.engines.find((e) => e.id === row.engine)?.devices ?? [];
      if (!known.includes(device)) {
        return { ok: false, message: `${row.label} can't run on ${device}` };
      }
    }
    const result = await this.client.engineUse(row.engine, row.id, CONTROL_TIMEOUT_MS, device);
    this.modelsCache = undefined;
    await this.checkHealth();
    return result.ok
      ? {
          ok: true,
          message: `The default model is now ${row.label} for every client of this gateway.`,
        }
      : { ok: false, message: result.message };
  }

  /** `ld.policy-model`: give a decision a model of its own, or return it to the default model. */
  async applyPolicyModel(input: PolicyModelInput): Promise<ActionResult> {
    const { policy, model } = input;
    if (model === null) {
      const result = await this.client.setPolicySelection(
        policy,
        { clear: true },
        SELECTION_TIMEOUT_MS,
      );
      await this.checkHealth();
      return result.ok
        ? { ok: true, message: `${policy} now uses the default model` }
        : { ok: false, message: result.message };
    }
    const view = await this.models(true);
    if ('unavailable' in view) return { ok: false, message: view.unavailable };
    const row = view.models.find((m) => m.engine === model.engine && m.id === model.model);
    if (row === undefined) return { ok: false, message: `${model.model} is not in the catalog` };
    if (!row.installed || !row.fits) {
      return {
        ok: false,
        message: `${row.label} is not downloaded or does not fit this computer`,
      };
    }
    const result = await this.client.setPolicySelection(
      policy,
      { engine: row.engine, model: row.id },
      SELECTION_TIMEOUT_MS,
    );
    await this.checkHealth();
    return result.ok
      ? {
          ok: true,
          message: `${policy} now uses ${row.label}, for every client of this gateway`,
        }
      : { ok: false, message: result.message };
  }

  /** `ld.lifecycle`: unload the model after some idle minutes, or keep it loaded (eager). */
  async applyLifecycle(input: LifecycleInput): Promise<ActionResult> {
    const view = await this.models();
    if ('unavailable' in view) return { ok: false, message: view.unavailable };
    const minutes = input.minutes ?? view.active?.idleUnloadMinutes ?? DEFAULT_IDLE_MINUTES;
    const result = await this.client.engineLifecycle(
      input.minutes === null ? 'eager' : 'lazy',
      minutes,
      CONTROL_TIMEOUT_MS,
    );
    this.modelsCache = undefined;
    if (!result.ok) return { ok: false, message: result.message };
    return {
      ok: true,
      message:
        input.minutes === null
          ? 'The model now stays loaded for every client of this gateway.'
          : `The model now unloads after ${input.minutes} min idle for every client of this gateway.`,
    };
  }

  /** `ld.model-file`: start a download, or remove a downloaded model that is not the active one. */
  async applyModelFile(input: ModelFileInput): Promise<ActionResult> {
    const view = await this.models(true);
    if ('unavailable' in view) return { ok: false, message: view.unavailable };
    const row = view.models.find((m) => m.engine === input.engine && m.id === input.model);
    if (row === undefined) return { ok: false, message: `${input.model} is not in the catalog` };
    if (input.action === 'download') {
      if (row.installed) return { ok: false, message: `${row.label} is already downloaded` };
      const result = await this.client.modelDownload(row.engine, row.id, DOWNLOAD_START_TIMEOUT_MS);
      this.modelsCache = undefined;
      return result.ok
        ? { ok: true, message: `Downloading ${row.label}…` }
        : { ok: false, message: result.message };
    }
    if (!row.installed) return { ok: false, message: `${row.label} is not downloaded` };
    if (view.active?.engine === row.engine && view.active.model === row.id) {
      return { ok: false, message: `${row.label} is the model in use; choose another first` };
    }
    const result = await this.client.modelRemove(row.engine, row.id, REMOVE_TIMEOUT_MS);
    this.modelsCache = undefined;
    return result.ok
      ? { ok: true, message: `Removed ${row.label}.` }
      : { ok: false, message: result.message };
  }

  /** `ld.benchmark`: the benchmark job and its results. */
  async benchmark(): Promise<BenchmarkView | Unavailable> {
    const reason = controlReason(this.client.control());
    if (reason !== undefined) return { unavailable: reason };
    const reply = await this.client.controlGet('/v1/benchmark', MODELS_TIMEOUT_MS);
    return reply.ok ? parseBenchmarkSummary(reply.body) : { unavailable: reply.message };
  }

  /** `ld.benchmark-run`: start a benchmark of the installed models, or cancel the running one. */
  async applyBenchmarkRun(input: BenchmarkRunInput): Promise<ActionResult> {
    const result =
      input.action === 'start'
        ? await this.client.benchmarkStart(BENCHMARK_TIMEOUT_MS)
        : await this.client.benchmarkCancel(BENCHMARK_TIMEOUT_MS);
    if (!result.ok) return { ok: false, message: result.message };
    this.modelsCache = undefined;
    return {
      ok: true,
      message: input.action === 'start' ? 'Benchmark started.' : 'Cancelling the benchmark…',
    };
  }

  /** `ld.models`: the gateway's models, cached for 10 s (2 s while a download runs). */
  async models(force = false): Promise<ModelsView | Unavailable> {
    const control = this.client.control();
    const reason = controlReason(control);
    if (reason !== undefined) return { unavailable: reason };
    const now = (this.options.now ?? Date.now)();
    const cached = this.modelsCache;
    if (!force && cached !== undefined) {
      const running = cached.view.downloads.some((d) => d.state === 'running');
      if (now - cached.at < (running ? MODELS_DOWNLOAD_TTL_MS : MODELS_TTL_MS)) return cached.view;
    }
    const reply = await this.client.controlGet('/v1/engines', MODELS_TIMEOUT_MS);
    if (!reply.ok) return { unavailable: reply.message };
    const view = parseEngineSummary(reply.body);
    this.modelsCache = { view, at: now };
    return view;
  }

  /** `ld.presets`: the Orca presets of `GET /v1/config`, with the active routing variant's routes. */
  async presets(): Promise<PresetsView | Unavailable> {
    const reason = controlReason(this.client.control());
    if (reason !== undefined) return { unavailable: reason };
    const reply = await this.client.controlGet('/v1/config', MODELS_TIMEOUT_MS);
    if (!reply.ok) return { unavailable: reply.message };
    const routing = this.policies.find((r) => r.id === ROUTING_POLICY);
    const active = this.policies.find((r) => r.id === (routing?.variant ?? ROUTING_POLICY));
    return { presets: presetRows(reply.body, active?.routes ?? routing?.routes ?? []) };
  }

  /** `ld.preset`: map or remove one Orca preset the gateway lists; refuses what the panel can't edit. */
  async applyPreset(input: PresetInput): Promise<PresetResult> {
    const body = orcaPresetBody(input);
    if (!body.ok) return { ok: false, message: body.error };
    const view = await this.presets();
    if ('unavailable' in view) return { ok: false, message: view.unavailable };
    const row = view.presets.find((p) => p.preset === input.preset);
    if (row === undefined) return { ok: false, message: `${input.preset} is not a routing preset` };
    if (!row.editable)
      return { ok: false, message: `${input.preset} has more models than the panel edits` };
    const result = await this.client.setRoutingPreset(body.body, CONTROL_TIMEOUT_MS);
    if (!result.ok) return { ok: false, message: result.message };
    const now = await this.presets();
    const message =
      body.body.model === undefined ? `Removed ${input.preset}.` : `Saved ${input.preset}.`;
    return 'presets' in now ? { ok: true, message, presets: now.presets } : { ok: true, message };
  }

  async stats(): Promise<StatsBundle | null> {
    const rows = await this.client.stats(STATS_DAYS, CONTROL_TIMEOUT_MS);
    if (rows === null) return null;
    return {
      commandRisk: statsRow(rows, 'command-risk'),
      routing: statsRow(rows, 'routing'),
      turnOutcome: statsRow(rows, 'turn-outcome'),
    };
  }

  /** The last 24 hours of `command-risk`, cached; the last good value when the gateway fails. */
  recent(force = false): Promise<RecentStats | null> {
    if (this.recentFlight !== undefined) return this.recentFlight;
    const now = (this.options.now ?? Date.now)();
    const cached = this.recentCache;
    const fresh = cached !== undefined && now - cached.fetchedAt < RECENT_TTL_MS;
    const tooSoon = now - this.recentCalledAt < RECENT_MIN_GAP_MS;
    if ((fresh && !force) || tooSoon) return Promise.resolve(cached ?? null);
    this.recentCalledAt = now;
    this.recentFlight = this.fetchRecent(now).finally(() => {
      this.recentFlight = undefined;
    });
    return this.recentFlight;
  }

  private async fetchRecent(now: number): Promise<RecentStats | null> {
    const rows = await this.client.stats(1, CONTROL_TIMEOUT_MS, 24);
    if (rows === null) return this.recentCache ?? null;
    // the gateway sends no command-risk row for a window without records: that is zero, not a failure
    const stats = statsRow(rows) ?? EMPTY_STATS;
    if (this.gateway?.version === undefined) await this.checkHealth();
    const version = this.gateway?.version;
    const window = atLeast(version, HOURS_SINCE) ? 'last-24h' : 'since-yesterday';
    const result: RecentStats = { stats, window, fetchedAt: now };
    if (version !== undefined) this.recentCache = result;
    return result;
  }

  /** Post the latest state now, or once the interval since the last post has passed. */
  postPanel(): void {
    if (this.disposed || this.postTimer !== undefined || this.orca.panels === undefined) return;
    const now = this.options.now ?? Date.now;
    const wait = PANEL_POST_MS - (now() - this.lastPostAt);
    if (wait <= 0) {
      this.flushPanel();
      return;
    }
    const after = this.options.after ?? defaultAfter;
    this.postTimer = after(() => {
      this.postTimer = undefined;
      this.flushPanel();
    }, wait);
  }

  flushPanel(): void {
    if (this.disposed) return;
    this.lastPostAt = (this.options.now ?? Date.now)();
    try {
      this.orca.panels?.post(PANEL_CHANGED, this.panelState());
    } catch {
      // a failing post never reaches the hook or the status bar
    }
  }

  /** Stop posting: cancel the pending post. */
  dispose(): void {
    this.disposed = true;
    this.hookWatch.dispose();
    this.postTimer?.();
    this.postTimer = undefined;
  }

  showStatus(): void {
    this.postPanel();
    const params = statusParams(
      STATUS_ITEM,
      this.state(),
      this.settings.statusBar,
      this.recentCache ?? null,
    );
    const key = JSON.stringify(params);
    if (key === this.lastStatusKey) return;
    this.lastStatusKey = key;
    this.call('statusBar.update', params).catch(() => {
      if (this.lastStatusKey === key) this.lastStatusKey = undefined;
    });
  }

  /** One health poll tick; every fifth also refreshes the cached counts for the tooltip. */
  async poll(): Promise<void> {
    const refresh = this.pollTicks++ % RECENT_EVERY_TICKS === 0;
    await this.checkHealth();
    if (!refresh) return;
    if (this.settings.mode !== 'off' && this.health !== 'down' && this.health !== 'offline') {
      await this.recent();
    }
    this.showStatus();
  }

  async loadSettings(): Promise<void> {
    try {
      this.settings = parseSettings(await this.orca.settings.get());
    } catch {
      this.settings = DEFAULT_SETTINGS;
    }
    this.token = await readGatewayToken(this.call, this.env);
    this.client = this.makeClient();
    this.gatewayCli = undefined;
    this.orcaAccepted = undefined;
    this.health = 'unknown';
    this.gate.reset();
  }

  async checkHealth(): Promise<Health> {
    const gateway = await this.client.health(HEALTH_TIMEOUT_MS);
    this.gateway = gateway ?? undefined;
    const before = this.health;
    this.health = pollHealth(gateway, this.health, this.orcaAccepted);
    this.logOutdated(before);
    if (gateway !== null) {
      this.policies = (await this.client.policies(HEALTH_TIMEOUT_MS)) ?? [];
      this.gatewayMode = modeOf(this.policies, POLICY);
      this.routingMode = modeOf(this.policies, ROUTING_POLICY);
      this.turnOutcomeMode = modeOf(this.policies, TURN_POLICY);
      await this.probeCli();
    }
    if (this.health !== 'offline') this.gate.reset();
    this.showStatus();
    return this.health;
  }

  /** Log once when the health turns `outdated`; never starts or restarts the gateway. */
  logOutdated(before: Health): void {
    if (this.health !== 'outdated' || before === 'outdated') return;
    const version = this.gateway?.version ?? '';
    this.orca.log(
      `local-decider: gateway ${version.startsWith('v') ? version : `v${version}`} is older than ${ORCA_GATEWAY_MIN} and refuses Orca's calls; run "local-decider: Show status" for the restart command`,
    );
  }

  async start(allowYoungRelease = false): Promise<LaunchResult> {
    const launch = this.options.launch ?? launchGateway;
    const result = await launch({
      url: this.settings.url,
      defaultEndpoint: this.settings.defaultEndpoint,
      clientId: `orca/${this.version.plugin}`,
      env: launcherEnv(this.env, this.settings),
      pinnedVersion: this.version.gateway,
      guideUrl: GUIDE_URL,
      ...(allowYoungRelease ? { allowYoungRelease } : {}),
    });
    this.launch = `${result.status}: ${result.message}`;
    this.orca.log(`local-decider: gateway ${this.launch}`);
    await this.checkHealth();
    return result;
  }

  /** Switch the gateway's command-risk mode (gateway-wide) and report what happened. */
  async setGatewayMode(mode: PolicyMode): Promise<string> {
    const result = await this.client.setPolicyMode(POLICY, mode, CONTROL_TIMEOUT_MS);
    if (!result.ok) return `could not switch command-risk: ${result.message}`;
    await this.checkHealth();
    return `command-risk is now ${mode} on ${this.settings.url} (applies to every client of this gateway)`;
  }

  /** Load the model once, without holding up start-up. Logs only the outcome. */
  preload(): void {
    this.client
      .engineLoad('load', CONTROL_TIMEOUT_MS)
      .then((result) => {
        this.orca.log(`local-decider: preload: ${result.ok ? 'ok' : result.message}`);
      })
      .catch(() => {});
  }

  /**
   * On activation: start the gateway once if it is not running and auto-start is on, then load
   * the model when asked to.
   */
  async boot(): Promise<void> {
    await this.loadSettings();
    const health = await this.checkHealth();
    if (health === 'offline' && this.settings.mode !== 'off' && this.settings.autoStart) {
      await this.start();
    }
    if (this.settings.preloadModel && this.settings.mode !== 'off' && this.health === 'ok') {
      this.preload();
    }
  }
}

let timer: NodeJS.Timeout | undefined;
const disposables: Disposable[] = [];

/** `agent.status.changed`: remember agent terminals for the send guard, and watch turns end. */
function trackAgentTerminals(orca: OrcaWorker, rt: Runtime): Disposable[] {
  if (orca.events === undefined) return [];
  return [
    orca.events.on('agent.status.changed', (event) => {
      if (typeof event.terminalId === 'string') {
        rt.agentTerminals.remember(event.terminalId, event.workspaceListId ?? event.workspaceId);
        rt.hookWatch.seen(event.terminalId);
      }
      rt.turns.onStatus(event);
    }),
  ];
}

/** Testable entry: `activate` with injected options. Returns the runtime for tests. */
export function activateWith(orca: OrcaWorker, options: WorkerOptions = {}): Runtime {
  const rt = new Runtime(orca, options);
  disposables.push(
    { dispose: () => rt.dispose() },
    orca.hooks.on('agent.tool.before', (event) => rt.gate.check(event)),
    orca.hooks.on('agent.launch.before', (event, next) => rt.onLaunch(event, next)),
    orca.hooks.on('terminal.send', (event) => rt.onTerminalSend(event)),
    ...trackAgentTerminals(orca, rt),
    orca.commands.register(STATUS_COMMAND, async () => {
      await rt.checkHealth();
      const recent = await recentWithin(rt, options.after ?? defaultAfter);
      // a notification failure never fails the command
      rt.call('notifications.show', { ...statusNotification(rt.state(), recent) }).catch(() => {});
      return statusReport(rt.state(), recent);
    }),
    orca.commands.register(ACT_COMMAND, () => rt.setGatewayMode('act')),
    orca.commands.register(SHADOW_COMMAND, () => rt.setGatewayMode('shadow')),
    orca.commands.register(DOCTOR_COMMAND, async () => doctorText(await rt.doctor())),
    orca.commands.register(START_COMMAND, async () => {
      const result = await rt.start();
      return `local-decider gateway: ${result.message}`;
    }),
    ...registerPanelApi(orca, {
      panelState: () => rt.panelState(),
      refresh: () => rt.refresh(),
      start: () => rt.startForPanel(),
      installYoung: () => rt.installYoung(),
      applyMode: (input) => rt.applyMode(input),
      applyVariant: (input) => rt.applyVariant(input),
      loadEngine: (input) => rt.loadEngine(input),
      models: (force) => rt.models(force),
      presets: () => rt.presets(),
      applyPreset: (input) => rt.applyPreset(input),
      applyDefaultModel: (input) => rt.applyDefaultModel(input),
      applyLifecycle: (input) => rt.applyLifecycle(input),
      applyModelFile: (input) => rt.applyModelFile(input),
      benchmark: () => rt.benchmark(),
      applyBenchmarkRun: (input) => rt.applyBenchmarkRun(input),
      applyPolicyModel: (input) => rt.applyPolicyModel(input),
      token: () => rt.reloadToken(),
      stats: () => rt.stats(),
      recent: (force) => rt.recent(force),
      doctor: () => rt.doctor(),
    }),
    orca.settings.onDidChange(() => {
      void rt.loadSettings().then(() => {
        rt.showStatus();
        return rt.checkHealth();
      });
    }),
  );
  rt.boot().catch((error: unknown) => {
    orca.log(`local-decider: start-up check failed: ${String(error)}`);
  });
  timer = setInterval(() => {
    void rt.poll().catch(() => {});
  }, POLL_MS);
  timer.unref();
  return rt;
}

export default function activate(orca: OrcaWorker): void {
  activateWith(orca);
}

export function deactivate(): void {
  clearInterval(timer);
  timer = undefined;
  for (const d of disposables.splice(0)) {
    try {
      d.dispose();
    } catch {
      // ignored
    }
  }
}
