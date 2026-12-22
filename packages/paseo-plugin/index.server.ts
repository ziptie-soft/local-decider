import type { PluginServerContext, PluginSettingsState } from '@getpaseo/plugin/server';
import { readFileSync } from 'node:fs';

import { Background } from './server/background.ts';
import type { HookDeps } from './server/deps.ts';
import {
  cancelBenchmark,
  downloadModel,
  removeModel,
  engineLoad,
  listEngines,
  readBenchmark,
  startBenchmark,
  listPolicyModes,
  listPolicyThresholds,
  listPolicyVariants,
  policyPrompt,
  routingSettings,
  setRoutingPreset,
  reloadPolicies,
  discoverServers,
  saveConnection,
  selectEngine,
  setLifecycle,
  setSelectionMode,
  setPolicyMode,
  setPolicySelection,
  setPolicyThresholds,
  setPolicyVariant,
  setPath,
  validateEngine,
} from './server/engines.ts';
import { localSocketFor, gatewaySource } from './server/gateway-source.ts';
import { LabelRegistry, recordPermissionLabel } from './server/labels.ts';
import { launchEnv } from './server/launch-env.ts';
import { launchGateway, type LaunchResult } from './server/launcher/launch.ts';
import { createOpenHandler } from './server/open.ts';
import { createPermissionHandlers } from './server/permission.ts';
import { preloadOnStart } from './server/preload.ts';
import { DailyReview } from './server/review.ts';
import { drawRoutingRow } from './server/routing-row.ts';
import { createRoutingHandler } from './server/routing.ts';
import {
  createStatusHandler,
  manualDecide,
  recordFeedback,
  statsText,
  type LaunchSummary,
} from './server/rpc.ts';
import { defaultServiceEnv, runService, serviceInfo } from './server/service.ts';
import { engineFix, runDoctor } from './server/troubleshoot.ts';
import { createTurnHandler } from './server/turn.ts';
import { UsageLinks } from './server/usage.ts';
import {
  benchmarkCancelRpc,
  benchmarkRpc,
  benchmarkStartRpc,
  decideRpc,
  downloadModelRpc,
  removeModelRpc,
  doctorRpc,
  engineFixRpc,
  engineLoadRpc,
  enginesRpc,
  feedbackRpc,
  permissionLabelRpc,
  lifecycleRpc,
  policyModeRpc,
  policyModesRpc,
  policySelectionRpc,
  policyThresholdsRpc,
  policyVariantRpc,
  policyVariantsRpc,
  policyPromptRpc,
  reviewRpc,
  routingPresetRpc,
  routingSettingsRpc,
  reloadPoliciesRpc,
  discoverServersRpc,
  saveConnectionRpc,
  selectEngineRpc,
  selectionModeRpc,
  serviceInfoRpc,
  serviceRpc,
  setPathRpc,
  setPolicyThresholdsRpc,
  statsRpc,
  statusRpc,
  validateEngineRpc,
} from './shared/rpc.ts';
import { deciderSettings, type DeciderSettings } from './shared/settings.ts';

function log(message: string): void {
  console.log(`[local-decider] ${message}`);
}

/** A failed check is trusted for this long; afterwards hooks try the gateway again. */
const DOWN_TTL_MS = 60_000;
const AUTO_LAUNCH_TTL_MS = 5 * 60_000;
const GUIDE_URL_BASE = 'https://github.com/ziptie-soft/local-decider/blob/master/docs/';
const PASEO_GUIDE_URL = `${GUIDE_URL_BASE}install-paseo.ai.md`;

function readManifest(): Record<string, unknown> | null {
  try {
    const manifest: unknown = JSON.parse(
      readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
    );
    return typeof manifest === 'object' && manifest !== null && !Array.isArray(manifest)
      ? (manifest as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function pinnedGatewayVersion(): string | null {
  const localDecider = readManifest()?.['localDecider'];
  if (typeof localDecider !== 'object' || localDecider === null || Array.isArray(localDecider))
    return null;
  const version = (localDecider as Record<string, unknown>)['gateway'];
  return typeof version === 'string' ? version : null;
}

function pluginVersion(): string {
  const version = readManifest()?.['version'];
  return typeof version === 'string' ? version : '0.0.0';
}

function launchSummary(result: LaunchResult): LaunchSummary {
  return {
    ok: result.ok,
    status: result.status,
    message: result.message.slice(0, 1000),
    ...(result.guideUrl === undefined ? {} : { guideUrl: result.guideUrl }),
  };
}

function createAutoLauncher(
  socketOn: () => Promise<boolean>,
): (url: string, attempt?: boolean) => Promise<LaunchSummary | null> {
  let lastAutoLaunchAt = Number.NEGATIVE_INFINITY;
  let previousLaunch: LaunchSummary | null = null;
  let launchInFlight: Promise<LaunchSummary | null> | null = null;
  return (url, attempt = true) => {
    const starting: LaunchSummary = {
      ok: true,
      status: 'starting',
      message: 'gateway launch is running in the background',
    };
    if (!attempt) return Promise.resolve(previousLaunch);
    if (launchInFlight !== null) return Promise.resolve(previousLaunch ?? starting);
    if (Date.now() - lastAutoLaunchAt < AUTO_LAUNCH_TTL_MS) return Promise.resolve(previousLaunch);
    lastAutoLaunchAt = Date.now();
    previousLaunch = starting;
    launchInFlight = (async () => {
      const version = pinnedGatewayVersion();
      if (version === null) {
        previousLaunch = {
          ok: false,
          status: 'failed',
          message: 'could not read the pinned gateway version',
        };
        return previousLaunch;
      }
      // With the socket setting off, `ensure --url` checks the gateway over TCP instead.
      const outcome = await launchGateway({
        url,
        defaultEndpoint: localSocketFor(url, await socketOn(), process.env) !== null,
        env: launchEnv(process.env),
        pinnedVersion: version,
        clientId: `paseo/${pluginVersion()}`,
        guideUrl: PASEO_GUIDE_URL,
      });
      previousLaunch = launchSummary(outcome);
      return previousLaunch;
    })()
      .catch((error: unknown) => {
        previousLaunch = {
          ok: false,
          status: 'failed',
          message: error instanceof Error ? error.message : 'gateway launch failed',
        };
        return previousLaunch;
      })
      .finally(() => {
        launchInFlight = null;
      });
    return Promise.resolve(starting);
  };
}

function createDeps(server: PluginServerContext): {
  deps: HookDeps;
  markHealth: (up: boolean) => void;
  /** Call `listener` with the settings once they are read, and after every save. */
  onSettings: (listener: (settings: DeciderSettings) => void) => void;
  cleanup: () => void;
} {
  const handle = server.registerSettings(deciderSettings);
  const gatewayFor = gatewaySource({ log, clientId: `paseo/${pluginVersion()}` });
  const defaults: DeciderSettings = deciderSettings.schema.parse({});
  let current = defaults;
  let lastDownAt: number | null = null;
  let ready = false;
  const listeners: ((settings: DeciderSettings) => void)[] = [];

  const apply = (state: PluginSettingsState<typeof deciderSettings.schema>): void => {
    if (state.status === 'ready') {
      current = state.values;
    } else {
      current = defaults;
      log(`settings invalid, using defaults: ${state.error}`);
    }
    for (const listener of listeners) {
      listener(current);
    }
  };
  // Hooks await the first read; later saves arrive through subscribe.
  const loaded = handle.read().then(apply, (error: unknown) => {
    log(`settings read failed, using defaults: ${String(error)}`);
  });
  void loaded.then(() => {
    ready = true;
  });
  const unsubscribe = handle.subscribe(apply);

  const deps: HookDeps = {
    async settings() {
      await loaded;
      return current;
    },
    async gateway() {
      await loaded;
      return gatewayFor(current.gatewayUrl, current.useSocket);
    },
    log,
    gatewayKnownDown: () => lastDownAt !== null && Date.now() - lastDownAt < DOWN_TTL_MS,
    markGatewayDown: () => {
      lastDownAt = Date.now();
    },
  };
  return {
    deps,
    markHealth: (up) => {
      lastDownAt = up ? null : Date.now();
    },
    onSettings: (listener) => {
      listeners.push(listener);
      if (ready) {
        listener(current);
      }
    },
    cleanup: () => {
      void unsubscribe();
    },
  };
}

export default function contribute(server: PluginServerContext): () => void {
  const { deps, markHealth, onSettings, cleanup } = createDeps(server);
  const maybeLaunch = createAutoLauncher(async () => (await deps.settings()).useSocket);
  void deps
    .settings()
    .then((settings) => maybeLaunch(settings.gatewayUrl))
    .catch(() => undefined);

  const background = new Background();
  const review = new DailyReview(deps);
  onSettings((settings) => {
    review.setEnabled(settings.dailyReview);
  });
  const preload = new AbortController();
  void preloadOnStart(deps, preload.signal).catch((error: unknown) => {
    log(`preload skipped: ${String(error)}`);
  });
  const onTurn = createTurnHandler(deps, { background });
  const labels = new LabelRegistry();
  const permission = createPermissionHandlers(deps, background, { labels });
  const usage = new UsageLinks();
  const onCreate = createRoutingHandler(deps, undefined, usage);
  const onOpen = createOpenHandler(deps);

  server.addHook('agent.turn.after', async (event, ctx) => {
    void usage.turnEnded(deps, event, ctx.paseo);
    return onTurn(event, ctx);
  });
  server.addHook('agent.create.after', async ({ agent }, ctx) => {
    const link = usage.created(agent);
    if (link === null) {
      return;
    }
    // Measures how often delegation correlation missed: a routed agent that has a parent.
    if (link.applied && agent.parentAgentId !== null) {
      log(`routing applied to delegated agent ${agent.id}`);
    }
    // Detached and fail-open: the row waits on the decision, and a failed append only logs.
    void drawRoutingRow(deps, ctx.paseo, agent.id, link).catch((error: unknown) => {
      log(`routing row not drawn: ${String(error)}`);
    });
  });
  server.addHook('agent.permission.before', async (event, ctx) => permission.before(event, ctx));
  server.addHook('agent.permission.after', async (event) => permission.after(event));
  server.addHook('agent.create.before', async (payload, ctx) => onCreate(payload, ctx));
  server.addHook('agent.open.before', async (payload) => onOpen(payload));

  const status = createStatusHandler(
    deps,
    undefined,
    markHealth,
    maybeLaunch,
    pinnedGatewayVersion(),
  );
  server.handle(statusRpc, async () => status());
  server.handle(statsRpc, async () => statsText(deps));
  server.handle(reviewRpc, async () => review.view());
  server.handle(decideRpc, async (input, { paseo }) => manualDecide(deps, paseo, input));
  server.handle(feedbackRpc, async (input, { paseo }) => recordFeedback(deps, paseo, input));
  server.handle(permissionLabelRpc, async (input, { paseo }) =>
    recordPermissionLabel(deps, paseo, labels, input),
  );
  server.handle(enginesRpc, async () => listEngines(deps));
  server.handle(selectEngineRpc, async (input) => selectEngine(deps, input));
  server.handle(selectionModeRpc, async (input) => setSelectionMode(deps, input));
  server.handle(benchmarkRpc, async () => readBenchmark(deps));
  server.handle(benchmarkStartRpc, async (input) => startBenchmark(deps, input));
  server.handle(benchmarkCancelRpc, async () => cancelBenchmark(deps));
  server.handle(saveConnectionRpc, async (input) => saveConnection(deps, input));
  server.handle(discoverServersRpc, async (input) => discoverServers(deps, input));
  server.handle(downloadModelRpc, async (input) => downloadModel(deps, input));
  server.handle(removeModelRpc, async (input) => removeModel(deps, input));
  server.handle(validateEngineRpc, async ({ engine }) => validateEngine(deps, engine));
  server.handle(setPathRpc, async (input) => setPath(deps, input));
  server.handle(engineLoadRpc, async ({ action }) => engineLoad(deps, action));
  server.handle(engineFixRpc, async ({ action }) => engineFix(deps, action));
  server.handle(doctorRpc, async () => runDoctor(deps));
  server.handle(lifecycleRpc, async (input) => setLifecycle(deps, input));
  server.handle(policyModeRpc, async (input) => setPolicyMode(deps, input));
  server.handle(policySelectionRpc, async (input) => setPolicySelection(deps, input));
  server.handle(policyVariantsRpc, async ({ policy }) => listPolicyVariants(deps, policy));
  server.handle(policyVariantRpc, async (input) => setPolicyVariant(deps, input));
  server.handle(policyModesRpc, async () => listPolicyModes(deps));
  server.handle(policyThresholdsRpc, async ({ policy }) => listPolicyThresholds(deps, policy));
  server.handle(setPolicyThresholdsRpc, async (input) => setPolicyThresholds(deps, input));
  server.handle(reloadPoliciesRpc, async () => reloadPolicies(deps));
  server.handle(routingSettingsRpc, async () => routingSettings(deps));
  server.handle(routingPresetRpc, async (input) => setRoutingPreset(deps, input));
  server.handle(policyPromptRpc, async ({ policy }) => policyPrompt(deps, policy));
  server.handle(serviceInfoRpc, async () => serviceInfo(defaultServiceEnv()));
  server.handle(serviceRpc, async ({ action }) => {
    const res = await runService(defaultServiceEnv(), action);
    log(`service ${action}: ${res.ok ? 'ok' : (res.error ?? 'failed')}`);
    return res;
  });

  return () => {
    preload.abort();
    review.stop();
    background.stop();
    cleanup();
  };
}
