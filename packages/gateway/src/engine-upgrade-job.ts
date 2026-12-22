/**
 * The gateway side of upgrading the managed strands-decider venv: `POST /v1/engine/upgrade`, and
 * `engine.autoUpgrade` at start. Runs `installStrandsVenv` (atomic, see engine-upgrade.ts) in the
 * background with the flavor the venv already has, logs uv's output to `logs/engine-upgrade.log`,
 * and restarts the engine on the new venv when it succeeds. A failure keeps the old venv running.
 */
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';

import { defaultFlavor } from './engine-install.ts';
import { installStrandsVenv, installedFlavor, type UpgradeDeps } from './engine-upgrade.ts';
import { olderThan } from './engines/strands/diagnose.ts';
import { strandsBinary } from './engines/strands/server.ts';
import { pinnedStrandsVersion, strandsVenvPackages } from './engines/strands/venv.ts';
import type { Paths } from './paths.ts';

export interface UpgradeView {
  readonly state: 'running' | 'done' | 'failed';
  readonly from?: string;
  readonly to?: string;
  readonly message?: string;
}

/** Why the venv cannot be upgraded here (not ours, not installed); a 409 on the route. */
export class UpgradeRefusedError extends Error {
  override readonly name = 'UpgradeRefusedError';
}

export interface UpgraderOptions {
  readonly paths: Paths;
  readonly platform: NodeJS.Platform;
  /** The strands-decider the toolchain resolved; undefined when none is installed. */
  readonly binary: () => string | undefined;
  /** Restart the engine on the new venv; awaited before the old venv is deleted. */
  readonly onUpgraded: () => Promise<void> | void;
  readonly install?: (
    paths: Paths,
    flavor: Parameters<typeof installStrandsVenv>[1],
    deps: UpgradeDeps,
  ) => Promise<void>;
  readonly project?: string;
  /** The `uv` the toolchain resolved (`tools.uv`); `uv` on PATH when undefined. */
  readonly uv?: () => string | undefined;
  /** Environment for `uv`: allowlisted, never the gateway's tokens (`uvChildEnv`). */
  readonly env?: () => NodeJS.ProcessEnv;
}

interface Versions {
  readonly installed: string;
  readonly pinned: string;
}

export class EngineUpgrader {
  readonly #options: UpgraderOptions;
  #view: UpgradeView | undefined;

  constructor(options: UpgraderOptions) {
    this.#options = options;
  }

  /** For `/health.engineUpgrade`; undefined until an upgrade ran. */
  view(): UpgradeView | undefined {
    return this.#view;
  }

  /** The managed venv's version and the pin; refuses a PATH install or a missing venv. */
  #versions(): Versions {
    const { paths } = this.#options;
    const binary = this.#options.binary();
    if (binary === undefined) {
      throw new UpgradeRefusedError(
        'strands-decider is not installed; run local-decider engine install',
      );
    }
    if (binary !== strandsBinary(paths)) {
      throw new UpgradeRefusedError(
        `strands-decider runs from ${binary}, not the managed venv; upgrade that install yourself`,
      );
    }
    const installed = strandsVenvPackages(paths)?.strands ?? null;
    const pinned = pinnedStrandsVersion(this.#options.project);
    if (installed === null || pinned === null) {
      throw new UpgradeRefusedError('cannot read the managed venv or the pinned version');
    }
    return { installed, pinned };
  }

  /** Start an upgrade when the managed venv is older than the pin. Throws `UpgradeRefusedError`. */
  start(): 'started' | 'running' | 'current' {
    if (this.#view?.state === 'running') return 'running';
    const versions = this.#versions();
    if (!olderThan(versions.installed, versions.pinned)) return 'current';
    this.#view = { state: 'running', from: versions.installed, to: versions.pinned };
    void this.#run(versions);
    return 'started';
  }

  /** `engine.autoUpgrade`: upgrade quietly when due; a refusal (not ours, not installed) is not an error. */
  autoStart(enabled: boolean): void {
    if (!enabled) return;
    try {
      this.start();
    } catch (error) {
      if (!(error instanceof UpgradeRefusedError)) throw error;
    }
  }

  async #run(versions: Versions): Promise<void> {
    const { paths } = this.#options;
    let fd: number | undefined;
    try {
      mkdirSync(paths.logs, { recursive: true });
      fd = openSync(join(paths.logs, 'engine-upgrade.log'), 'a');
      await this.#install(fd);
      this.#view = { state: 'done', from: versions.installed, to: versions.pinned };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#view = {
        state: 'failed',
        from: versions.installed,
        to: versions.pinned,
        message: `${message}; the ${versions.installed} engine keeps running (see logs/engine-upgrade.log)`,
      };
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  #install(fd: number): Promise<void> {
    const { paths, platform, project, uv, env } = this.#options;
    const flavor = installedFlavor(paths, platform) ?? defaultFlavor(platform);
    const install = this.#options.install ?? installStrandsVenv;
    const command = uv?.();
    return install(paths, flavor, {
      stdio: fd,
      ...(project === undefined ? {} : { project }),
      ...(command === undefined ? {} : { uv: command }),
      ...(env === undefined ? {} : { env: env() }),
      afterSwap: () => this.#options.onUpgraded(),
    });
  }
}
