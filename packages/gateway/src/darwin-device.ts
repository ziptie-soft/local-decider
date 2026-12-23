/**
 * macOS has no CUDA (and no ROCm, which torch also names `cuda`), so a `cuda` strands-decider
 * device there can only fail with `device-unavailable`. Config writes refuse to introduce one,
 * and the gateway moves an existing one to the best Apple device when it starts.
 */
import { join } from 'node:path';

import type { ConfigEdit, ConfigStore } from './config-file.ts';
import type { HostInfo } from './engines/descriptor.ts';
import { venvHasMlx } from './engines/strands/mlx.ts';
import { isTransformersModel } from './engines/strands/models.ts';
import type { Paths } from './paths.ts';

interface DevicePath {
  readonly path: readonly string[];
  /** The `model` next to the device, when that object has one. */
  readonly model: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Every `device: cuda` in a config object, wherever it sits (selection, engine, policies). */
export function cudaDevicePaths(value: unknown, path: readonly string[] = []): DevicePath[] {
  if (!isRecord(value)) return [];
  const found: DevicePath[] = [];
  for (const [key, child] of Object.entries(value)) {
    if (key === 'device' && child === 'cuda') {
      const model = value['model'];
      found.push({ path: [...path, key], model: typeof model === 'string' ? model : undefined });
    } else {
      found.push(...cudaDevicePaths(child, [...path, key]));
    }
  }
  return found;
}

export const DARWIN_CUDA_MESSAGE =
  'device cuda cannot be used on macOS: CUDA and ROCm do not exist there; use mlx or mps (Apple Silicon) or cpu';

/** Throws when `after` has a `cuda` device on darwin that `before` did not have. */
export function refuseDarwinCuda(before: unknown, after: unknown, platform: NodeJS.Platform): void {
  if (platform !== 'darwin') return;
  const had = new Set(cudaDevicePaths(before).map((d) => d.path.join('.')));
  const added = cudaDevicePaths(after).filter((d) => !had.has(d.path.join('.')));
  if (added.length > 0) {
    throw new Error(`${added.map((d) => d.path.join('.')).join(', ')}: ${DARWIN_CUDA_MESSAGE}`);
  }
}

/**
 * The fastest device a Mac can serve `model` on: MLX for v1 checkpoints when the managed venv has
 * mlx_lm (Apple Silicon), MPS on other Apple Silicon setups, CPU on an Intel Mac.
 */
function appleDevice(
  model: string | undefined,
  host: Pick<HostInfo, 'arch'>,
  venv: string,
): 'mlx' | 'mps' | 'cpu' {
  if (host.arch !== 'arm64') return 'cpu';
  const v1 = model === undefined || !isTransformersModel(model);
  return v1 && venvHasMlx(venv) ? 'mlx' : 'mps';
}

/**
 * On macOS, rewrite every `cuda` device in the config to the best Apple device. Returns a
 * one-line notice, or undefined when nothing changed (or this is not macOS).
 */
export function migrateDarwinCuda(
  store: ConfigStore,
  paths: Paths,
  host: Pick<HostInfo, 'platform' | 'arch'>,
): string | undefined {
  if (host.platform !== 'darwin') return undefined;
  const config = store.current;
  const found = cudaDevicePaths(config);
  if (found.length === 0) return undefined;
  const venv = join(paths.venvs, 'strands-decider');
  const fallbackModel = config.selection?.model ?? config.engine.model;
  const edits: ConfigEdit[] = found.map((d) => ({
    path: d.path,
    value: appleDevice(d.model ?? fallbackModel, host, venv),
  }));
  store.update(edits);
  const list = edits.map((e) => `${e.path.join('.')} cuda -> ${String(e.value)}`).join(', ');
  return `config: ${list} (macOS has no CUDA${store.file === undefined ? '' : `; edited ${store.file}`})`;
}
