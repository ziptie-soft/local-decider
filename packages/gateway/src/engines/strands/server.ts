import { closeSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { StrandsEngineConfig } from '../../config.ts';
import type { Paths } from '../../paths.ts';
import { processTitle } from '../../process-title.ts';
import type { Toolchain } from '../../toolchain.ts';
import type { Device, HostInfo } from '../descriptor.ts';
import { SupervisedEngine, type ServerSpec } from '../supervised.ts';
import {
  deviceOsProblem,
  knowsFlag,
  strandsFailureContext,
  supportedExtraArgs,
  strandsWarnings,
  type StrandsInstall,
} from './diagnose.ts';
import { hfCacheDir, pinnedCheckpoint } from './hf-cache.ts';
import { resolveStrandsDevice, venvHasMlx, type DeviceResolution } from './mlx.ts';
import { isTransformersModel } from './models.ts';
import {
  pinnedStrandsVersion,
  strandsAtLeast,
  strandsDeviceProblem,
  strandsVenvPackages,
} from './venv.ts';

const STRANDS_VENV = 'strands-decider';

/** `configFile()` of config.ts, which this module cannot import without an import cycle. */
function configFile(paths: Paths): string {
  return join(paths.config, 'config.yaml');
}

export function strandsBinary(paths: Paths): string {
  return join(paths.venvs, STRANDS_VENV, 'bin', 'strands-decider');
}

/** `serve` argv. Every element comes from validated config, never from a request. */
export function serveArgs(
  config: StrandsEngineConfig,
  port: number,
  /** The device resolved for this launch; an explicit config device when omitted. */
  device: Exclude<Device, 'auto'> | undefined = config.device === 'auto'
    ? undefined
    : config.device,
  /** A pinned HF snapshot directory to serve instead of the repo id (see `pinnedCheckpoint`). */
  checkpoint?: string,
  /** The binary knows `--no-batch-tune` (strands-decider >= 0.5.0). */
  batchTune = false,
  /** The managed venv's strands-decider version; null when unknown (a binary on PATH). */
  version: string | null = null,
): string[] {
  const args = ['serve', checkpoint ?? config.model, '--host', '127.0.0.1', '--port', String(port)];
  if (checkpoint !== undefined) {
    // Upstream names the model after the checkpoint's basename, which would now be the sha.
    args.push('--model-name', config.model.split('/').pop() ?? config.model);
  }
  if (device !== undefined) {
    args.push('--device', device);
  }
  args.push('--max-batch', String(config.maxBatch));
  // An older managed engine would refuse the flag and not start at all (`unsupported-arg` warns).
  if (config.maxConcurrency !== undefined && knowsFlag(version, '--max-concurrency')) {
    args.push('--max-concurrency', String(config.maxConcurrency));
  }
  // Warmup compiles kernel shapes; on CPU there is nothing to compile and it adds ~27 s to every
  // start (ready in 4.6 s without it, first request no slower). `--warmup` in extraArgs opts back in.
  // GPU devices keep the upstream warmup on purpose: it is one request per question count up to
  // `--max-batch` (11 requests at our default of 8), not a kernel build. Measured on a Radeon 880M
  // (ROCm torch 2.14.1, fla/causal-conv1d absent so nothing compiles): `warmed up in 8.1 s`, and it
  // moves the first-request cost (1.1 s vs 0.75 s) in front of the listener. An earlier ~90 s start
  // was a bench at upstream's `--max-batch 32` (35 requests), not this argv. Revisit if a CUDA host
  // with flash-linear-attention (Triton compile per shape) shows a long first start.
  if (device === 'cpu' && !config.extraArgs.some((a) => a === '--warmup' || a === '--no-warmup')) {
    args.push('--no-warmup');
  }
  if (batchTune && skipBatchTune(config, device)) {
    args.push('--no-batch-tune');
  }
  // A flag the managed version predates would make it exit on a usage error at every start.
  args.push(...supportedExtraArgs(version, config.extraArgs));
  return args;
}

/**
 * strands-decider 0.5.0 batches concurrent v1 requests on `cuda` (ROCm too) by default and then
 * profiles batch sizes at every start. On a Radeon 880M (ROCm 7.2, 2B v1, 2026-12-18) that took
 * the engine 206 s to ready instead of 16 s, and untuned batching served 8 concurrent requests as
 * fast (3.5 s vs 3.8 s unbatched). Batching stays on; the profiling is opt-in with `--batch-tune`.
 * Not passed on devices that never batch, or when extraArgs already picks either way.
 */
function skipBatchTune(config: StrandsEngineConfig, device: Device | undefined): boolean {
  if (device === 'cpu' || device === 'mlx' || device === 'mps') return false;
  return !config.extraArgs.some((a) => a === '--batch-tune' || a === '--no-batch-tune');
}

export function strandsSpec(
  config: StrandsEngineConfig,
  paths: Paths,
  tools?: Toolchain,
  host?: HostInfo,
): ServerSpec {
  const binary = tools?.strandsDecider ?? strandsBinary(paths);
  const python = join(paths.venvs, STRANDS_VENV, 'bin', 'python');
  const launch = fileURLToPath(
    new URL('../../../engines/strands-decider/launch.py', import.meta.url),
  );
  const title = processTitle('strands', config.model);
  const platform = {
    platform: host?.platform ?? process.platform,
    arch: host?.arch ?? process.arch,
  };
  const install = (): StrandsInstall => {
    // Only the managed venv is ours to read and upgrade; a binary on PATH keeps its own version.
    // `tools.strandsDecider` also resolves to the managed binary, so compare paths.
    const managed = binary === strandsBinary(paths);
    const packages = managed ? strandsVenvPackages(paths) : null;
    return {
      managed,
      version: packages?.strands ?? null,
      pinned: managed ? pinnedStrandsVersion() : null,
      torch: packages?.torch ?? null,
      mlx: managed && venvHasMlx(join(paths.venvs, STRANDS_VENV)),
    };
  };
  const gatewayArgs = (current: StrandsInstall): string[] =>
    serveArgs(
      { ...config, extraArgs: [] },
      0,
      device.resolved,
      undefined,
      strandsAtLeast(current.version, 0, 5),
      current.version,
    );
  /** Why the configured device cannot run here at all: the OS, or the installed torch build. */
  const deviceRefusal = (): string | null =>
    deviceOsProblem(config.device, platform) ??
    (binary === strandsBinary(paths)
      ? strandsDeviceProblem(paths, config.device, platform.platform)
      : null);
  const managedLauncher = (): string | undefined => {
    if (tools?.strandsDecider !== undefined || !fileReadable(python) || !fileReadable(launch)) {
      return undefined;
    }
    return python;
  };
  // Resolved once per launch (refreshed in `binary()`), so argv and health agree.
  const transformers = isTransformersModel(config.model);
  let device: DeviceResolution = resolveStrandsDevice(config.device, host, binary, transformers);
  return {
    id: 'strands-decider',
    model: config.model,
    url: config.url,
    startTimeoutSeconds: config.startTimeoutSeconds,
    concurrency: config.maxConcurrency,
    healthPath: '/health',
    env: { PYTHONUNBUFFERED: '1', ...tools?.env },
    binary: () => {
      if (transformers && config.device === 'mlx') {
        // Fail the start with a clear reason rather than let upstream reject the flag.
        return {
          missing:
            'v2 checkpoints use the transformers backend, which has no MLX device; set device to auto, mps or cpu',
          missingKind: 'device-unavailable',
        };
      }
      const refusal = deviceRefusal();
      if (refusal !== null) {
        // Fail the start with the fix instead of letting torch crash the engine in a loop.
        return { missing: refusal, missingKind: 'device-unavailable' };
      }
      device = resolveStrandsDevice(config.device, host, binary, transformers);
      return {
        path: managedLauncher() ?? binary,
        missing: `${binary} not found; run \`local-decider engine install\``,
      };
    },
    args: (port) => {
      // Only the managed venv's version is known; a binary on PATH keeps upstream defaults.
      const { version } = install();
      const serve = serveArgs(
        config,
        port,
        device.resolved,
        pinnedCheckpoint(hfCacheDir(tools?.env, process.env), config.model),
        strandsAtLeast(version, 0, 5),
        version,
      );
      return managedLauncher() === undefined
        ? serve
        : ['-I', launch, '--title', title, '--', ...serve];
    },
    deviceInfo: () => device,
    failureContext: () => strandsFailureContext(config, install(), platform, configFile(paths)),
    warnings: () => {
      const current = install();
      return strandsWarnings(
        config,
        current,
        gatewayArgs(current),
        configFile(paths),
        deviceRefusal(),
        platform,
      );
    },
    launchKey: () => {
      const current = install();
      return `${String(current.version)} ${String(current.torch)}`;
    },
    maxLength: (body) => (typeof body['max_length'] === 'number' ? body['max_length'] : undefined),
  };
}

function fileReadable(path: string): boolean {
  try {
    const fd = openSync(path, 'r');
    closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

/**
 * strands-decider: spawned from the managed venv (`local-decider engine install`) on a free
 * loopback port and supervised with restart backoff, or attached to `config.url`.
 */
export class StrandsDeciderEngine extends SupervisedEngine {
  constructor(config: StrandsEngineConfig, paths: Paths, tools?: Toolchain, host?: HostInfo) {
    super(strandsSpec(config, paths, tools, host), paths);
  }
}
