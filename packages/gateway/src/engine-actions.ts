/**
 * Fixes the gateway offers for its own engine problems, so a client can show a button instead of
 * a command to type. A client only ever names an action id the gateway offered on `/health`
 * (`engineActions`); `POST /v1/engine/fix` refuses any other, so nothing a client sends becomes a
 * device, a flag or a command by itself.
 *
 * - `upgrade-engine`: rebuild the outdated managed venv (`POST /v1/engine/upgrade`).
 * - `restart-engine`: retry the engine now, on a freshly resolved toolchain.
 * - `set-device:<device>`: select the same model on a device that runs here.
 * - `remove-extra-arg:<flag>`: drop a flag from `engine.extraArgs` in config.yaml.
 */
import type { EngineHealth } from './engines/types.ts';

export interface EngineAction {
  readonly id: string;
  /** Button text. */
  readonly label: string;
  /** What pressing it does, for a tooltip or a confirmation. */
  readonly description: string;
}

const DEVICE = /^set-device:(auto|cpu|mps|mlx|cuda)$/;
const EXTRA_ARG = /^remove-extra-arg:(--[a-z][a-z0-9-]*)$/;

/** The label and description of a known action id; undefined for anything else. */
export function describeAction(id: string): EngineAction | undefined {
  if (id === 'upgrade-engine') {
    return {
      id,
      label: 'Upgrade engine',
      description:
        'Rebuild the managed strands-decider venv at the version this gateway pins; the current engine keeps running until the new one is ready',
    };
  }
  if (id === 'restart-engine') {
    return { id, label: 'Restart engine', description: 'Start the engine again now' };
  }
  const device = DEVICE.exec(id)?.[1];
  if (device !== undefined) {
    return {
      id,
      label: `Use ${device}`,
      description: `Run the same model on the ${device} device (saved as selection.device in config.yaml)`,
    };
  }
  const flag = EXTRA_ARG.exec(id)?.[1];
  if (flag !== undefined) {
    return {
      id,
      label: `Remove ${flag}`,
      description: `Remove ${flag} from engine.extraArgs in config.yaml and restart the engine`,
    };
  }
  return undefined;
}

/** The device a `set-device:` action names. */
export function actionDevice(id: string): 'auto' | 'cpu' | 'mps' | 'mlx' | 'cuda' | undefined {
  return DEVICE.exec(id)?.[1] as 'auto' | 'cpu' | 'mps' | 'mlx' | 'cuda' | undefined;
}

/** The flag a `remove-extra-arg:` action names. */
export function actionFlag(id: string): string | undefined {
  return EXTRA_ARG.exec(id)?.[1];
}

/**
 * The actions offered for `health`: those its error and warnings name, plus `restart-engine`
 * while a failure is reported. `upgrade-engine` is dropped while an upgrade runs.
 */
export function offeredActions(health: EngineHealth, upgrading: boolean): EngineAction[] {
  const ids = [
    ...(health.error?.actions ?? []),
    ...(health.error === undefined ? [] : ['restart-engine']),
    ...(health.warnings ?? []).flatMap((warning) => warning.actions ?? []),
  ].filter((id) => !(upgrading && id === 'upgrade-engine'));
  const seen = new Set<string>();
  const actions: EngineAction[] = [];
  for (const id of ids) {
    const action = seen.has(id) ? undefined : describeAction(id);
    seen.add(id);
    if (action !== undefined) actions.push(action);
  }
  return actions;
}

/** `args` without `flag` (`--flag` or `--flag=value`) and the bare value that follows it. */
export function withoutFlag(args: readonly string[], flag: string): string[] {
  const out: string[] = [];
  let skipValue = false;
  for (const arg of args) {
    if (skipValue && !arg.startsWith('--')) {
      skipValue = false;
      continue;
    }
    skipValue = false;
    if (arg === flag) {
      skipValue = true;
      continue;
    }
    if (arg.startsWith(`${flag}=`)) continue;
    out.push(arg);
  }
  return out;
}
