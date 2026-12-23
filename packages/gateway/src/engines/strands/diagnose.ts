/**
 * What the strands-decider engine knows about its own failures: which `serve` flags came from
 * `engine.extraArgs`, whether the managed venv is older than the gateway's pin, which flags the
 * installed version knows, and which device fix fits this OS (never CUDA on macOS).
 */
import type { StrandsEngineConfig } from '../../config.ts';
import type { Device, HostInfo } from '../descriptor.ts';
import type { EngineWarning, FailureContext } from '../failure.ts';
import { isTransformersModel } from './models.ts';
import { strandsAtLeast } from './venv.ts';

export const INSTALL_COMMAND = 'local-decider engine install';

/** The managed install as the spec sees it; `version` is null off the managed venv. */
export interface StrandsInstall {
  /** The binary is the managed venv's (`local-decider engine install`), which we may upgrade. */
  readonly managed: boolean;
  readonly version: string | null;
  readonly pinned: string | null;
  readonly torch: string | null;
  /** The managed venv has mlx_lm (the mlx flavor), so v1 checkpoints can run on MLX. */
  readonly mlx?: boolean;
}

interface Release {
  readonly parts: readonly number[];
  /** -1 for a pre-release or dev build, 1 for a post release, 0 for a final release. */
  readonly stage: number;
}

function release(version: string): Release | undefined {
  const match = /^v?(\d+(?:\.\d+)*)(.*)$/.exec(version.split('+')[0] ?? '');
  if (match === null) return undefined;
  const rest = (match[2] ?? '').toLowerCase();
  const stage = /^[.-]?post/.test(rest) ? 1 : rest === '' ? 0 : -1;
  return { parts: (match[1] ?? '').split('.').map(Number), stage };
}

/**
 * Whether PEP 440 `installed` sorts before `pinned`, on release numbers and dev/pre/post stage
 * (`0.3.1.dev2 < 0.5.0`, `0.5.0.dev1 < 0.5.0`); false when either is unparseable.
 */
export function olderThan(installed: string, pinned: string): boolean {
  const a = release(installed);
  const b = release(pinned);
  if (a === undefined || b === undefined) return false;
  const length = Math.max(a.parts.length, b.parts.length);
  for (let i = 0; i < length; i++) {
    const diff = (a.parts[i] ?? 0) - (b.parts[i] ?? 0);
    if (diff !== 0) return diff < 0;
  }
  return a.stage < b.stage;
}

/** The managed install's version and pin when it is older than the pin; undefined otherwise. */
function outdatedInstall(
  install: StrandsInstall,
): { readonly installed: string; readonly pinned: string } | undefined {
  const { managed, version, pinned } = install;
  if (!managed || version === null || pinned === null || !olderThan(version, pinned)) {
    return undefined;
  }
  return { installed: version, pinned };
}

/** `serve` flags newer than strands-decider 0.3: the release that added each. */
const FLAG_SINCE: Readonly<Record<string, readonly [number, number]>> = {
  '--batch-tune': [0, 5],
  '--no-batch-tune': [0, 5],
  '--max-concurrency': [0, 4],
};

/** Whether `version` (null = unknown, assumed current) knows `flag`. */
export function knowsFlag(version: string | null, flag: string): boolean {
  const since = FLAG_SINCE[flag];
  return version === null || since === undefined || strandsAtLeast(version, since[0], since[1]);
}

function flagName(arg: string): string {
  return arg.split('=', 1)[0] ?? arg;
}

/**
 * `extraArgs` without the flags `version` does not know, so an older managed engine still starts
 * instead of exiting on a usage error; `unsupported-arg` warns about each. The schema keeps
 * valued flags such as `--max-concurrency` out of extraArgs, so only switches are dropped.
 */
export function supportedExtraArgs(version: string | null, args: readonly string[]): string[] {
  return args.filter((arg) => !arg.startsWith('--') || knowsFlag(version, flagName(arg)));
}

/**
 * Why `device` cannot run on this OS at all, whatever is installed: CUDA (and ROCm, which torch
 * names `cuda`) does not exist on macOS, and MPS and MLX exist only there (MLX on Apple Silicon).
 */
export function deviceOsProblem(
  device: Device,
  host: Pick<HostInfo, 'platform' | 'arch'>,
): string | null {
  if (device === 'cuda' && host.platform === 'darwin') {
    return 'device cuda is configured, but CUDA and ROCm do not exist on macOS';
  }
  if ((device === 'mps' || device === 'mlx') && host.platform !== 'darwin') {
    return `device ${device} is configured, but it needs macOS (this is ${host.platform})`;
  }
  if (device === 'mlx' && host.arch !== 'arm64') {
    return 'device mlx is configured, but MLX needs Apple Silicon';
  }
  return null;
}

/**
 * The device to suggest instead of one that cannot run here: `mps` on Apple Silicon, `cpu`
 * otherwise. Never `cuda` on macOS.
 */
/**
 * The device to switch to: on Apple Silicon MLX for a v1 checkpoint when the venv has mlx_lm
 * (about 66 ms a decision for the 2B v1 against about 180 ms on MPS), else MPS; CPU elsewhere.
 */
function suggestedDevice(
  model: string,
  host: Pick<HostInfo, 'platform' | 'arch'>,
  mlx: boolean,
): 'mlx' | 'mps' | 'cpu' {
  if (host.platform !== 'darwin' || host.arch !== 'arm64') return 'cpu';
  return mlx && !isTransformersModel(model) ? 'mlx' : 'mps';
}

const DEVICE_OPTIONS: Readonly<Record<'mlx' | 'mps' | 'cpu', string>> = {
  mlx: 'mlx (or mps, cpu)',
  mps: 'mps (or cpu)',
  cpu: 'cpu',
};

/** The fix for a device that cannot run: a command that switches it, plus GPU options on Linux. */
function deviceFix(
  model: string,
  host: Pick<HostInfo, 'platform' | 'arch'>,
  mlx = false,
): { readonly hint: string; readonly command: string; readonly action: string } {
  const device = suggestedDevice(model, host, mlx);
  const command = `local-decider engine use strands-decider ${model} --device ${device}`;
  const action = `set-device:${device}`;
  if (host.platform === 'linux') {
    return {
      hint: `set the device to cpu (${command}), or install a GPU build: ${INSTALL_COMMAND} --flavor cuda (or rocm)`,
      command,
      action,
    };
  }
  return { hint: `set the device to ${DEVICE_OPTIONS[device]}: ${command}`, command, action };
}

export function strandsFailureContext(
  config: StrandsEngineConfig,
  install: StrandsInstall,
  host: Pick<HostInfo, 'platform' | 'arch'>,
  configFile: string,
): FailureContext {
  const outdated = outdatedInstall(install);
  return {
    engine: 'strands-decider',
    userArgs: config.extraArgs,
    configFile,
    installCommand: INSTALL_COMMAND,
    downloadCommand: `${INSTALL_COMMAND} --model ${config.model}`,
    deviceFix: deviceFix(config.model, host, install.mlx === true),
    ...(outdated === undefined ? {} : { outdated }),
  };
}

function outdatedWarning(install: StrandsInstall): EngineWarning[] {
  const outdated = outdatedInstall(install);
  if (outdated === undefined) return [];
  return [
    {
      kind: 'outdated-engine',
      message: `strands-decider ${outdated.installed} in the managed venv is older than the ${outdated.pinned} this gateway pins`,
      hint: `upgrade it: ${INSTALL_COMMAND} (or set engine.autoUpgrade: true in config.yaml)`,
      command: INSTALL_COMMAND,
      actions: ['upgrade-engine'],
    },
  ];
}

/** User flags the installed version does not know, and user flags the gateway passes anyway. */
function argWarnings(
  config: StrandsEngineConfig,
  install: StrandsInstall,
  gatewayArgs: readonly string[],
  configFile: string,
): EngineWarning[] {
  const version = install.managed ? install.version : null;
  const upgrade = outdatedInstall(install) === undefined ? [] : ['upgrade-engine'];
  const gatewayFlags = new Set(gatewayArgs.filter((a) => a.startsWith('--')).map(flagName));
  const warnings: EngineWarning[] = [];
  for (const arg of config.extraArgs.filter((a) => a.startsWith('--'))) {
    const flag = flagName(arg);
    if (!knowsFlag(version, flag)) {
      warnings.push({
        kind: 'unsupported-arg',
        message: `engine.extraArgs has ${flag}, which strands-decider ${String(version)} does not know; the gateway leaves it out until you upgrade`,
        hint: `remove ${flag} from engine.extraArgs in ${configFile}, or upgrade the engine: ${INSTALL_COMMAND}`,
        command: INSTALL_COMMAND,
        actions: [`remove-extra-arg:${flag}`, ...upgrade],
      });
    } else if (gatewayFlags.has(flag)) {
      warnings.push({
        kind: 'redundant-arg',
        message: `engine.extraArgs has ${flag}, which the gateway already passes`,
        hint: `remove ${flag} from engine.extraArgs in ${configFile}`,
        actions: [`remove-extra-arg:${flag}`],
      });
    }
  }
  return warnings;
}

function concurrencyWarning(config: StrandsEngineConfig, install: StrandsInstall): EngineWarning[] {
  const version = install.managed ? install.version : null;
  if (config.maxConcurrency === undefined || knowsFlag(version, '--max-concurrency')) return [];
  return [
    {
      kind: 'unsupported-arg',
      message: `engine.maxConcurrency needs strands-decider >= 0.4 (the venv has ${String(version)}); it is not passed until you upgrade`,
      hint: `upgrade the engine: ${INSTALL_COMMAND}`,
      command: INSTALL_COMMAND,
      ...(outdatedInstall(install) === undefined ? {} : { actions: ['upgrade-engine'] }),
    },
  ];
}

function deviceMismatchFix(fix: ReturnType<typeof deviceFix>): {
  hint: string;
  command: string;
  actions: string[];
} {
  return { hint: fix.hint, command: fix.command, actions: [fix.action] };
}

/**
 * Setup problems that do not stop a launch on their own: an outdated managed venv, flags the
 * installed engine lacks or the gateway already passes, a device the OS or torch build cannot
 * serve. `gatewayArgs` is the gateway's own argv for this launch (without `extraArgs`).
 */
export function strandsWarnings(
  config: StrandsEngineConfig,
  install: StrandsInstall,
  gatewayArgs: readonly string[],
  configFile: string,
  deviceProblem: string | null,
  host: Pick<HostInfo, 'platform' | 'arch'>,
): EngineWarning[] {
  return [
    ...outdatedWarning(install),
    ...argWarnings(config, install, gatewayArgs, configFile),
    ...concurrencyWarning(config, install),
    ...(deviceProblem === null
      ? []
      : [
          {
            kind: 'device-mismatch' as const,
            message: deviceProblem,
            ...deviceMismatchFix(deviceFix(config.model, host, install.mlx === true)),
          },
        ]),
  ];
}
