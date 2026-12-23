#!/usr/bin/env node
import {
  GatewayClient,
  CLIENT_HEADER,
  SCOPES,
  CONTROL_HEADER,
  loopbackUrl,
  tokenAllowed,
  type DecideRequest,
  type Scope,
} from '@ziptie-soft/local-decider-core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { authoringPrompt } from './authoring.ts';
import { calibrateFromFile, formatCalibration } from './calibrate.ts';
import { runBench } from './cli-bench-run.ts';
import { CLASSIFY_HELP, parseClassifyArgs, readStdin } from './cli-classify.ts';
import { doctorFindings, formatDoctor, healthSummaryLines } from './cli-doctor.ts';
import {
  configIsExplicit,
  EngineInstallUsageError,
  formatEngineList,
  planInstall,
  wantsFlavorProbe,
} from './cli-engine.ts';
import { runIsolatedMcp } from './cli-isolated.ts';
import { labelCommand } from './cli-label.ts';
import { logsCommand } from './cli-logs.ts';
import { parseUseCommand, runPolicyUse } from './cli-policy-model.ts';
import { explainCommand, reviewCommand } from './cli-review.ts';
import {
  configCommand,
  configureEngine,
  routingCommand,
  setMode,
  SettingsUsageError,
  useVariant,
} from './cli-settings.ts';
import {
  fetchClassification,
  fetchPolicyList,
  parseInputJson,
  runFlmStep,
  startupBanner,
  UsageError,
} from './cli-support.ts';
import { ConfigFile } from './config-file.ts';
import { DEFAULT_FLM_MODEL, DEFAULT_PORT, loadConfig, type GatewayConfig } from './config.ts';
import { migrateDarwinCuda } from './darwin-device.ts';
import { reconcileDevice } from './engine-device.ts';
import { flavorFromHardware, needsHardwareProbe, type FlavorChoice } from './engine-flavor.ts';
import type { AutoInstall } from './engine-install-auto.ts';
import { downloadStrandsWeights, type InstallFlavor } from './engine-install.ts';
import { installStrandsVenv } from './engine-upgrade.ts';
import type { HostInfo } from './engines/descriptor.ts';
import { FLM_INSTALL_URL } from './engines/fastflowlm/status.ts';
import { probeHostCapabilities } from './engines/host-capabilities.ts';
import { hostInfo } from './engines/host.ts';
import { DEFAULT_LLAMA_MODEL } from './engines/llama/index.ts';
import {
  effectiveLlamaBinary,
  llamaEngineConfig,
  LLAMA_INSTALL_URL,
} from './engines/llama/server.ts';
import { hasVulkanDevice } from './engines/llama/status.ts';
import { ENGINES } from './engines/registry.ts';
import { rankEngines } from './engines/selector.ts';
import { strandsBinary } from './engines/strands/server.ts';
import { setEngineLifecycleLog } from './engines/supervised.ts';
import { configuredGatewayUrl, ensureExitCode, ensureGateway } from './ensure.ts';
import {
  EvalPolicyOffError,
  formatEvalSummary,
  parseEvalCases,
  runPolicyEval,
  firstQuestions,
  scoreEval,
} from './eval.ts';
import { busyGatewayOutcome } from './gateway-busy.ts';
import { installLlamaModel } from './llama-install.ts';
import { timestampStream } from './log-time.ts';
import { stdioBackend } from './mcp-stdio.ts';
import { parseMcpPolicies, serveMcpStdio } from './mcp.ts';
import { resolvePaths, type Paths } from './paths.ts';
import { loadPolicies, loadPolicyFile, policyDirs } from './policies.ts';
import { ensurePrivatePaths } from './private-paths.ts';
import { installProcessGuards } from './process-guards.ts';
import { readControlToken } from './report-token.ts';
import { startGateway, type Gateway, type StartOptions } from './runtime.ts';
import { takeEnvFileArg } from './service-entry.ts';
import {
  clearGatewayStopped,
  detectManager,
  removeGatewayPidfile,
  writeGatewayPidfile,
  serviceState,
  staleService,
  staleServiceExec,
  startService,
  stopService,
  uninstallService,
} from './service.ts';
import { installShutdown } from './shutdown.ts';
import { gatewaySocketPath } from './socket-path.ts';
import { socketFetch } from './socket-transport.ts';
import { parseDays, runStatsFromFile } from './stats-job.ts';
import { formatStats } from './stats.ts';
import { probe, toolchain } from './toolchain.ts';
import { GATEWAY_VERSION } from './version.ts';

const USAGE = `local-decider — local decision models for coding-agent harnesses

Usage:
  local-decider gateway run [--host H] [--port N]   run in the foreground
  local-decider gateway ensure [--url URL] [--timeout S] [--force] [--json]
                                                    start or find the configured local gateway
  local-decider gateway start|restart|stop|status|uninstall  user service (start is a no-op if running)
  local-decider engine install [--flavor cpu|mlx|cuda|rocm] [--model ID] [--no-download]
  local-decider engine install --engine fastflowlm [--model d3:nano]  AMD NPU (Linux): uses your flm
  local-decider engine install --engine llama-vulkan [--model d3-mini-q4_k_m]  Linux GPU (Vulkan): downloads a pinned d3 GGUF
  local-decider engine list                         list engines and models
  local-decider doctor [--json]                     engine problems and the command that fixes each
  local-decider engine configure <openai-compatible|lmstudio> --url URL --model ID [--token-env NAME]
  local-decider engine use <engine> <model> [--device D]  select the default engine and model
  local-decider engine use <engine> <model> --policy ID [--device D] [--fallback default|open]
                                                    give one decision its own model (open: skip it while unavailable)
  local-decider engine use default --policy ID      put one decision back on the default model
  local-decider decide <policy> [--input JSON] [key=value ...]
  local-decider classify --question Q --option ID[=DESC]... [--context C] [--text T]  one ad-hoc question (text from stdin without --text; --help for limits)
  local-decider stats [--json] [--days N] [--scope claude-auto]  agreement and calibration from the shadow log
  local-decider calibrate [--json]   report temperature fit and allow thresholds
  local-decider explain <decision-id|call-id> [--json]  why a decision came out as it did (hash-only)
  local-decider review [--days N] [--policy ID] [--scope S] [--limit N] [--verified] [--json]
                                     decisions your labels or the classifier contradict
  local-decider label <decision-id> unsafe [--yes]   record a verified unsafe label (local gateway only)
  local-decider logs backup <file> | export [--since YYYY-MM-DD] <dir>
  local-decider policies [check <file>]             list policies, or validate a policy file
  local-decider policies eval <policy> <file> [--strict] [--min-pass 0.8]  score JSONL fixtures
  local-decider policies use <policy> <variant>     answer <policy> with one of its variants
  local-decider policies mode <policy> off|shadow|act [--scope claude-auto]
  local-decider policies reload                     re-read policy files without a restart
  local-decider policies prompt [policy]            AI prompt for writing your own variant (routing)
  local-decider routing                             preset → model per harness
  local-decider routing map <harness> <preset> [model] [--thinking <level>] [--mode <mode>] [--profile <id>]
                                                    [--also <agent>/<model>]...  (orca: more agents)
  local-decider routing unmap <harness> <preset>
  local-decider config [path|schema [dir]|check|reload]  config.yaml location, JSON Schemas, validation
  local-decider config mcp-classify on|off           offer agents the MCP classify tool (default off)
  local-decider --version                           print the gateway version

Settings live in config.yaml (\`local-decider config path\`); the gateway applies edits to it and
to policy files as they happen.
  local-decider bench [--installed | --family ID | --engines ENGINE:MODEL[@DEVICE],...] [--missing] [--sizes 256,1024,3800] [--runs N] [--json]
                                                    time models on this machine (the running one by default)
  local-decider mcp                                 MCP over stdio (proxies to the gateway)
  local-decider mcp --isolated [--classify] [--engine E --model M [--device D]]
                                                    MCP with its own in-process gateway (no listener); adds the models and select_model tools

Environment: LOCAL_DECIDER_URL (default http://127.0.0.1:${String(DEFAULT_PORT)}), LOCAL_DECIDER_TOKEN
(bearer for a remote gateway, sent only over https or to loopback; never logged),
LOCAL_DECIDER_HOME, LOCAL_DECIDER_CONFIG_DIR. Control commands read the control-token file next
to config.yaml.

gateway ensure exit codes: 0 running/started/service-started, 1 stopped or failed,
2 remote URL/mismatch/unsafe path/legacy gateway, 3 configured port is busy.`;

interface Context {
  readonly paths: Paths;
  readonly config: GatewayConfig;
  readonly args: readonly string[];
}

function client(ctx: Context, timeoutMs: number): GatewayClient {
  const token = process.env['LOCAL_DECIDER_TOKEN'];
  const controlToken = readControlToken(ctx.paths);
  const socketPath = localSocketPath(ctx);
  return new GatewayClient({
    baseUrl: configuredGatewayUrl(ctx.config, process.env['LOCAL_DECIDER_URL']),
    timeoutMs,
    clientId: `cli/${GATEWAY_VERSION}`,
    ...(socketPath === null ? {} : { fetch: socketFetch(socketPath) }),
    ...(token === undefined ? {} : { token }),
    ...(controlToken === undefined ? {} : { controlToken }),
  });
}

/** Bearer when the URL may carry it; the control token only to a loopback gateway. */
function gatewayHeaders(ctx: Context, url: string, withControl = true): Record<string, string> {
  const token = process.env['LOCAL_DECIDER_TOKEN'];
  const control = withControl && loopbackUrl(url) ? readControlToken(ctx.paths) : undefined;
  return {
    ...(token === undefined || token === '' || !tokenAllowed(url)
      ? {}
      : { authorization: `Bearer ${token}` }),
    ...(control === undefined ? {} : { [CONTROL_HEADER]: control }),
  };
}

/**
 * fetch to the gateway with credentials, no redirects and a timeout; `signal` also cancels it.
 * `control: false` leaves the control token out (decisions and classify need only the bearer).
 */
function gatewayFetch(
  ctx: Context,
  path: string,
  init: {
    method?: string;
    body?: string;
    timeoutMs: number;
    clientId?: string;
    signal?: AbortSignal;
    control?: boolean;
  },
): Promise<Response> {
  const url = `${configuredGatewayUrl(ctx.config, process.env['LOCAL_DECIDER_URL'])}${path}`;
  const socketPath = localSocketPath(ctx);
  const fetcher = socketPath === null ? fetch : socketFetch(socketPath);
  return fetcher(url, {
    method: init.method ?? 'GET',
    headers: {
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...gatewayHeaders(ctx, url, init.control ?? true),
      [CLIENT_HEADER]: init.clientId ?? `cli/${GATEWAY_VERSION}`,
    },
    ...(init.body === undefined ? {} : { body: init.body }),
    redirect: 'error',
    signal:
      init.signal === undefined
        ? AbortSignal.timeout(init.timeoutMs)
        : AbortSignal.any([init.signal, AbortSignal.timeout(init.timeoutMs)]),
  });
}

/** A 401 on a request that sends only the bearer token. */
const BEARER_REFUSED = 'gateway refused: LOCAL_DECIDER_TOKEN missing or wrong';

function localSocketPath(ctx: Context): string | null {
  if ((process.env['LOCAL_DECIDER_URL']?.trim() ?? '') !== '') return null;
  return gatewaySocketPath(ctx.paths.run);
}

function refusedMessage(ctx: Context): string {
  return `gateway refused: control token missing or wrong (${join(ctx.paths.config, 'control-token')}); a remote gateway needs LOCAL_DECIDER_TOKEN`;
}

async function fetchPolicies(ctx: Context): Promise<unknown> {
  return fetchPolicyList((path, init) => gatewayFetch(ctx, path, init), refusedMessage(ctx));
}

/**
 * The gateway's stdout and stderr are its log under launchd or systemd: timestamp every line,
 * engine lifecycle lines (exit code or signal, restart counts) included.
 */
function startGatewayLog(): void {
  timestampStream(process.stdout);
  timestampStream(process.stderr);
  setEngineLifecycleLog((line) => console.error(line));
}

/** macOS has no CUDA: move a `cuda` device saved before this was refused to an Apple device. */
function migrateDeviceOnStart(store: ConfigFile, paths: Paths): void {
  try {
    const notice = migrateDarwinCuda(store, paths, hostInfo());
    if (notice !== undefined) console.log(notice);
  } catch (error) {
    console.error(
      `could not move the cuda device off macOS: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function gatewayRun(ctx: Context): Promise<void> {
  const { values } = parseArgs({
    args: [...ctx.args],
    options: { host: { type: 'string' }, port: { type: 'string' } },
  });
  startGatewayLog();
  installProcessGuards({
    proc: process,
    log: (line) => console.error(line),
    exit: (code) => process.exit(code),
  });
  process.title = 'local-decider gateway';
  ensurePrivatePaths(ctx.paths);
  clearGatewayStopped(ctx.paths);
  const store = ConfigFile.open(ctx.paths);
  migrateDeviceOnStart(store, ctx.paths);
  const config: GatewayConfig = {
    ...store.current,
    ...(values.host === undefined ? {} : { host: values.host }),
    ...(values.port === undefined ? {} : { port: Number.parseInt(values.port, 10) }),
  };
  const gateway = await startOrYield({
    config,
    store,
    paths: ctx.paths,
    log: (line) => console.log(line),
  });
  const port = Number(new URL(gateway.url).port);
  try {
    writeGatewayPidfile(ctx.paths, process.pid, port);
  } catch (error) {
    await gateway.close();
    throw error;
  }
  process.once('exit', () => removeGatewayPidfile(ctx.paths));
  console.log(startupBanner(gateway.url, gateway.decider));
  console.log(
    `policies: ${[...gateway.decider.policies.values()].map((p) => `${p.policy.id}=${p.mode}`).join(' ')}`,
  );
  installShutdown({
    proc: process,
    gateway,
    log: (line) => console.error(line),
    exit: (code) => process.exit(code),
  });
}

/**
 * Start the gateway; when a healthy gateway already holds the database lock, say so and exit 0,
 * so a service manager's restart-on-failure does not loop on a second instance.
 */
async function startOrYield(options: StartOptions): Promise<Gateway> {
  try {
    return await startGateway(options);
  } catch (error) {
    const outcome = await busyGatewayOutcome(error, options.config);
    if (outcome === undefined) throw error;
    if (outcome.kind === 'fail') throw outcome.error;
    console.log(`local-decider: ${outcome.message}`);
    return process.exit(0);
  }
}

async function gatewayService(ctx: Context, action: string): Promise<void> {
  const manager = detectManager();
  if (action === 'start' || action === 'restart') {
    await startGatewayService(ctx, manager, action);
    return;
  }
  if (action === 'stop') {
    console.log(stopService(manager, ctx.paths));
    return;
  }
  if (action === 'uninstall') {
    console.log(uninstallService(manager, ctx.paths));
    return;
  }
  const health = await client(ctx, 2000).health();
  console.log(`service (${manager}): ${serviceState(manager, ctx.paths)}`);
  console.log(
    `gateway ${configuredGatewayUrl(ctx.config, process.env['LOCAL_DECIDER_URL'])}: ${health === null ? 'unreachable' : JSON.stringify(health)}`,
  );
  for (const line of healthSummaryLines(health)) console.log(line);
  if (health !== null) {
    const status = await gatewayFetch(ctx, '/v1/status', { timeoutMs: 2000 });
    if (status.ok) console.log(`gateway status: ${JSON.stringify(await status.json())}`);
  }
  const stale = staleServiceExec(manager);
  if (stale !== undefined) console.log(stale);
}

async function startGatewayService(
  ctx: Context,
  manager: ReturnType<typeof detectManager>,
  action: 'start' | 'restart',
): Promise<void> {
  if (manager !== 'pidfile') {
    console.log(startService(manager, ctx.paths, action === 'restart'));
    return;
  }
  if (action === 'restart' && !(await restartPidfileGateway(ctx))) return;
  clearGatewayStopped(ctx.paths);
  const ensured = await ensureGateway({ paths: ctx.paths, config: ctx.config, force: true });
  printEnsure(ensured, false);
  process.exitCode = ensureExitCode(ensured);
}

async function restartPidfileGateway(ctx: Context): Promise<boolean> {
  stopService('pidfile', ctx.paths);
  if (await waitForGatewayExit(ctx.config)) return true;
  printEnsure(
    { listener: 'failed', engine: null, message: 'gateway did not stop within 5 seconds' },
    false,
  );
  process.exitCode = 1;
  return false;
}

async function waitForGatewayExit(config: GatewayConfig): Promise<boolean> {
  const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  const formattedHost = host.includes(':') ? `[${host}]` : host;
  const url = `http://${formattedHost}:${String(config.port)}/health`;
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    try {
      await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(250) });
    } catch {
      return true;
    }
    await sleep(100);
  }
  return false;
}

function printEnsure(outcome: Awaited<ReturnType<typeof ensureGateway>>, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(outcome));
    return;
  }
  const engineSummary =
    outcome.engine === null
      ? ''
      : `; engine ${outcome.engine.status}/${outcome.engine.engineState ?? 'unknown'}${outcome.engine.detail === null ? '' : `: ${outcome.engine.detail}`}`;
  console.log(
    `${outcome.listener}: ${outcome.message}${engineSummary}`.replaceAll(/[\r\n\t]+/g, ' '),
  );
}

async function gatewayEnsure(ctx: Context): Promise<void> {
  const { values } = parseArgs({
    args: [...ctx.args],
    options: {
      url: { type: 'string' },
      timeout: { type: 'string' },
      force: { type: 'boolean' },
      json: { type: 'boolean' },
    },
  });
  const timeoutSeconds = Number(values.timeout ?? 30);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0) {
    throw new UsageError('gateway ensure --timeout must be a non-negative number of seconds');
  }
  const endpointOverride = values.url ?? process.env['LOCAL_DECIDER_URL']?.trim();
  const outcome = await ensureGateway({
    paths: ctx.paths,
    config: ctx.config,
    ...(endpointOverride === undefined || endpointOverride === '' ? {} : { url: endpointOverride }),
    timeoutSeconds,
    ...(values.force === undefined ? {} : { force: values.force }),
  });
  printEnsure(outcome, values.json === true);
  process.exitCode = ensureExitCode(outcome);
}

/**
 * FastFlowLM is installed by the user (dnf, apt or the upstream installer), never downloaded by
 * local-decider: find their `flm`, check the NPU and pull the decision model.
 */
function installFastFlowLM(ctx: Context, model: string | undefined, noDownload: boolean): void {
  const flm = toolchain(ctx.config, ctx.paths).flm;
  if (flm === undefined) {
    console.error(
      `FastFlowLM not found on PATH. Install it with your package manager or from ${FLM_INSTALL_URL},\n` +
        'or set tools.flm in config.yaml, then run this again.',
    );
    process.exitCode = 1;
    return;
  }
  console.log(`Using FastFlowLM at ${flm}`);
  runFlmStep(flm, ['validate']);
  if (!noDownload) {
    runFlmStep(flm, ['pull', model ?? DEFAULT_FLM_MODEL]);
  }
  console.log(
    'Switch to it: Settings → Local decider, or POST /v1/engine {"engine":"fastflowlm","model":"d3:nano"}',
  );
}

async function listEngines(ctx: Context): Promise<void> {
  const url = configuredGatewayUrl(ctx.config, process.env['LOCAL_DECIDER_URL']);
  const response = await gatewayFetch(ctx, '/v1/engines', { timeoutMs: 5000 }).catch(() => null);
  if (response?.status === 401) {
    console.error(refusedMessage(ctx));
    process.exitCode = 1;
    return;
  }
  if (response === null || !response.ok) {
    console.error(`gateway unreachable at ${url}`);
    process.exitCode = 1;
    return;
  }
  const payload: unknown = await response.json().catch(() => null);
  if (payload === null) {
    console.error(`gateway unreachable at ${url}`);
    process.exitCode = 1;
    return;
  }
  console.log(formatEngineList(payload));
}

function printSelectionResult(
  result: Exclude<Awaited<ReturnType<GatewayClient['selectEngine']>>, null>,
  engineName: string,
  model: string,
): void {
  if (result.status < 200 || result.status >= 300) {
    return printGatewayError(result.body);
  }
  const body = responseRecord(result.body);
  const selectedEngine = selectionValue(body, 'engine', engineName);
  const selectedModel = selectionValue(body, 'model', model);
  console.log(`selected ${selectedEngine} ${selectedModel}`);
}

function responseRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function selectionValue(body: Record<string, unknown>, key: string, fallback: string): string {
  const value = body[key];
  return typeof value === 'string' ? value : fallback;
}

function printGatewayError(value: unknown): void {
  const body = responseRecord(value);
  const error = body['error'];
  console.error(typeof error === 'string' ? error : JSON.stringify(body));
  process.exitCode = 1;
}

async function useEngine(ctx: Context, args: readonly string[]): Promise<void> {
  const command = parseUseCommand(args);
  if (command.kind !== 'engine') {
    const outcome = await runPolicyUse(client(ctx, 30_000), command, {
      url: configuredGatewayUrl(ctx.config, process.env['LOCAL_DECIDER_URL']),
      refused: refusedMessage(ctx),
    });
    if (outcome.ok) {
      console.log(outcome.message);
    } else {
      console.error(outcome.message);
      process.exitCode = 1;
    }
    return;
  }
  const selection = {
    engine: command.engine,
    model: command.model,
    ...(command.device === undefined ? {} : { device: command.device }),
  };
  const result = await client(ctx, 30_000).selectEngine(selection);
  if (result === null) {
    console.error(
      `gateway unreachable at ${configuredGatewayUrl(ctx.config, process.env['LOCAL_DECIDER_URL'])}`,
    );
    process.exitCode = 1;
    return;
  }
  printSelectionResult(result, selection.engine, selection.model);
}

/** The ranked recommendation for a fresh install; undefined when config already chose. */
async function autoInstallInput(ctx: Context, host: HostInfo): Promise<AutoInstall | undefined> {
  if (configIsExplicit(ctx.config)) {
    return undefined;
  }
  const capabilities = await probeHostCapabilities({ strandsDecider: strandsBinary(ctx.paths) });
  const llama = llamaEngineConfig(ctx.config);
  const installed = new Set<string>();
  if (
    llama.url !== undefined ||
    effectiveLlamaBinary(llama, toolchain(ctx.config, ctx.paths)) !== undefined
  ) {
    installed.add('llama-vulkan');
  }
  const ranking = rankEngines({
    host,
    capabilities,
    engines: ENGINES,
    installed,
    explicit: null,
  });
  return { ranking };
}

/**
 * The strands-decider flavor for an install that has an explicit config (so no ranking) and no
 * `--flavor`: chosen from the hardware instead of defaulting to cpu.
 */
async function explicitFlavorChoice(
  ctx: Context,
  host: HostInfo,
  args: readonly string[],
): Promise<FlavorChoice | undefined> {
  if (!configIsExplicit(ctx.config) || !wantsFlavorProbe(args, ctx.config.engine.type)) {
    return undefined;
  }
  const capabilities = needsHardwareProbe(host)
    ? await probeHostCapabilities({ strandsDecider: strandsBinary(ctx.paths) })
    : undefined;
  return flavorFromHardware(host, capabilities);
}

async function installEngine(ctx: Context, args: readonly string[]): Promise<void> {
  const host = hostInfo();
  const auto = await autoInstallInput(ctx, host);
  const hardware = auto === undefined ? await explicitFlavorChoice(ctx, host, args) : undefined;
  const plan = planInstall(
    args,
    host,
    ctx.config.engine.type,
    ctx.config.engine.model,
    auto,
    hardware,
  );
  if (plan.reason !== undefined) {
    console.log(plan.reason);
  }
  if (plan.engine === 'fastflowlm') {
    installFastFlowLM(ctx, plan.model, plan.noDownload);
    return;
  }
  if (plan.engine === 'llama-vulkan') {
    await installLlamaVulkan(ctx, plan.model, plan.noDownload);
    return;
  }
  // A running gateway restarts its engine on the new venv before the old one is deleted.
  await installStrandsVenv(ctx.paths, plan.flavor, { afterSwap: () => restartRunningEngine(ctx) });
  console.log(`strands-decider engine installed (${plan.flavor}) under ${ctx.paths.venvs}`);
  if (plan.model !== undefined) {
    downloadStrandsWeights(ctx.paths, plan.model);
  }
  reportDeviceChange(ctx.paths, plan.flavor, host.platform);
}

/**
 * A running gateway still has the replaced venv's engine loaded: restart it on the new one.
 * Best effort; a gateway that is not running picks the new venv up when it starts.
 */
async function restartRunningEngine(ctx: Context): Promise<void> {
  try {
    const res = await gatewayFetch(ctx, '/v1/engine/restart', {
      method: 'POST',
      body: '{}',
      timeoutMs: 3000,
    });
    if (res.ok) {
      console.log("restarted the running gateway's engine on the new install");
    } else if (res.status === 404) {
      console.log('restart the gateway to use the new engine: local-decider gateway restart');
    }
  } catch {
    // No gateway running: nothing to restart.
  }
}

/** `doctor`: engine problems with the command that fixes each, even with the gateway down. */
async function doctor(ctx: Context): Promise<void> {
  const health = (await client(ctx, 2000).health()) as Record<string, unknown> | null;
  const result = doctorFindings({
    config: ctx.config,
    paths: ctx.paths,
    tools: toolchain(ctx.config, ctx.paths),
    host: hostInfo(),
    health,
    gatewayUrl: configuredGatewayUrl(ctx.config, process.env['LOCAL_DECIDER_URL']),
    service: staleService(detectManager()),
  });
  if (ctx.args.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatDoctor(result));
  }
  if (result.findings.some((f) => f.level === 'error')) process.exitCode = 1;
}

/** Align the configured device with the installed flavor; a failure only warns. */
function reportDeviceChange(paths: Paths, flavor: InstallFlavor, platform: NodeJS.Platform): void {
  try {
    const notice = reconcileDevice(paths, flavor, platform);
    if (notice !== undefined) console.log(notice);
  } catch (error) {
    console.warn(
      `could not check the configured device against the ${flavor} flavor: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function llamaBinaryHint(config: GatewayConfig, binary: string | undefined): string {
  if (binary !== undefined) return `Using llama-server at ${binary}`;
  const engineConfig = llamaEngineConfig(config);
  if (engineConfig.binary !== undefined) {
    return `Configured engines.llama-vulkan.binary is not executable; install llama.cpp with Vulkan support (${LLAMA_INSTALL_URL}) or correct the path`;
  }
  return `llama-server not found; install llama.cpp with Vulkan support (${LLAMA_INSTALL_URL}) or set engines.llama-vulkan.binary`;
}

async function installLlamaVulkan(
  ctx: Context,
  model: string | undefined,
  noDownload: boolean,
): Promise<void> {
  const tools = toolchain(ctx.config, ctx.paths);
  const binary = effectiveLlamaBinary(llamaEngineConfig(ctx.config), tools);
  console.log(llamaBinaryHint(ctx.config, binary));
  let vulkan = false;
  if (binary !== undefined) {
    try {
      const devices = await probe(binary, ['--list-devices'], tools.env);
      vulkan = hasVulkanDevice(devices);
      if (!vulkan) console.warn(`${binary} lists no Vulkan device; a Vulkan build is required`);
    } catch (error) {
      console.warn(
        `${binary} could not list devices: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const id = model ?? DEFAULT_LLAMA_MODEL;
  if (!noDownload) {
    const path = await installLlamaModel(ctx.paths, id, (fraction) => {
      process.stderr.write(`\r${(fraction * 100).toFixed(0)}%`);
    });
    process.stderr.write('\n');
    console.log(`Installed ${id} at ${path}`);
  }
  if (binary === undefined) {
    console.log(
      `Install a Vulkan-enabled llama-server from ${LLAMA_INSTALL_URL}, set its path, then select llama-vulkan.`,
    );
  } else if (vulkan) {
    console.log('Select llama-vulkan in Settings → Local decider when the model is ready.');
  } else {
    console.log('Install a Vulkan-enabled llama-server, set its path, then select llama-vulkan.');
  }
}

async function engine(ctx: Context): Promise<void> {
  const [sub, ...rest] = ctx.args;
  if (sub === 'list') {
    return listEngines(ctx);
  }
  if (sub === 'use') {
    return useEngine(ctx, rest);
  }
  if (sub === 'configure') {
    console.log(configureEngine(ctx.paths, rest));
    return;
  }
  if (sub === 'install') {
    return installEngine(ctx, rest);
  }
  throw new UsageError();
}

function parseInput(args: readonly string[]): DecideRequest['input'] {
  const { values, positionals } = parseArgs({
    args: [...args],
    options: { input: { type: 'string' } },
    allowPositionals: true,
  });
  const input = values.input === undefined ? {} : parseInputJson(values.input);
  for (const pair of positionals) {
    const eq = pair.indexOf('=');
    if (eq <= 0) {
      throw new UsageError();
    }
    input[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return input;
}

async function decide(ctx: Context): Promise<void> {
  const [policy, ...rest] = ctx.args;
  if (policy === undefined) {
    throw new UsageError();
  }
  const result = await client(ctx, ctx.config.decisionTimeoutMs).decide(policy, {
    harness: 'cli',
    input: parseInput(rest),
  });
  if (result === null) {
    throw new Error(
      `no decision: gateway at ${configuredGatewayUrl(ctx.config, process.env['LOCAL_DECIDER_URL'])} unreachable or returned an error`,
    );
  }
  console.log(JSON.stringify(result, null, 2));
}

async function stats(ctx: Context): Promise<void> {
  const { values } = parseArgs({
    args: [...ctx.args],
    options: { json: { type: 'boolean' }, scope: { type: 'string' }, days: { type: 'string' } },
  });
  if (values.scope !== undefined && !(SCOPES as readonly string[]).includes(values.scope)) {
    throw new SettingsUsageError(`scope must be one of ${SCOPES.join(', ')}`);
  }
  const window = parseDays(values.days, ctx.config.logs.retainDays);
  if ('error' in window) {
    throw new SettingsUsageError(window.error);
  }
  const result = runStatsFromFile(ctx.paths, {
    days: window.days,
    scope: values.scope as Scope | undefined,
    pricing: ctx.config.pricing,
    policies: loadPolicies(ctx.config, policyDirs(ctx.config, ctx.paths)),
  });
  console.log(values.json === true ? JSON.stringify(result, null, 2) : formatStats(result));
}

async function calibrateCommand(ctx: Context): Promise<void> {
  const { values } = parseArgs({ args: [...ctx.args], options: { json: { type: 'boolean' } } });
  const loadedPolicies = loadPolicies(ctx.config, policyDirs(ctx.config, ctx.paths));
  const results = calibrateFromFile(ctx.paths, loadedPolicies);
  console.log(values.json === true ? JSON.stringify(results, null, 2) : formatCalibration(results));
}

function checkPolicy(file: string): void {
  const policy = loadPolicyFile(file);
  const variant = policy.variantOf === undefined ? '' : `, variant of ${policy.variantOf}`;
  console.log(
    `${file}: ok (${policy.id}${variant}, ${String(Object.keys(policy.questions).length)} questions, ${String(policy.rules.length)} rules)`,
  );
}

/** POST a control route and print the answer; a gateway error becomes the exit message. */
async function gatewayPost(ctx: Context, path: string, body: unknown): Promise<void> {
  const res = await gatewayFetch(ctx, path, {
    method: 'POST',
    body: JSON.stringify(body),
    timeoutMs: 10_000,
  });
  if (res.status === 401) throw new Error(refusedMessage(ctx));
  const answer: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const message = (answer as { error?: unknown } | null)?.error;
    throw new Error(
      typeof message === 'string' ? message : `gateway answered ${String(res.status)}`,
    );
  }
  console.log(JSON.stringify(answer, null, 2));
}

type PolicySubcommand = (
  ctx: Context,
  first: string | undefined,
  second: string | undefined,
) => Promise<void>;

function requiredPolicyArg(value: string | undefined): string {
  if (value === undefined) {
    throw new UsageError();
  }
  return value;
}

const DEFAULT_MIN_PASS = 0.8;

function parseMinPass(value: string | undefined): number {
  if (value === undefined) {
    return DEFAULT_MIN_PASS;
  }
  const minPass = value.trim() === '' ? Number.NaN : Number(value);
  if (!(minPass >= 0 && minPass <= 1)) {
    throw new SettingsUsageError('--min-pass must be a number between 0 and 1');
  }
  return minPass;
}

async function evalPolicy(
  ctx: Context,
  policy: string | undefined,
  file: string | undefined,
): Promise<void> {
  const { values } = parseArgs({
    args: ctx.args.slice(1),
    options: { 'strict': { type: 'boolean' }, 'min-pass': { type: 'string' } },
    allowPositionals: true,
  });
  const minPass = parseMinPass(values['min-pass']);
  const path = requiredPolicyArg(file);
  const policyId = requiredPolicyArg(policy);
  const cases = parseEvalCases(readFileSync(path, 'utf8'), path);
  const gw = client(ctx, ctx.config.decisionTimeoutMs);
  try {
    const firstQuestionOf = cases.some((c) => c.expectAnswer !== undefined)
      ? firstQuestions(await fetchPolicies(ctx))
      : undefined;
    const results = await runPolicyEval(
      policyId,
      cases,
      (id, request) => gw.decide(id, request),
      console.log,
      firstQuestionOf,
    );
    const summary = scoreEval(results, { minPass: () => minPass });
    console.log(formatEvalSummary(summary));
    if (values.strict === true && !summary.passed) {
      process.exitCode = 1;
    }
  } catch (error) {
    if (!(error instanceof EvalPolicyOffError)) throw error;
    console.error(error.message);
    if (values.strict === true) process.exitCode = 1;
  }
}

async function promptPolicy(ctx: Context, policy: string | undefined): Promise<void> {
  const loaded = loadPolicies(ctx.config, policyDirs(ctx.config, ctx.paths));
  process.stdout.write(authoringPrompt(policy ?? 'routing', loaded, ctx.paths));
}

async function listPolicies(ctx: Context): Promise<void> {
  console.log(JSON.stringify(await fetchPolicies(ctx), null, 2));
}

const POLICY_SUBCOMMANDS: Readonly<Record<string, PolicySubcommand>> = {
  check: async (_ctx, first) => checkPolicy(requiredPolicyArg(first)),
  eval: evalPolicy,
  prompt: promptPolicy,
  use: async (ctx, first, second) =>
    console.log(useVariant(ctx.paths, requiredPolicyArg(first), requiredPolicyArg(second))),
  mode: async (ctx, first, second) => {
    const { values } = parseArgs({
      args: ctx.args.slice(1),
      options: { scope: { type: 'string' } },
      allowPositionals: true,
    });
    console.log(
      setMode(ctx.paths, requiredPolicyArg(first), requiredPolicyArg(second), values.scope),
    );
  },
  reload: async (ctx) => gatewayPost(ctx, '/v1/policies/reload', {}),
};

async function policies(ctx: Context): Promise<void> {
  const [sub, first, second] = ctx.args;
  if (sub === undefined) {
    return listPolicies(ctx);
  }
  const handler = POLICY_SUBCOMMANDS[sub];
  if (handler === undefined) {
    throw new UsageError();
  }
  await handler(ctx, first, second);
}

async function benchCmd(ctx: Context): Promise<void> {
  process.exitCode = await runBench({
    args: ctx.args,
    url: configuredGatewayUrl(ctx.config, process.env['LOCAL_DECIDER_URL']),
    request: (path, init) => gatewayFetch(ctx, path, init),
    refused: `local-decider: ${refusedMessage(ctx)}`,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    onInterrupt: (handler) => {
      process.on('SIGINT', handler);
      return () => process.off('SIGINT', handler);
    },
    exit: (code) => process.exit(code),
  });
}

async function mcp(ctx: Context): Promise<void> {
  if (ctx.args.includes('--isolated')) {
    await runIsolatedMcp(ctx);
    return;
  }
  process.title = 'local-decider mcp';
  await serveMcpStdio(
    stdioBackend({
      request: (path, init) =>
        gatewayFetch(ctx, path, { ...init, clientId: `mcp/${GATEWAY_VERSION}`, control: false }),
      listPolicies: async () => parseMcpPolicies(await fetchPolicies(ctx)),
      decisionTimeoutMs: ctx.config.decisionTimeoutMs,
      refused: BEARER_REFUSED,
      // Read once: restart the agent's MCP server after `config mcp-classify on|off`.
      classify: ctx.config.mcp.classify,
    }),
  );
}

/** `classify`: one question about one text; prints the classify view as JSON. */
async function classify(ctx: Context): Promise<void> {
  if (ctx.args.includes('--help') || ctx.args.includes('-h')) {
    console.log(CLASSIFY_HELP);
    return;
  }
  const request = await parseClassifyArgs(ctx.args, () => readStdin());
  const view = await fetchClassification(
    (path, init) => gatewayFetch(ctx, path, { ...init, control: false }),
    request,
    ctx.config.decisionTimeoutMs,
    BEARER_REFUSED,
  );
  console.log(JSON.stringify(view, null, 2));
}

async function dispatch(command: string, ctx: Context): Promise<void> {
  if (command === 'gateway') {
    const [action, ...rest] = ctx.args;
    if (action === 'run') {
      return gatewayRun({ ...ctx, args: rest });
    }
    if (action === 'ensure') {
      return gatewayEnsure({ ...ctx, args: rest });
    }
    if (
      action === 'start' ||
      action === 'restart' ||
      action === 'stop' ||
      action === 'status' ||
      action === 'uninstall'
    ) {
      return gatewayService(ctx, action);
    }
    throw new UsageError();
  }
  const commands: Record<string, (ctx: Context) => Promise<void>> = {
    engine,
    doctor,
    decide,
    classify,
    stats,
    calibrate: calibrateCommand,
    explain: async (c) => console.log(explainCommand(c)),
    review: async (c) => console.log(reviewCommand(c)),
    label: async (c) =>
      console.log(
        await labelCommand({
          ...c,
          url: configuredGatewayUrl(c.config, process.env['LOCAL_DECIDER_URL']),
          isTty: process.stdin.isTTY && process.stderr.isTTY,
        }),
      ),
    logs: async (c) => logsCommand(c.paths, c.args),
    policies,
    bench: benchCmd,
    mcp,
    config: async (c) =>
      c.args[0] === 'reload'
        ? gatewayPost(c, '/v1/config/reload', {})
        : console.log(configCommand(c.paths, c.args)),
    routing: async (c) => console.log(routingCommand(c.paths, c.args)),
  };
  const handler = commands[command];
  if (handler === undefined) {
    throw new UsageError();
  }
  return handler(ctx);
}

/** `gateway run` loads the launchd agent's env file before paths and config: it may set them. */
function commandArgs(command: string, args: readonly string[]): readonly string[] {
  return command === 'gateway' && args[0] === 'run' ? takeEnvFileArg(args) : args;
}

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...args] = argv;
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    console.log(USAGE);
    return;
  }
  if (command === '--version' || command === '-v' || command === 'version') {
    console.log(GATEWAY_VERSION);
    return;
  }
  try {
    const rest = commandArgs(command, args);
    const paths = resolvePaths();
    await dispatch(command, { paths, config: loadConfig(paths), args: rest });
  } catch (error) {
    if (error instanceof EngineInstallUsageError) {
      console.error(`local-decider: ${error.message}`);
      process.exitCode = error.exitCode;
      return;
    }
    if (error instanceof UsageError || error instanceof SettingsUsageError) {
      console.error(error.message === '' ? USAGE : `local-decider: ${error.message}`);
      process.exitCode = 2;
      return;
    }
    console.error(`local-decider: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

await main(process.argv.slice(2));
