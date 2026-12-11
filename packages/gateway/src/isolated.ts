import { closeSync, constants, fstatSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { totalmem } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { UsageError } from './cli-support.ts';
import { MemoryConfigStore } from './config-file.ts';
import { engineDefaults, parseConfig, type GatewayConfig } from './config.ts';
import {
  EngineControl,
  type EngineControlOptions,
  type EngineSelection,
  type SelectGuard,
} from './engine-control.ts';
import { configTokenEnvNames, ENGINE_ENV_ALLOW } from './engines/child-env.ts';
import { reapChildren, sealChildren } from './engines/child-reaper.ts';
import type { Device } from './engines/descriptor.ts';
import { allModels } from './engines/registry.ts';
import {
  IDLE_UNLOAD_CAP_MINUTES,
  ISOLATED_ENGINES,
  IsolatedRefusal,
  type IsolatedEngine,
  type McpModels,
} from './isolated-contract.ts';
import { isolatedBudgetBytes, isolatedModels, isolatedRefusal } from './isolated-models.ts';
import type { Paths } from './paths.ts';
import { loadPolicies, policyDirs } from './policies.ts';
import { ensurePrivateDirectory, ensurePrivatePaths } from './private-paths.ts';
import { startEmbedded, type Embedded } from './runtime.ts';

export interface IsolatedFlags {
  readonly engine?: IsolatedEngine | undefined;
  readonly model?: string | undefined;
  readonly device?: Device | undefined;
  readonly classify: boolean;
}

/** What T8's IsolatedLifecycle offers; declared here so this file does not import T8. */
export interface IsolatedOwner {
  readonly signal: AbortSignal;
  own(close: () => Promise<void>): void;
  final(run: () => void): void;
}

export interface IsolatedSeams {
  /** Production passes process.env, which is scrubbed in place. Tests pass a copy. */
  readonly env: NodeJS.ProcessEnv;
  /** Physical memory the budget is a share of; default `totalmem()`. */
  readonly totalBytes?: number;
  /** Tests: fake engines. */
  readonly create?: EngineControlOptions['create'];
  readonly installed?: EngineControlOptions['installed'];
  readonly capabilities?: EngineControlOptions['capabilities'];
}

/** A private state directory and the identity it had when created. */
export interface StateDir {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

export interface IsolatedSession {
  readonly embedded: Embedded;
  readonly models: McpModels;
  readonly classify: boolean;
  readonly stateDir: string;
}

const SHARED_DEFAULT_REFUSED =
  'the shared default model cannot run in isolated mode; pass --engine and --model';

/** Secrets and network settings an isolated gateway and its engines never see. */
const WITHHELD = [
  'LOCAL_DECIDER_TOKEN',
  'LM_API_TOKEN',
  'HF_TOKEN',
  'HUGGING_FACE_HUB_TOKEN',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
];

/** Engine config keys that point at a server the isolated gateway does not run. */
const REMOTE_KEYS: ReadonlySet<string> = new Set(['url', 'tokenEnv']);

const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

function isIsolatedEngine(engine: unknown): engine is IsolatedEngine {
  return (ISOLATED_ENGINES as readonly unknown[]).includes(engine);
}

function withoutKeys(block: object, keys: ReadonlySet<string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(block).filter(([key]) => !keys.has(key)));
}

/** The selection named by `--model` (and `--engine`, `--device`). */
function flaggedSelection(model: string, flags: IsolatedFlags): EngineSelection {
  const engine =
    flags.engine ??
    allModels().find((entry) => entry.id === model && isIsolatedEngine(entry.engine))?.engine;
  if (engine === undefined) throw new UsageError(`unknown model ${model}; pass --engine`);
  return {
    engine,
    model,
    device: engine === 'strands-decider' ? (flags.device ?? 'auto') : null,
  };
}

/** The shared gateway's default model, when an isolated gateway may run it. */
function seedSelection(seed: GatewayConfig): EngineSelection {
  const { selection, engine: block } = seed;
  if (selection?.mode === 'auto') throw new UsageError(SHARED_DEFAULT_REFUSED);
  const manual = selection?.engine !== undefined && selection.model !== undefined;
  const engine = manual ? selection.engine : block.type;
  const model = manual ? selection.model : block.model;
  if (!isIsolatedEngine(engine) || engine === undefined || model === undefined) {
    throw new UsageError(SHARED_DEFAULT_REFUSED);
  }
  if (engine === 'llama-vulkan') return { engine, model, device: null };
  const blockDevice = block.type === 'strands-decider' ? block.device : undefined;
  return {
    engine,
    model,
    device: (manual ? selection.device : undefined) ?? blockDevice ?? 'auto',
  };
}

/** The model an isolated gateway starts with: the flags', else the shared default. Creates nothing. */
export function initialSelection(seed: GatewayConfig, flags: IsolatedFlags): EngineSelection {
  return flags.model === undefined ? seedSelection(seed) : flaggedSelection(flags.model, flags);
}

/**
 * Keep only what an engine child may inherit, minus every token and proxy setting, then force
 * Hugging Face offline. Mutates `env`.
 */
export function scrubEnvironment(env: NodeJS.ProcessEnv, seed: GatewayConfig): void {
  const withheld = new Set([...WITHHELD, ...configTokenEnvNames(seed)]);
  for (const name of Object.keys(env)) {
    const allowed =
      name === 'MISE_DATA_DIR' || ENGINE_ENV_ALLOW.some((pattern) => pattern.test(name));
    if (!allowed || withheld.has(name)) delete env[name];
  }
  env['HF_HUB_OFFLINE'] = '1';
  env['TRANSFORMERS_OFFLINE'] = '1';
}

function createStateDir(parent: string): StateDir {
  ensurePrivateDirectory(parent);
  const path = mkdtempSync(join(parent, 'isolated-'));
  const fd = openSync(path, DIRECTORY_FLAGS);
  try {
    const { dev, ino } = fstatSync(fd);
    return { path, dev, ino };
  } finally {
    closeSync(fd);
  }
}

/** A fresh private directory under `$XDG_RUNTIME_DIR/local-decider`, else `<data>/isolated`. */
export function openStateDir(shared: Paths, env: NodeJS.ProcessEnv): StateDir {
  const runtime = env['XDG_RUNTIME_DIR'];
  const parents = [
    ...(typeof runtime === 'string' && isAbsolute(runtime) ? [join(runtime, 'local-decider')] : []),
    join(shared.data, 'isolated'),
  ];
  for (const parent of parents) {
    try {
      return createStateDir(parent);
    } catch {
      // Try the next parent.
    }
  }
  throw new Error('isolated mode needs a private state directory; none could be created');
}

/** Remove the state dir, only while it is still the directory `openStateDir` created. */
export function removeStateDir(state: StateDir): void {
  try {
    const fd = openSync(state.path, DIRECTORY_FLAGS);
    let same: boolean;
    try {
      const { dev, ino } = fstatSync(fd);
      same = dev === state.dev && ino === state.ino;
    } finally {
      closeSync(fd);
    }
    if (same) rmSync(state.path, { recursive: true, force: true });
  } catch {
    // Gone or replaced: nothing of ours to remove.
  }
}

/** Runtime paths of an isolated gateway: its own state, the shared venvs, engines and models. */
export function isolatedPaths(shared: Paths, state: string): Paths {
  return {
    data: state,
    config: join(state, 'config'),
    logs: join(state, 'logs'),
    run: join(state, 'run'),
    venvs: shared.venvs,
    engines: shared.engines,
    models: shared.models,
  };
}

/** The engine block for `initial`, as EngineControl builds it, without a remote server. */
function isolatedEngineBlock(
  seed: GatewayConfig,
  initial: EngineSelection,
): Record<string, unknown> {
  const base =
    seed.engine.type === initial.engine
      ? seed.engine
      : engineDefaults(initial.engine, initial.model, seed.engines?.[initial.engine]);
  return {
    ...withoutKeys(base, REMOTE_KEYS),
    model: initial.model,
    ...(base.type === 'strands-decider' ? { device: initial.device ?? base.device } : {}),
  };
}

/** The isolated engines' option blocks, without a remote server; undefined when none is set. */
function isolatedEngineOptions(seed: GatewayConfig): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const id of ISOLATED_ENGINES) {
    const block = seed.engines?.[id];
    if (block !== undefined) out[id] = withoutKeys(block, REMOTE_KEYS);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The seed narrowed to one local model, lazily loaded, with no per-policy selections. */
export function isolatedConfig(
  seed: GatewayConfig,
  initial: EngineSelection,
  flags: IsolatedFlags,
): GatewayConfig {
  const engines = isolatedEngineOptions(seed);
  const policies = Object.fromEntries(
    Object.entries(seed.policies).map(([id, settings]) => [
      id,
      withoutKeys(settings, new Set(['selection'])),
    ]),
  );
  return parseConfig({
    ...withoutKeys(seed, new Set(['engines'])),
    engine: isolatedEngineBlock(seed, initial),
    ...(engines === undefined ? {} : { engines }),
    selection: {
      mode: 'manual',
      engine: initial.engine,
      model: initial.model,
      ...(initial.device === null ? {} : { device: initial.device }),
    },
    policies,
    lifecycle: {
      mode: 'lazy',
      idleUnloadMinutes: Math.min(seed.lifecycle.idleUnloadMinutes, IDLE_UNLOAD_CAP_MINUTES),
    },
    mcp: { classify: seed.mcp.classify || flags.classify },
  });
}

function engineControlSeams(seams: IsolatedSeams): Partial<EngineControlOptions> {
  return {
    ...(seams.create === undefined ? {} : { create: seams.create }),
    ...(seams.installed === undefined ? {} : { installed: seams.installed }),
    ...(seams.capabilities === undefined ? {} : { capabilities: seams.capabilities }),
  };
}

/**
 * Start a listener-free gateway on private state with a scrubbed environment. Registers the
 * owner's finals (kill owned engines, flush the log, remove the state dir) before anything that
 * needs them exists. An abort rejects with the signal's `AbortError`.
 */
export async function startIsolatedEmbedded(
  shared: Paths,
  seed: GatewayConfig,
  flags: IsolatedFlags,
  owner: IsolatedOwner,
  seams: IsolatedSeams,
): Promise<IsolatedSession> {
  const initial = initialSelection(seed, flags);
  scrubEnvironment(seams.env, seed);
  owner.final(() => {
    sealChildren();
    reapChildren('SIGKILL');
  });
  let flush: (() => void) | undefined;
  owner.final(() => flush?.());
  const state = openStateDir(shared, seams.env);
  owner.final(() => removeStateDir(state));
  owner.signal.throwIfAborted();

  const paths = isolatedPaths(shared, state.path);
  ensurePrivatePaths(paths);
  const config = isolatedConfig(seed, initial, flags);
  const budget = isolatedBudgetBytes(seed, seams.totalBytes ?? totalmem());
  const guard: SelectGuard = (next, facts) => {
    const refusal = isolatedRefusal(next, facts, budget);
    if (refusal !== null) throw new IsolatedRefusal(refusal);
  };
  const engineControl = new EngineControl({
    store: new MemoryConfigStore(config),
    paths,
    env: seams.env,
    pathsEditable: false,
    selectGuard: guard,
    ...engineControlSeams(seams),
  });
  // The shared policy dirs: nothing under the state dir is read.
  const policies = loadPolicies(config, policyDirs(config, shared));
  const embedded = await startEmbedded({
    config,
    paths,
    engineControl,
    policies,
    admit: async (control) => {
      owner.signal.throwIfAborted();
      guard(initial, await control.candidate(initial));
    },
  });
  flush = () => embedded.flushLog();
  owner.own(() => embedded.close());
  return {
    embedded,
    models: isolatedModels(engineControl, budget),
    classify: config.mcp.classify,
    stateDir: state.path,
  };
}
