import type { SystemOneRequest, SystemOneResponse } from '@ziptie-soft/local-decider-core';
import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import type { Paths } from '../../paths.ts';
import { processTitle } from '../../process-title.ts';
import type { Toolchain } from '../../toolchain.ts';
import type { FailureContext } from '../failure.ts';
import { SupervisedEngine, type ServerSpec } from '../supervised.ts';
import { EngineError } from '../types.ts';
import type { LlamaVulkanEngineConfig } from './index.ts';
import { GGUF, ggufPath, llamaMinimumBuild } from './models.ts';
import { recordMatches } from './verified.ts';
import { cachedLlamaServerVersion, llamaBuildNumber, llamaServerVersion } from './version.ts';

export const LLAMA_INSTALL_URL = 'https://github.com/ggml-org/llama.cpp/releases';

export function effectiveLlamaBinary(
  config: { readonly binary?: string | undefined },
  tools?: Toolchain,
): string | undefined {
  const binary = config.binary;
  if (binary === undefined) return tools?.llamaServer;
  if (!isAbsolute(binary)) return undefined;
  try {
    accessSync(binary, constants.X_OK);
    return statSync(binary).isFile() ? binary : undefined;
  } catch {
    return undefined;
  }
}

export function llamaServerArgs(
  config: LlamaVulkanEngineConfig,
  modelPath: string,
  port: number,
): string[] {
  const ctx = String(config.ctxSize);
  return [
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '-m',
    modelPath,
    '-a',
    config.model,
    '-c',
    ctx,
    '-b',
    ctx,
    '-ub',
    ctx,
    '-ngl',
    String(config.gpuLayers),
    '-np',
    '1',
    '--no-webui',
    '--offline',
    // Only the gateway calls this server, and it sends no Origin header. Since b12359
    // (llama.cpp 1.0.0) this rejects cross-origin browser requests with 403; the default `*`
    // echoes any Origin back.
    '--cors-origins',
    'localhost',
    ...(config.vulkanDevice === undefined ? [] : ['-dev', config.vulkanDevice]),
  ];
}

function llamaModelPath(config: LlamaVulkanEngineConfig, paths: Paths): string {
  const path = ggufPath(paths, config.model);
  if (path === undefined) throw new Error(`unknown llama-vulkan model: ${config.model}`);
  return path;
}

function binaryMissing(
  config: LlamaVulkanEngineConfig,
  modelPath: string,
  binary: string | undefined,
): string | undefined {
  if (config.binary !== undefined && binary === undefined) {
    return `engines.llama-vulkan.binary ${config.binary} is not an executable file`;
  }
  if (binary === undefined) {
    return `llama-server not found on PATH; install a Vulkan-enabled llama.cpp build or set tools.llamaServer (${LLAMA_INSTALL_URL})`;
  }
  if (!recordMatches(modelPath, GGUF[config.model]!.sha256)) {
    return `model ${config.model} not downloaded or not verified; run local-decider engine install --engine llama-vulkan`;
  }
  return undefined;
}

/**
 * Why `version` cannot run `model`: its build is older than the model's minimum. A `stamp:` or
 * unknown version is not blocked.
 */
export function llamaBuildTooOld(model: string, version: string | null): string | undefined {
  const found = llamaBuildNumber(version);
  const minimum = llamaMinimumBuild(model);
  const required = llamaBuildNumber(minimum);
  if (found === undefined || required === undefined || found >= required) return undefined;
  return `llama-server ${String(version)} is too old for ${model}: it needs llama.cpp ≥ ${minimum}`;
}

function llamaFailureContext(model: string): FailureContext {
  return {
    engine: 'llama-vulkan',
    userArgs: [],
    upgradeHint: `install llama.cpp ${llamaMinimumBuild(model)} or newer, compiled with Vulkan (${LLAMA_INSTALL_URL})`,
  };
}

function launchBinary(
  config: LlamaVulkanEngineConfig,
  modelPath: string,
  binary: string | undefined,
): ReturnType<ServerSpec['binary']> {
  const missing = binaryMissing(config, modelPath, binary);
  if (missing !== undefined) return { missing };
  if (binary === undefined) return { missing: 'llama-server is not available' };
  const tooOld = llamaBuildTooOld(config.model, cachedLlamaServerVersion(binary));
  if (tooOld !== undefined) return { missing: tooOld, missingKind: 'outdated-engine' };
  return { path: binary, missing: `${binary} not found` };
}

export function llamaSpec(
  config: LlamaVulkanEngineConfig,
  paths: Paths,
  tools?: Toolchain,
): ServerSpec {
  const path = llamaModelPath(config, paths);
  const binary = effectiveLlamaBinary(config, tools);
  return {
    id: 'llama-vulkan',
    model: config.model,
    title: processTitle('llama', config.model),
    url: config.url,
    startTimeoutSeconds: config.startTimeoutSeconds,
    healthPath: '/health',
    env: { ...tools?.env },
    binary: () => launchBinary(config, path, binary),
    args: (port) => llamaServerArgs(config, path, port),
    maxLength: () => config.ctxSize,
    failureContext: () => llamaFailureContext(config.model),
    // An upgraded llama-server retries a build refusal at once instead of after the cooldown.
    launchKey: () => cachedLlamaServerVersion(binary) ?? '',
  };
}

export class LlamaVulkanEngine extends SupervisedEngine {
  readonly #binary: string | undefined;

  constructor(config: LlamaVulkanEngineConfig, paths: Paths, tools?: Toolchain) {
    super(llamaSpec(config, paths, tools), paths);
    this.#binary = config.url === undefined ? effectiveLlamaBinary(config, tools) : undefined;
  }

  /** Reads the server version first: the spec's synchronous build check uses the cached one. */
  override async start(): Promise<void> {
    await llamaServerVersion(this.#binary);
    return super.start();
  }

  override async decide(
    request: SystemOneRequest,
    signal: AbortSignal,
  ): Promise<SystemOneResponse> {
    try {
      return await super.decide(request, signal);
    } catch (error) {
      if (error instanceof EngineError && missingSystemOneEndpoint(error)) {
        throw new EngineError(
          `llama-server too old: needs /v1/systemone and ${this.model} support (llama.cpp ≥ ${llamaMinimumBuild(this.model)})`,
        );
      }
      throw error;
    }
  }
}

function missingSystemOneEndpoint(error: EngineError): boolean {
  const failure = error.httpFailure;
  if (
    failure?.status !== 404 ||
    !failure.path.endsWith('/v1/systemone') ||
    /\b(?:model|alias)\b/i.test(failure.body)
  ) {
    return false;
  }
  return /not found|cannot post/i.test(failure.body);
}

export function llamaEngineConfig(config: {
  readonly engine: {
    readonly type: string;
    readonly binary?: string | undefined;
    readonly url?: string | undefined;
  };
  readonly engines?:
    | {
        readonly 'llama-vulkan'?:
          | { readonly binary?: string | undefined; readonly url?: string | undefined }
          | undefined;
      }
    | undefined;
}): { readonly binary?: string | undefined; readonly url?: string | undefined } {
  if (config.engine.type === 'llama-vulkan') return config.engine;
  return config.engines?.['llama-vulkan'] ?? {};
}
