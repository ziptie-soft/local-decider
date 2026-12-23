import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { planInstall } from '../src/cli-engine.ts';
import { ConfigFile } from '../src/config-file.ts';
import { cudaDevicePaths, migrateDarwinCuda, refuseDarwinCuda } from '../src/darwin-device.ts';
import { reconcileDevice } from '../src/engine-device.ts';
import type { HostInfo } from '../src/engines/descriptor.ts';
import type { Paths } from '../src/paths.ts';
import { tempPaths } from './helpers.ts';

const V1 = 'StrandsAgents/strands-decider-2B-qwen3.5-v1-2610';
const V2 = 'StrandsAgents/strands-decider-E2B-gemma4-v2-2611';
const MAC = { platform: 'darwin', arch: 'arm64' } as const;
const MAC_HOST: HostInfo = { ...MAC, totalMemoryBytes: 32 * 2 ** 30 };

function writeConfig(paths: Paths, yaml: string): void {
  mkdirSync(paths.config, { recursive: true });
  writeFileSync(join(paths.config, 'config.yaml'), yaml);
}

function withMlx(paths: Paths): void {
  mkdirSync(join(paths.venvs, 'strands-decider', 'lib', 'python3.12', 'site-packages', 'mlx_lm'), {
    recursive: true,
  });
}

const CUDA_SELECTION = `selection:\n  engine: strands-decider\n  model: ${V1}\n  device: cuda\n`;

describe('cuda on macOS', () => {
  it('finds every cuda device with the model next to it', () => {
    assert.deepEqual(
      cudaDevicePaths({
        selection: { model: V1, device: 'cuda' },
        engine: { device: 'auto' },
        policies: { routing: { selection: { model: V2, device: 'cuda' } } },
      }),
      [
        { path: ['selection', 'device'], model: V1 },
        { path: ['policies', 'routing', 'selection', 'device'], model: V2 },
      ],
    );
  });

  it('refuses to add a cuda device on darwin only', () => {
    const before = { selection: { device: 'mlx' } };
    const after = { selection: { device: 'cuda' } };
    assert.throws(() => refuseDarwinCuda(before, after, 'darwin'), /selection\.device: .*macOS/);
    refuseDarwinCuda(before, after, 'linux');
    // An existing one does not block unrelated edits; the start-up migration moves it.
    refuseDarwinCuda(after, after, 'darwin');
  });

  it('never saves selection.device cuda to config.yaml on macOS', () => {
    const paths = tempPaths();
    writeConfig(paths, `selection:\n  engine: strands-decider\n  model: ${V1}\n  device: mlx\n`);
    const store = ConfigFile.open(paths, undefined, 'darwin');
    assert.throws(() => store.update([{ path: ['selection', 'device'], value: 'cuda' }]), /macOS/);
    assert.match(readFileSync(store.file, 'utf8'), /device: mlx/);
    assert.throws(
      () =>
        store.update([{ path: ['engine'], value: { type: 'strands-decider', device: 'cuda' } }]),
      /engine\.device: .*macOS/,
    );
    const linux = ConfigFile.open(paths, undefined, 'linux');
    linux.update([{ path: ['selection', 'device'], value: 'cuda' }]);
    assert.equal(linux.current.selection?.device, 'cuda');
  });

  it('migrates an existing cuda selection to mlx when the venv has mlx_lm', () => {
    const paths = tempPaths();
    withMlx(paths);
    writeConfig(paths, `# mine\n${CUDA_SELECTION}`);
    const store = ConfigFile.open(paths, undefined, 'darwin');
    const notice = migrateDarwinCuda(store, paths, MAC);
    assert.match(notice ?? '', /selection\.device cuda -> mlx \(macOS has no CUDA/);
    assert.equal(store.current.selection?.device, 'mlx');
    assert.match(readFileSync(store.file, 'utf8'), /# mine/);
    assert.equal(migrateDarwinCuda(store, paths, MAC), undefined, 'nothing left to migrate');
  });

  it('migrates to mps without mlx_lm or for a v2 model, to cpu on an Intel Mac', () => {
    const paths = tempPaths();
    writeConfig(paths, CUDA_SELECTION);
    assert.match(
      migrateDarwinCuda(ConfigFile.open(paths, undefined, 'darwin'), paths, MAC) ?? '',
      /cuda -> mps/,
    );
    const v2 = tempPaths();
    withMlx(v2);
    writeConfig(v2, CUDA_SELECTION.replace(V1, V2));
    assert.match(
      migrateDarwinCuda(ConfigFile.open(v2, undefined, 'darwin'), v2, MAC) ?? '',
      /cuda -> mps/,
    );
    const intel = tempPaths();
    writeConfig(intel, CUDA_SELECTION);
    assert.match(
      migrateDarwinCuda(ConfigFile.open(intel, undefined, 'darwin'), intel, {
        platform: 'darwin',
        arch: 'x64',
      }) ?? '',
      /cuda -> cpu/,
    );
  });

  it('leaves cuda alone on Linux', () => {
    const paths = tempPaths();
    writeConfig(paths, CUDA_SELECTION);
    const store = ConfigFile.open(paths, undefined, 'linux');
    assert.equal(migrateDarwinCuda(store, paths, { platform: 'linux', arch: 'x64' }), undefined);
    assert.equal(store.current.selection?.device, 'cuda');
  });

  it('refuses the cuda and rocm install flavors on macOS', () => {
    for (const flavor of ['cuda', 'rocm']) {
      assert.throws(
        () => planInstall(['--flavor', flavor], MAC_HOST, 'strands-decider'),
        /cannot run on macOS.*--flavor mlx/,
      );
    }
  });

  it('never rewrites the device to cuda on macOS', () => {
    const paths = tempPaths();
    writeConfig(paths, `selection:\n  engine: strands-decider\n  model: ${V1}\n  device: mlx\n`);
    assert.equal(reconcileDevice(paths, 'cuda', 'darwin'), undefined);
    assert.match(readFileSync(join(paths.config, 'config.yaml'), 'utf8'), /device: mlx/);
  });
});
