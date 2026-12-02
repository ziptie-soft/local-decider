/**
 * Orca worker entry (`orca-plugin.json` `main`). It guards Claude Code tool calls made in Orca
 * terminals through the `agent.tool.before` hook, shows the gateway's state in the status bar and
 * offers two commands. The model never runs here: decisions come from the local-decider gateway,
 * and every failure lets the call through to Orca's and Claude Code's own prompts.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createGate, type Gate } from './gate.ts';
import {
  createGatewayClient,
  type DecideReply,
  type Decision,
  type GatewayClient,
  type Rejected,
} from './gateway.ts';
import { launchGateway, type LaunchResult } from './launcher/launch.ts';
import type { Disposable, OrcaWorker } from './orca-types.ts';
import { DEFAULT_SETTINGS, parseSettings, type Settings } from './settings.ts';
import {
  healthOf,
  polledHealth,
  replyHealth,
  statusReport,
  statusView,
  type Health,
  type StatusState,
} from './status.ts';
import { createWorkspacePaths } from './workspaces.ts';

export const STATUS_ITEM = 'status';
export const STATUS_COMMAND = 'local-decider.status';
export const START_COMMAND = 'local-decider.start-gateway';
const HEALTH_TIMEOUT_MS = 1500;
const POLL_MS = 60_000;
const GUIDE_URL =
  'https://github.com/ziptie-soft/local-decider/blob/master/packages/orca-plugin/README.md';
/** Used when `package.json` cannot be read; release-please keeps the file current. */
const FALLBACK_GATEWAY = '3.4.0';

export interface WorkerOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly launch?: typeof launchGateway;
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
  const pinned = (readJson(join(root, 'package.json'))['localDecider'] as { gateway?: unknown })
    ?.gateway;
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

/** The worker's state: settings, gateway client, gate and what the status bar shows. */
class Runtime {
  settings: Settings = DEFAULT_SETTINGS;
  health: Health = 'unknown';
  lastDecision: string | undefined;
  launch: string | undefined;
  client: GatewayClient;
  readonly gate: Gate;
  readonly orca: OrcaWorker;
  readonly options: WorkerOptions;
  readonly version: { plugin: string; gateway: string };
  readonly env: NodeJS.ProcessEnv;

  constructor(orca: OrcaWorker, options: WorkerOptions) {
    this.orca = orca;
    this.options = options;
    this.env = options.env ?? process.env;
    this.version = versions(options.root ?? join(import.meta.dirname, '..'));
    this.client = this.makeClient();
    const workspaces = createWorkspacePaths((method, params) => orca.host.call(method, params));
    this.gate = createGate({
      settings: () => this.settings,
      gateway: () => this.client,
      cwdFor: (id, ms) => workspaces.cwdFor(id, ms),
      now: options.now ?? Date.now,
      onReply: (reply) => this.onReply(reply),
    });
  }

  makeClient(): GatewayClient {
    return createGatewayClient({
      url: this.settings.url,
      defaultEndpoint: this.settings.defaultEndpoint,
      clientId: `orca/${this.version.plugin}`,
      env: this.env,
      token: this.env['LOCAL_DECIDER_TOKEN'],
      ...(this.options.fetch === undefined ? {} : { fetch: this.options.fetch }),
    });
  }

  state(): StatusState {
    return {
      mode: this.settings.mode,
      health: this.health,
      url: this.settings.url,
      lastDecision: this.lastDecision,
      launch: this.launch,
    };
  }

  /** Never awaited by the hook: the decision is already made. */
  onReply(reply: DecideReply): void {
    if (reply !== null) this.lastDecision = replyLabel(reply);
    const health = replyHealth(reply, this.health);
    if (health !== this.health) {
      this.health = health;
      this.showStatus();
    }
  }

  showStatus(): void {
    const view = statusView(this.state());
    this.orca.host
      .call('statusBar.update', { id: STATUS_ITEM, ...view, visible: true })
      .catch(() => {});
  }

  async loadSettings(): Promise<void> {
    try {
      this.settings = parseSettings(await this.orca.settings.get());
    } catch {
      this.settings = DEFAULT_SETTINGS;
    }
    this.client = this.makeClient();
    this.health = 'unknown';
    this.gate.reset();
  }

  async checkHealth(): Promise<Health> {
    this.health = polledHealth(healthOf(await this.client.health(HEALTH_TIMEOUT_MS)), this.health);
    if (this.health !== 'offline') this.gate.reset();
    this.showStatus();
    return this.health;
  }

  async start(): Promise<LaunchResult> {
    const launch = this.options.launch ?? launchGateway;
    const result = await launch({
      url: this.settings.url,
      defaultEndpoint: this.settings.defaultEndpoint,
      clientId: `orca/${this.version.plugin}`,
      env: this.env,
      pinnedVersion: this.version.gateway,
      guideUrl: GUIDE_URL,
    });
    this.launch = `${result.status}: ${result.message}`;
    this.orca.log(`local-decider: gateway ${this.launch}`);
    await this.checkHealth();
    return result;
  }

  /** On activation: start the gateway once if it is not running and auto-start is on. */
  async boot(): Promise<void> {
    await this.loadSettings();
    const health = await this.checkHealth();
    if (health === 'offline' && this.settings.mode !== 'off' && this.settings.autoStart) {
      await this.start();
    }
  }
}

let timer: NodeJS.Timeout | undefined;
const disposables: Disposable[] = [];

/** Testable entry: `activate` with injected options. Returns the runtime for tests. */
export function activateWith(orca: OrcaWorker, options: WorkerOptions = {}): Runtime {
  const rt = new Runtime(orca, options);
  disposables.push(
    orca.hooks.on('agent.tool.before', (event) => rt.gate.check(event)),
    orca.commands.register(STATUS_COMMAND, async () => {
      await rt.checkHealth();
      return statusReport(rt.state());
    }),
    orca.commands.register(START_COMMAND, async () => {
      const result = await rt.start();
      return `local-decider gateway: ${result.message}`;
    }),
    orca.settings.onDidChange(() => {
      void rt.loadSettings().then(() => rt.checkHealth());
    }),
  );
  rt.boot().catch((error: unknown) => {
    orca.log(`local-decider: start-up check failed: ${String(error)}`);
  });
  timer = setInterval(() => {
    void rt.checkHealth();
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
