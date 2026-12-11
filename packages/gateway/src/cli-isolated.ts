import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { UsageError } from './cli-support.ts';
import type { GatewayConfig } from './config.ts';
import { DEVICES, type Device } from './engines/descriptor.ts';
import {
  ISOLATED_ENGINES,
  MODEL_ID,
  MODEL_ID_MAX,
  type IsolatedEngine,
} from './isolated-contract.ts';
import { IsolatedLifecycle } from './isolated-lifecycle.ts';
import {
  catalogEngineOf,
  LLAMA_DEVICE_REFUSED,
  startIsolatedEmbedded,
  type IsolatedFlags,
} from './isolated.ts';
import { abortableBackend, deciderBackend, gatedBackend, serveMcpStdio } from './mcp.ts';
import type { Paths } from './paths.ts';
import { installProcessGuards } from './process-guards.ts';

export interface IsolatedMcpContext {
  readonly paths: Paths;
  readonly config: GatewayConfig;
  readonly args: readonly string[];
}

const OPTIONS = {
  isolated: { type: 'boolean' },
  classify: { type: 'boolean' },
  engine: { type: 'string' },
  model: { type: 'string' },
  device: { type: 'string' },
} as const;

function isIsolatedEngine(value: string): value is IsolatedEngine {
  return (ISOLATED_ENGINES as readonly string[]).includes(value);
}

function isDevice(value: string): value is Device {
  return (DEVICES as readonly string[]).includes(value);
}

function isModelId(value: string): boolean {
  return value.length <= MODEL_ID_MAX && MODEL_ID.test(value);
}

function parseFlags(
  args: readonly string[],
): ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>> {
  try {
    return parseArgs({ args: [...args], options: OPTIONS, strict: true, allowPositionals: false });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

function checkEngineAndDevice(engine: string | undefined, device: string | undefined): void {
  if (engine !== undefined && !isIsolatedEngine(engine)) {
    throw new UsageError(`--engine must be ${ISOLATED_ENGINES.join(' or ')}`);
  }
  if (device !== undefined && !isDevice(device)) {
    throw new UsageError(`--device must be one of ${DEVICES.join(', ')}`);
  }
}

/**
 * A device against the engine given or, without one, the engine whose catalogue has the model. A
 * model id no catalogue has is the startup's to refuse.
 */
function checkModel(engine: string | undefined, model: string, device: string | undefined): void {
  if (!isModelId(model)) {
    throw new UsageError('--model is not a model id');
  }
  if (device !== undefined && (engine ?? catalogEngineOf(model)) === 'llama-vulkan') {
    throw new UsageError(LLAMA_DEVICE_REFUSED);
  }
}

/**
 * The flags of `mcp --isolated`. Every refusal is a `UsageError`, raised before anything is
 * started or probed: an engine outside `ISOLATED_ENGINES` never reaches the engine control.
 */
export function parseIsolatedMcpArgs(args: readonly string[]): IsolatedFlags {
  const { values } = parseFlags(args);
  const { engine, model, device } = values;
  checkEngineAndDevice(engine, device);
  if (model === undefined) {
    if (engine !== undefined || device !== undefined) {
      throw new UsageError('--engine and --device need --model');
    }
  } else {
    checkModel(engine, model, device);
  }
  return {
    engine: engine !== undefined && isIsolatedEngine(engine) ? engine : undefined,
    model,
    device: device !== undefined && isDevice(device) ? device : undefined,
    classify: values.classify === true,
  };
}

/** How long a startup failure waits for stdin's end, which the transport reads after connecting. */
const CLOSE_GRACE_MS = 100;

function logLine(line: string): void {
  console.error(line);
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n', 1)[0] ?? '';
}

/** Settles once the transport has connected and had a moment to see a stdin that already ended. */
async function settleInput(connected: Promise<unknown>): Promise<void> {
  await connected.catch(() => undefined);
  await sleep(CLOSE_GRACE_MS);
}

/**
 * Stops the session when its startup fails, unless stopping already began (the client left, so
 * the abort is a clean stop). A refusal can settle before the transport has read stdin, so it
 * waits for `inputChecked` (the connection and a moment more): a client that already left is seen
 * leaving first. Resolves once the failure is handled, so the stop starts before the client can
 * hear of the failure and leave in answer to it.
 */
async function stopOnStartupFailure(
  startup: Promise<unknown>,
  inputChecked: Promise<unknown>,
  lifecycle: IsolatedLifecycle,
): Promise<void> {
  try {
    await startup;
  } catch (error) {
    const usage = error instanceof UsageError;
    if (!usage) {
      await inputChecked;
    }
    if (lifecycle.stopping) {
      return;
    }
    logLine(`local-decider: ${firstLine(error)}`);
    void lifecycle.stop('startup failed', usage ? 2 : 1);
  }
}

/**
 * `local-decider mcp --isolated`: an MCP server on stdio with its own listener-free gateway on
 * private state. stdout carries only MCP frames; every diagnostic goes to stderr. The tools are
 * listed at once and their calls wait for the startup; the client leaving stops everything.
 */
export async function runIsolatedMcp(ctx: IsolatedMcpContext): Promise<void> {
  if (process.platform === 'win32') {
    throw new UsageError('isolated mode is not supported on Windows');
  }
  const flags = parseIsolatedMcpArgs(ctx.args);
  process.title = 'local-decider mcp';
  const lifecycle = new IsolatedLifecycle({
    end: (code) => process.exit(code),
    log: logLine,
  });
  lifecycle.install(process);
  installProcessGuards({
    proc: process,
    log: logLine,
    exit: (code) => void lifecycle.stop('uncaught exception', code),
  });
  const startup = startIsolatedEmbedded(ctx.paths, ctx.config, flags, lifecycle, {
    env: process.env,
  });
  const inputChecked = Promise.withResolvers<void>();
  const handled = stopOnStartupFailure(startup, inputChecked.promise, lifecycle);
  // A failure reaches the client only once it is handled.
  const backend = handled.then(async () => {
    const session = await startup;
    return abortableBackend(
      {
        ...deciderBackend(session.embedded.decider, { classify: session.classify }),
        models: session.models,
      },
      lifecycle.signal,
    );
  });
  const connected = serveMcpStdio(
    gatedBackend(backend, { classify: ctx.config.mcp.classify || flags.classify, models: true }),
    { onClose: () => void lifecycle.stop('client closed', 0) },
  );
  void settleInput(connected).then(inputChecked.resolve);
  try {
    const server = await connected;
    lifecycle.own(() => server.close());
  } catch (error) {
    logLine(`local-decider: ${firstLine(error)}`);
    void lifecycle.stop('connect failed', 1);
  }
}
