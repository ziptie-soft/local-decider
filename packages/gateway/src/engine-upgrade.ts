/**
 * Install or upgrade the managed strands-decider venv without ever breaking a working one.
 *
 * The new venv is built next to the live one (`strands-decider.staging`, created `--relocatable`
 * so its entry points survive the rename), checked, and swapped in with two renames: live ->
 * `strands-decider.previous`, staging -> live. A failed build or check leaves the live venv
 * untouched; a failed swap renames the previous venv back; an interrupted swap is repaired by the
 * next run (`recoverStrandsVenv`). One installer at a time holds `strands-decider.lock`.
 *
 * Only the managed venv under the data dir is ever touched: a strands-decider on PATH is the
 * user's. Every argv is fixed here or comes from validated config, never from a request.
 */
import { existsSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { engineProjectDir, type InstallFlavor } from './engine-install.ts';
import { olderThan } from './engines/strands/diagnose.ts';
import { pinnedStrandsVersion, strandsVenvPackages } from './engines/strands/venv.ts';
import { acquireOwnerLock, OwnerLockBusyError, releaseOwnerLock } from './owner-lock.ts';
import type { Paths } from './paths.ts';
import { runUv } from './uv-run.ts';

const VENV = 'strands-decider';

export interface VenvPaths {
  readonly live: string;
  readonly staging: string;
  readonly previous: string;
  readonly lock: string;
}

export function strandsVenvPaths(paths: Paths): VenvPaths {
  const live = join(paths.venvs, VENV);
  return {
    live,
    staging: `${live}.staging`,
    previous: `${live}.previous`,
    lock: `${live}.lock`,
  };
}

/** Runs one installer step; rejects on a non-zero exit. */
export type StepRunner = (
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => Promise<void>;

export interface UpgradeDeps {
  readonly run?: StepRunner;
  /** Where `uv` output goes: the terminal for the CLI, a log file descriptor for the gateway. */
  readonly stdio?: 'inherit' | 'ignore' | number;
  readonly project?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** The `uv` executable; `uv` on PATH when unset. */
  readonly uv?: string;
  /**
   * Runs once the new install is live (after the swap, before the old venv is deleted; or after
   * an in-place sync): restart an engine still running from it. A failure here does not undo the
   * install.
   */
  readonly afterSwap?: () => Promise<void> | void;
}

export class EngineInstallBusyError extends Error {
  constructor(lock: string) {
    super(
      `another strands-decider install or upgrade is running (${lock}); try again when it ends`,
    );
    this.name = 'EngineInstallBusyError';
  }
}

/**
 * The registry uv.lock records for every package without a `[[tool.uv.index]]` of its own. A
 * user's own default index (a mirror as `index-url` in uv.toml, or UV_INDEX_URL) leaves this one
 * "no longer configured", so uv throws the lock away and re-resolves it through the mirror, which
 * `--locked` then rejects or the mirror fails partway (it fetches every platform's wheels). Naming
 * it with `--default-index` keeps the lock valid and the rest of the user's uv config (TLS, cache,
 * Python) in effect, which `--no-config` would drop. Nothing is lost for a mirror user: a locked
 * sync downloads the wheel URLs written in uv.lock and never asks an index. A test keeps this in
 * step with the shipped uv.lock.
 */
export const LOCK_DEFAULT_INDEX = 'https://pypi.org/simple';

/** `uv sync` of the pinned project; `-v` so a failure can name uv's reason (see uv-run.ts). */
export function uvSyncArgs(project: string, flavor: InstallFlavor): string[] {
  return [
    'sync',
    '--project',
    project,
    '--locked',
    '--extra',
    flavor,
    '--default-index',
    LOCK_DEFAULT_INDEX,
    '-v',
  ];
}

/**
 * Repair what an interrupted swap left: the live venv missing but the previous one present means
 * the process died between the two renames, so the previous one goes back. Leftover staging and
 * previous directories are removed. Call with the install lock held.
 */
export function recoverStrandsVenv(venv: VenvPaths): void {
  if (!existsSync(venv.live) && existsSync(venv.previous)) {
    renameSync(venv.previous, venv.live);
  }
  rmSync(venv.staging, { recursive: true, force: true });
  rmSync(venv.previous, { recursive: true, force: true });
}

/** The staging venv is complete: strands-decider installed and entry points relocatable. */
function checkStaging(staging: string): void {
  const cfg = readFileSync(join(staging, 'pyvenv.cfg'), 'utf8');
  if (!/^relocatable\s*=\s*true\s*$/m.test(cfg)) {
    throw new Error('uv did not keep the new venv relocatable; the current engine is unchanged');
  }
  const entry = join(staging, 'bin', 'strands-decider');
  if (!existsSync(entry)) {
    throw new Error('the new venv has no strands-decider; the current engine is unchanged');
  }
  // An absolute shebang would point into `.staging` and break after the rename.
  const shebang = readFileSync(entry, 'utf8').split('\n', 1)[0] ?? '';
  if (shebang.includes(staging)) {
    throw new Error(
      'uv wrote absolute entry points into the new venv; the current engine is unchanged',
    );
  }
}

/** Run a post-swap step; its failure leaves a working install, so it is not an install error. */
async function settle(step: (() => Promise<void> | void) | undefined): Promise<void> {
  try {
    await step?.();
  } catch {
    // The engine restart reports its own failure on /health; a leftover `previous` is removed
    // by the next install (`recoverStrandsVenv`).
  }
}

/** live -> previous, staging -> live; the previous venv goes back when the second rename fails. */
function swap(venv: VenvPaths): void {
  const hadLive = existsSync(venv.live);
  if (hadLive) renameSync(venv.live, venv.previous);
  try {
    renameSync(venv.staging, venv.live);
  } catch (error) {
    if (hadLive) renameSync(venv.previous, venv.live);
    throw error;
  }
}

async function buildStaging(
  venv: VenvPaths,
  flavor: InstallFlavor,
  run: StepRunner,
  project: string,
  env: NodeJS.ProcessEnv,
  uv: string,
): Promise<void> {
  await run(uv, ['venv', '--quiet', '--relocatable', '--project', project, venv.staging], env);
  await run(uv, uvSyncArgs(project, flavor), {
    ...env,
    UV_PROJECT_ENVIRONMENT: venv.staging,
  });
  checkStaging(venv.staging);
}

/**
 * `uv sync` the pinned project for `flavor` into a fresh relocatable venv and swap it in. On any
 * failure before the swap the live venv is left exactly as it was and the error is rethrown.
 */
export async function installStrandsVenv(
  paths: Paths,
  flavor: InstallFlavor,
  deps: UpgradeDeps = {},
): Promise<void> {
  const project = deps.project ?? engineProjectDir();
  if (!existsSync(join(project, 'pyproject.toml'))) {
    throw new Error(`engine project not found at ${project}`);
  }
  const venv = strandsVenvPaths(paths);
  let lock;
  try {
    lock = acquireOwnerLock(venv.lock);
  } catch (error) {
    if (error instanceof OwnerLockBusyError) throw new EngineInstallBusyError(venv.lock);
    throw error;
  }
  try {
    recoverStrandsVenv(venv);
    const run = deps.run ?? runUv(deps.stdio ?? 'inherit');
    const env = deps.env ?? process.env;
    const uv = deps.uv ?? 'uv';
    if (unchanged(paths, flavor, project)) {
      // Same version and flavor: an in-place `uv sync` is a no-op or a repair, never a swap.
      await run(uv, uvSyncArgs(project, flavor), {
        ...env,
        UV_PROJECT_ENVIRONMENT: venv.live,
      });
      await settle(deps.afterSwap);
      return;
    }
    try {
      await buildStaging(venv, flavor, run, project, env, uv);
    } catch (error) {
      rmSync(venv.staging, { recursive: true, force: true });
      throw error;
    }
    swap(venv);
    // The new venv is live from here: nothing after this point reports the install as failed.
    await settle(deps.afterSwap);
    await settle(() => rmSync(venv.previous, { recursive: true, force: true }));
  } finally {
    releaseOwnerLock(lock);
  }
}

/** The live venv already has the pinned strands-decider (or newer) in `flavor`. */
function unchanged(paths: Paths, flavor: InstallFlavor, project: string): boolean {
  const installed = strandsVenvPackages(paths)?.strands ?? null;
  const pinned = pinnedStrandsVersion(project);
  return (
    installed !== null &&
    pinned !== null &&
    !olderThan(installed, pinned) &&
    installedFlavor(paths, process.platform) === flavor
  );
}

function siteNames(live: string): string[] {
  try {
    const lib = join(live, 'lib');
    const py = readdirSync(lib).find((name) => /^python3\.\d+$/.test(name));
    return py === undefined ? [] : readdirSync(join(lib, py, 'site-packages'));
  } catch {
    return [];
  }
}

/**
 * The flavor the managed venv was installed with, read from its packages: MLX present = `mlx`;
 * torch labelled `+cpu`, `+cuXXX` or `+rocmX` = that; unlabelled torch is PyPI's, which is the
 * CUDA build on Linux and the MPS-capable `cpu` build on macOS. Undefined without a venv.
 */
export function installedFlavor(
  paths: Paths,
  platform: NodeJS.Platform,
): InstallFlavor | undefined {
  const names = siteNames(strandsVenvPaths(paths).live).map((n) => n.toLowerCase());
  if (names.some((n) => /^mlx-[\d.]+.*\.dist-info$/.test(n))) return 'mlx';
  const torch = names.find((n) => n.startsWith('torch-') && n.endsWith('.dist-info'));
  if (torch === undefined) return undefined;
  const label = torch.slice('torch-'.length, -'.dist-info'.length).split('+')[1];
  if (label === 'cpu') return 'cpu';
  if (label?.startsWith('rocm') === true) return 'rocm';
  if (label?.startsWith('cu') === true) return 'cuda';
  return platform === 'linux' ? 'cuda' : 'cpu';
}
