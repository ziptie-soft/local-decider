import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { engineProjectDir } from '../src/engine-install.ts';
import { EngineUpgrader, UpgradeRefusedError } from '../src/engine-upgrade-job.ts';
import {
  EngineInstallBusyError,
  LOCK_DEFAULT_INDEX,
  installStrandsVenv,
  installedFlavor,
  recoverStrandsVenv,
  strandsVenvPaths,
  uvSyncArgs,
  type StepRunner,
} from '../src/engine-upgrade.ts';
import { strandsBinary } from '../src/engines/strands/server.ts';
import { acquireOwnerLock, releaseOwnerLock } from '../src/owner-lock.ts';
import type { Paths } from '../src/paths.ts';
import { tempPaths } from './helpers.ts';

function project(pin: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'ld-upgrade-project-'));
  writeFileSync(
    join(dir, 'pyproject.toml'),
    `[project]\ndependencies = [\n  "strands-decider==${pin}",\n]\n`,
  );
  return dir;
}

/** A venv directory holding strands-decider `version` and torch `torch`. */
function writeVenv(dir: string, strands: string, torch = '2.15.0', relocatable = true): void {
  const site = join(dir, 'lib', 'python3.12', 'site-packages');
  mkdirSync(site, { recursive: true });
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'pyvenv.cfg'), relocatable ? 'relocatable = true\n' : 'home = /x\n');
  writeFileSync(join(dir, 'bin', 'strands-decider'), '#!/bin/sh\n');
  mkdirSync(join(site, `strands_decider-${strands}.dist-info`), { recursive: true });
  mkdirSync(join(site, `torch-${torch}.dist-info`), { recursive: true });
}

function liveVersion(paths: Paths): string | undefined {
  const site = join(strandsVenvPaths(paths).live, 'lib', 'python3.12', 'site-packages');
  return readdirSync(site)
    .find((n) => n.startsWith('strands_decider-'))
    ?.slice('strands_decider-'.length, -'.dist-info'.length);
}

/** A fake `uv`: `venv` makes the directory, `sync` fills it with `version` (or fails). */
function fakeUv(
  next: string,
  options: { failSync?: boolean; relocatable?: boolean } = {},
): StepRunner & { calls: string[][] } {
  const calls: string[][] = [];
  const run = async (
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ): Promise<void> => {
    calls.push([command, ...args]);
    if (args[0] === 'venv') {
      mkdirSync(args.at(-1) ?? '', { recursive: true });
      return;
    }
    if (options.failSync === true) throw new Error('uv sync failed (exit 2)');
    writeVenv(env['UV_PROJECT_ENVIRONMENT'] ?? '', next, '2.15.0', options.relocatable ?? true);
  };
  return Object.assign(run, { calls });
}

describe('installStrandsVenv (atomic swap)', () => {
  it('builds a relocatable staging venv and swaps it in', async () => {
    const paths = tempPaths();
    writeVenv(strandsVenvPaths(paths).live, '0.3.1.dev2');
    const uv = fakeUv('0.5.0');
    const dir = project('0.5.0');
    await installStrandsVenv(paths, 'mlx', { run: uv, project: dir });
    assert.equal(liveVersion(paths), '0.5.0');
    assert.deepEqual(uv.calls[0]?.slice(0, 4), ['uv', 'venv', '--quiet', '--relocatable']);
    assert.deepEqual(uv.calls[1], ['uv', ...uvSyncArgs(dir, 'mlx')]);
    const venv = strandsVenvPaths(paths);
    assert.equal(existsSync(venv.staging), false);
    assert.equal(existsSync(venv.previous), false);
    assert.equal(existsSync(venv.lock), false, 'the install lock is released');
  });

  it('leaves the working venv untouched when the build fails', async () => {
    const paths = tempPaths();
    writeVenv(strandsVenvPaths(paths).live, '0.3.1.dev2');
    await assert.rejects(
      installStrandsVenv(paths, 'cpu', {
        run: fakeUv('0.5.0', { failSync: true }),
        project: project('0.5.0'),
      }),
      /uv sync failed/,
    );
    assert.equal(liveVersion(paths), '0.3.1.dev2');
    assert.equal(existsSync(strandsVenvPaths(paths).staging), false);
  });

  it('refuses a staging venv that is not relocatable', async () => {
    const paths = tempPaths();
    writeVenv(strandsVenvPaths(paths).live, '0.3.1.dev2');
    await assert.rejects(
      installStrandsVenv(paths, 'cpu', {
        run: fakeUv('0.5.0', { relocatable: false }),
        project: project('0.5.0'),
      }),
      /relocatable/,
    );
    assert.equal(liveVersion(paths), '0.3.1.dev2');
  });

  it('installs fresh when there is no venv yet', async () => {
    const paths = tempPaths();
    await installStrandsVenv(paths, 'cpu', { run: fakeUv('0.5.0'), project: project('0.5.0') });
    assert.equal(liveVersion(paths), '0.5.0');
  });

  it('refuses to run beside another install', async () => {
    const paths = tempPaths();
    mkdirSync(paths.venvs, { recursive: true });
    const lock = acquireOwnerLock(strandsVenvPaths(paths).lock);
    try {
      await assert.rejects(
        installStrandsVenv(paths, 'cpu', { run: fakeUv('0.5.0'), project: project('0.5.0') }),
        EngineInstallBusyError,
      );
    } finally {
      releaseOwnerLock(lock);
    }
  });

  it('syncs in place, without a swap, when version and flavor already match', async () => {
    const paths = tempPaths();
    writeVenv(strandsVenvPaths(paths).live, '0.5.0', '2.15.0+cpu');
    const uv = fakeUv('0.5.0');
    let restarted = 0;
    await installStrandsVenv(paths, 'cpu', {
      run: uv,
      project: project('0.5.0'),
      uv: '/opt/uv',
      afterSwap: () => {
        restarted += 1;
      },
    });
    assert.deepEqual(
      uv.calls.map((c) => c.slice(0, 2)),
      [['/opt/uv', 'sync']],
    );
    assert.ok(uv.calls[0]?.includes('--default-index'), 'the in-place sync pins the index too');
    assert.equal(restarted, 1);
    assert.equal(existsSync(strandsVenvPaths(paths).staging), false);
  });

  it('refuses a staging venv whose entry points name the staging path', async () => {
    const paths = tempPaths();
    writeVenv(strandsVenvPaths(paths).live, '0.3.1.dev2');
    const uv = fakeUv('0.5.0');
    const absolute: StepRunner = async (command, args, env) => {
      await uv(command, args, env);
      const target = env['UV_PROJECT_ENVIRONMENT'];
      if (args[0] === 'sync' && target !== undefined) {
        writeFileSync(join(target, 'bin', 'strands-decider'), `#!${target}/bin/python\n`);
      }
    };
    await assert.rejects(
      installStrandsVenv(paths, 'cpu', { run: absolute, project: project('0.5.0') }),
      /absolute entry points/,
    );
    assert.equal(liveVersion(paths), '0.3.1.dev2');
  });

  it('keeps a swapped install when the engine restart after it fails', async () => {
    const paths = tempPaths();
    writeVenv(strandsVenvPaths(paths).live, '0.3.1.dev2');
    await installStrandsVenv(paths, 'cpu', {
      run: fakeUv('0.5.0'),
      project: project('0.5.0'),
      afterSwap: () => Promise.reject(new Error('gateway gone')),
    });
    assert.equal(liveVersion(paths), '0.5.0');
    assert.equal(existsSync(strandsVenvPaths(paths).previous), false);
  });

  it('restores the previous venv after a swap interrupted between the renames', () => {
    const paths = tempPaths();
    const venv = strandsVenvPaths(paths);
    writeVenv(venv.previous, '0.3.1.dev2');
    writeVenv(venv.staging, '0.5.0');
    recoverStrandsVenv(venv);
    assert.equal(liveVersion(paths), '0.3.1.dev2');
    assert.equal(existsSync(venv.staging), false);
    assert.equal(existsSync(venv.previous), false);
  });
});

describe('uv sync argv', () => {
  it("keeps the lock pinned: --locked, the lock's default index, and -v for the reason", () => {
    assert.deepEqual(uvSyncArgs('/p', 'cpu'), [
      'sync',
      '--project',
      '/p',
      '--locked',
      '--extra',
      'cpu',
      '--default-index',
      'https://pypi.org/simple',
      '-v',
    ]);
  });

  it('names the only registry in the shipped uv.lock that pyproject.toml does not declare', () => {
    const dir = engineProjectDir();
    const lock = readFileSync(join(dir, 'uv.lock'), 'utf8');
    const declared = [
      ...readFileSync(join(dir, 'pyproject.toml'), 'utf8').matchAll(/^url = "(.+)"$/gm),
    ].map((m) => m[1]);
    const registries = new Set(
      [...lock.matchAll(/source = \{ registry = "([^"]+)" \}/g)].map((m) => m[1]),
    );
    const undeclared = [...registries].filter((url) => !declared.includes(url));
    assert.deepEqual(undeclared, [LOCK_DEFAULT_INDEX]);
  });
});

describe('installedFlavor', () => {
  it('reads the flavor from torch and MLX', () => {
    const cases: [string, NodeJS.Platform, string, boolean][] = [
      ['2.15.0+cpu', 'linux', 'cpu', false],
      ['2.15.0+cu126', 'linux', 'cuda', false],
      ['2.14.1+rocm7.2', 'linux', 'rocm', false],
      ['2.15.0', 'linux', 'cuda', false],
      ['2.15.0', 'darwin', 'cpu', false],
      ['2.15.0', 'darwin', 'mlx', true],
    ];
    for (const [torch, platform, flavor, mlx] of cases) {
      const paths = tempPaths();
      const live = strandsVenvPaths(paths).live;
      writeVenv(live, '0.5.0', torch);
      if (mlx) mkdirSync(join(live, 'lib', 'python3.12', 'site-packages', 'mlx-0.29.3.dist-info'));
      assert.equal(installedFlavor(paths, platform), flavor, `${torch} ${platform}`);
    }
    assert.equal(installedFlavor(tempPaths(), 'linux'), undefined);
  });
});

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function upgrader(
  paths: Paths,
  pin: string,
  install = installStrandsVenv,
): { job: EngineUpgrader; restarts: number[] } {
  const restarts: number[] = [];
  const job = new EngineUpgrader({
    paths,
    platform: 'linux',
    binary: () => strandsBinary(paths),
    onUpgraded: () => {
      // The engine restarts while the old venv still exists, and the new one is live.
      assert.equal(existsSync(strandsVenvPaths(paths).previous), true);
      assert.equal(liveVersion(paths), pin);
      restarts.push(1);
    },
    project: project(pin),
    install: (p, flavor, deps) => install(p, flavor, { ...deps, run: fakeUv(pin) }),
  });
  return { job, restarts };
}

describe('EngineUpgrader', () => {
  it('upgrades an outdated managed venv with its own flavor and restarts the engine', async () => {
    const paths = tempPaths();
    writeVenv(strandsVenvPaths(paths).live, '0.3.1.dev2', '2.15.0+cpu');
    let flavor: string | undefined;
    const { job, restarts } = upgrader(paths, '0.5.0', (p, f, deps) => {
      flavor = f;
      return installStrandsVenv(p, f, deps);
    });
    assert.equal(job.start(), 'started');
    assert.equal(job.start(), 'running');
    assert.equal(job.view()?.state, 'running');
    await until(() => job.view()?.state !== 'running');
    assert.deepEqual(job.view(), { state: 'done', from: '0.3.1.dev2', to: '0.5.0' });
    assert.equal(flavor, 'cpu');
    assert.equal(restarts.length, 1);
    assert.equal(liveVersion(paths), '0.5.0');
    assert.equal(job.start(), 'current');
  });

  it('keeps the old engine and reports the failure when the build fails', async () => {
    const paths = tempPaths();
    writeVenv(strandsVenvPaths(paths).live, '0.3.1.dev2', '2.15.0+cpu');
    const { job, restarts } = upgrader(paths, '0.5.0', (p, f, deps) =>
      installStrandsVenv(p, f, { ...deps, run: fakeUv('0.5.0', { failSync: true }) }),
    );
    job.start();
    await until(() => job.view()?.state !== 'running');
    assert.equal(job.view()?.state, 'failed');
    assert.match(job.view()?.message ?? '', /uv sync failed.*0\.3\.1\.dev2 engine keeps running/);
    assert.equal(restarts.length, 0);
    assert.equal(liveVersion(paths), '0.3.1.dev2');
  });

  it('never touches a strands-decider outside the managed venv', () => {
    const paths = tempPaths();
    const job = new EngineUpgrader({
      paths,
      platform: 'linux',
      binary: () => '/usr/local/bin/strands-decider',
      onUpgraded: () => undefined,
    });
    assert.throws(() => job.start(), UpgradeRefusedError);
    assert.doesNotThrow(() => job.autoStart(true));
    assert.equal(job.view(), undefined);
  });

  it('auto-upgrades only when enabled', () => {
    const paths = tempPaths();
    writeVenv(strandsVenvPaths(paths).live, '0.3.1.dev2');
    const { job } = upgrader(paths, '0.5.0');
    job.autoStart(false);
    assert.equal(job.view(), undefined);
  });
});
