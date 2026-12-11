import { parseArgs } from 'node:util';

import { UsageError } from './cli-support.ts';
import type { GatewayConfig } from './config.ts';
import { DEVICES, type Device } from './engines/descriptor.ts';
import { LLAMA_MODEL_IDS } from './engines/llama/models.ts';
import {
  ISOLATED_ENGINES,
  MODEL_ID,
  MODEL_ID_MAX,
  type IsolatedEngine,
} from './isolated-contract.ts';
import { IsolatedLifecycle } from './isolated-lifecycle.ts';
import { startIsolatedEmbedded, type IsolatedFlags } from './isolated.ts';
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

/**
 * Why a llama-vulkan model id cannot start, or null when the catalogue has it. Never echoes an id
 * that is not a model id.
 */
export function llamaModelRefusal(model: string): string | null {
  if ((LLAMA_MODEL_IDS as readonly string[]).includes(model)) {
    return null;
  }
  return isModelId(model) ? `unknown llama-vulkan model "${model}"` : 'invalid model';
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

function checkModel(engine: string | undefined, model: string, device: string | undefined): void {
  if (device !== undefined && engine === 'llama-vulkan') {
    throw new UsageError('--device is not supported with llama-vulkan');
  }
  if (!isModelId(model)) {
    throw new UsageError('--model is not a model id');
  }
  const refusal = engine === 'llama-vulkan' ? llamaModelRefusal(model) : null;
  if (refusal !== null) {
    throw new UsageError(refusal);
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

function logLine(line: string): void {
  console.error(line);
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n', 1)[0] ?? '';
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
  startup.catch((error: unknown) => {
    // An abort once stopping began (the client left) is a clean stop, not a failure.
    if (lifecycle.stopping) {
      return;
    }
    logLine(`local-decider: ${firstLine(error)}`);
    void lifecycle.stop('startup failed', error instanceof UsageError ? 2 : 1);
  });
  const backend = startup.then((session) =>
    abortableBackend(
      {
        ...deciderBackend(session.embedded.decider, { classify: session.classify }),
        models: session.models,
      },
      lifecycle.signal,
    ),
  );
  try {
    const server = await serveMcpStdio(
      gatedBackend(backend, { classify: ctx.config.mcp.classify || flags.classify, models: true }),
      { onClose: () => void lifecycle.stop('client closed', 0) },
    );
    lifecycle.own(() => server.close());
  } catch (error) {
    logLine(`local-decider: ${firstLine(error)}`);
    void lifecycle.stop('connect failed', 1);
  }
}
