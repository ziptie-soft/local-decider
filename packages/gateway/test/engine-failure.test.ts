import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import type { StrandsEngineConfig } from '../src/config.ts';
import {
  classifyExit,
  redactTail,
  type ExitInfo,
  type FailureContext,
} from '../src/engines/failure.ts';
import { olderThan } from '../src/engines/strands/diagnose.ts';
import { strandsEngine } from '../src/engines/strands/index.ts';
import { serveArgs, strandsSpec } from '../src/engines/strands/server.ts';
import { SupervisedEngine } from '../src/engines/supervised.ts';
import { startGateway } from '../src/runtime.ts';
import { tempPaths, testConfig } from './helpers.ts';

const USAGE =
  'Usage: strands-decider serve [OPTIONS] {checkpoint}\n' +
  'Try "strands-decider serve --help" for help.\n\n' +
  'No such option: --no-batch-tune (Possible options: --max-batch, --max-batch-tokens)\n';

const CTX: FailureContext = {
  engine: 'strands-decider',
  userArgs: ['--no-batch-tune'],
  configFile: '/cfg/config.yaml',
  installCommand: 'local-decider engine install',
  downloadCommand: 'local-decider engine install --model m',
  deviceFix: { hint: 'set the device to mps (or cpu): cmd', command: 'cmd' },
};

function exit(tail: string, exitCode: number | null = 1, signal: string | null = null): ExitInfo {
  return { tail, exitCode, signal, logPath: '/l/engine.log', restarts: 1 };
}

describe('classifyExit', () => {
  it('blames config.yaml for a rejected flag the user added', () => {
    const failure = classifyExit(exit(USAGE, 2), CTX);
    assert.equal(failure.kind, 'unknown-option');
    assert.equal(failure.flag, '--no-batch-tune');
    assert.equal(failure.flagSource, 'config');
    assert.match(
      failure.hint,
      /remove --no-batch-tune from engine\.extraArgs in \/cfg\/config\.yaml/,
    );
    assert.equal(failure.exitCode, 2);
    assert.equal(failure.logPath, '/l/engine.log');
  });

  it('adds the upgrade when the user flag meets an outdated engine', () => {
    const outdated = { ...CTX, outdated: { installed: '0.3.1.dev2', pinned: '0.5.0' } };
    const failure = classifyExit(exit(USAGE, 2), outdated);
    assert.equal(failure.flagSource, 'config');
    assert.match(failure.hint, /0\.3\.1\.dev2 -> 0\.5\.0: local-decider engine install/);
    assert.equal(failure.command, 'local-decider engine install');
  });

  it('reports an outdated engine for a gateway flag it rejects', () => {
    const outdated = { ...CTX, userArgs: [], outdated: { installed: '0.3.1', pinned: '0.5.0' } };
    const failure = classifyExit(exit(USAGE, 2), outdated);
    assert.equal(failure.kind, 'outdated-engine');
    assert.equal(failure.flagSource, 'gateway');
    assert.equal(failure.command, 'local-decider engine install');
  });

  it('reports a version mismatch for a gateway flag on a current engine', () => {
    const failure = classifyExit(exit(USAGE, 2), { ...CTX, userArgs: [] });
    assert.equal(failure.kind, 'unknown-option');
    assert.equal(failure.flagSource, 'gateway');
    assert.match(failure.message, /does not match this gateway/);
  });

  it('classifies the common crashes', () => {
    const cases: [string, number | null, string | null, string][] = [
      ["ModuleNotFoundError: No module named 'torch'", 1, null, 'missing-module'],
      ['AssertionError: Torch not compiled with CUDA enabled', 1, null, 'device-unavailable'],
      ['huggingface_hub.errors.RepositoryNotFoundError: 404', 1, null, 'model-not-found'],
      ['OSError: [Errno 98] Address already in use', 1, null, 'port-in-use'],
      ['torch.OutOfMemoryError: CUDA out of memory.', 1, null, 'out-of-memory'],
      ['', null, 'SIGKILL', 'crashed'],
      ['Segmentation fault', 139, null, 'crashed'],
    ];
    for (const [tail, code, signal, kind] of cases) {
      assert.equal(classifyExit(exit(tail, code, signal), CTX).kind, kind, tail);
    }
  });

  it('uses the device fix from the context', () => {
    const failure = classifyExit(exit('Torch not compiled with CUDA enabled'), CTX);
    assert.equal(failure.hint, CTX.deviceFix?.hint);
    assert.equal(failure.command, 'cmd');
  });
});

describe('redactTail', () => {
  it('keeps the last lines, shortens home and redacts secrets', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `line ${String(i)}`);
    const tail = redactTail(
      `${lines.join('\n')}\n/home/u/.cache token=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\n`,
      '/home/u',
    );
    assert.equal(tail.split('\n').length, 20);
    assert.match(tail, /^line 21/);
    assert.match(tail, /~\/\.cache/);
    assert.doesNotMatch(tail, /sk-ant-api03/);
  });
});

describe('olderThan', () => {
  it('orders PEP 440 versions', () => {
    assert.equal(olderThan('0.3.1.dev2', '0.5.0'), true);
    assert.equal(olderThan('0.5.0.dev1', '0.5.0'), true);
    assert.equal(olderThan('0.5.0+local', '0.5.0'), false);
    assert.equal(olderThan('0.5.0', '0.5.0'), false);
    assert.equal(olderThan('0.5.1.dev2+g846b69e', '0.5.0'), false);
    assert.equal(olderThan('0.5.0.post1', '0.5.0'), false);
    assert.equal(olderThan('garbage', '0.5.0'), false);
  });
});

/** A stand-in engine executable that refuses `--no-batch-tune` like strands-decider 0.3.1. */
function fakeEngine(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ld-fake-engine-'));
  const path = join(dir, 'strands-decider');
  const lines = USAGE.trimEnd()
    .split('\n')
    .map((line) => `echo '${line.replaceAll("'", '')}' >&2`);
  writeFileSync(path, `#!/bin/sh\n${lines.join('\n')}\nexit 2\n`);
  chmodSync(path, 0o755);
  return path;
}

describe('an engine that rejects a flag (end to end)', () => {
  it('reports a classified engineError on /health and does not restart', async () => {
    const paths = tempPaths();
    const binary = fakeEngine();
    let spawns = 0;
    const { spawn } = await import('node:child_process');
    const engine = new SupervisedEngine(
      {
        id: 'strands-decider',
        model: 'm',
        startTimeoutSeconds: 30,
        healthPath: '/health',
        binary: () => ({ path: binary }),
        args: () => ['serve', 'm', '--no-batch-tune'],
        failureContext: () => ({
          ...CTX,
          configFile: join(paths.config, 'config.yaml'),
          outdated: { installed: '0.3.1.dev2', pinned: '0.5.0' },
        }),
      },
      paths,
      {
        spawn: ((...args: Parameters<typeof spawn>) => {
          spawns += 1;
          return spawn(...args);
        }) as typeof spawn,
        // Backoff and health polls pass at once; real exits still drive the restarts.
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))),
      },
    );
    await engine.start();
    const deadline = Date.now() + 10_000;
    while (engine.health().state !== 'failed' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const gw = await startGateway({ config: testConfig(), paths, engine, env: {} });
    try {
      const health = (await (await fetch(`${gw.url}/health`)).json()) as Record<string, unknown>;
      assert.equal(health['status'], 'down');
      assert.equal(health['engineState'], 'failed');
      assert.match(String(health['detail']), /engine exited \(code 2\)/);
      const error = health['engineError'] as Record<string, unknown>;
      assert.equal(error['kind'], 'unknown-option');
      assert.equal(error['flag'], '--no-batch-tune');
      assert.equal(error['flagSource'], 'config');
      assert.equal(error['exitCode'], 2);
      assert.equal(error['restarts'], 0);
      assert.match(String(error['hint']), /remove --no-batch-tune from engine\.extraArgs/);
      assert.match(String(error['hint']), /local-decider engine install/);
      assert.match(String(error['logPath']), /engine-strands-decider\.log$/);
      assert.equal(error['tail'], undefined, 'the output tail stays out of /health');
      assert.deepEqual(error['actions'], ['remove-extra-arg:--no-batch-tune', 'upgrade-engine']);
      assert.equal(spawns, 1, 'a usage error is not restarted');
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(spawns, 1);
    } finally {
      await gw.close();
    }
  });
});

function managedVenv(strands: string, torch: string): ReturnType<typeof tempPaths> {
  const paths = tempPaths();
  const venv = join(paths.venvs, 'strands-decider');
  const site = join(venv, 'lib', 'python3.12', 'site-packages');
  mkdirSync(site, { recursive: true });
  mkdirSync(join(site, `strands_decider-${strands}.dist-info`));
  mkdirSync(join(site, `torch-${torch}.dist-info`));
  return paths;
}

function strandsConfig(overrides: Record<string, unknown>): StrandsEngineConfig {
  return strandsEngine.configSchema.parse({ type: 'strands-decider', ...overrides });
}

const MAC = { platform: 'darwin', arch: 'arm64' } as const;
const LINUX = { platform: 'linux', arch: 'x64' } as const;

function host(h: typeof MAC | typeof LINUX): Parameters<typeof strandsSpec>[3] {
  return { ...h, totalMemoryBytes: 32 * 2 ** 30 };
}

describe('strands-decider diagnosis', () => {
  it('refuses cuda on macOS up front, pointing at mps and never at cuda', () => {
    const paths = managedVenv('0.5.0', '2.15.0');
    const spec = strandsSpec(strandsConfig({ device: 'cuda' }), paths, undefined, host(MAC));
    const binary = spec.binary();
    assert.equal(binary.missingKind, 'device-unavailable');
    assert.match(binary.missing ?? '', /CUDA and ROCm do not exist on macOS/);
    const fix = spec.failureContext?.().deviceFix;
    assert.match(fix?.hint ?? '', /set the device to mps \(or cpu\)/);
    assert.match(fix?.command ?? '', /--device mps$/);
    assert.doesNotMatch(fix?.hint ?? '', /cuda|rocm/i);
    const warning = spec.warnings?.().find((w) => w.kind === 'device-mismatch');
    assert.doesNotMatch(warning?.hint ?? '', /cuda|rocm/i);
  });

  it('suggests mlx on macOS for a v1 model when the venv has mlx_lm', () => {
    const paths = managedVenv('0.5.0', '2.15.0');
    mkdirSync(join(paths.venvs, 'strands-decider', 'lib', 'python3.12', 'site-packages', 'mlx_lm'));
    const v1 = 'StrandsAgents/strands-decider-2B-qwen3.5-v1-2610';
    const spec = strandsSpec(
      strandsConfig({ device: 'cuda', model: v1 }),
      paths,
      undefined,
      host(MAC),
    );
    const fix = spec.failureContext?.().deviceFix;
    assert.match(fix?.hint ?? '', /set the device to mlx \(or mps, cpu\)/);
    assert.match(fix?.command ?? '', /--device mlx$/);
    assert.equal(fix?.action, 'set-device:mlx');
    const warning = spec.warnings?.().find((w) => w.kind === 'device-mismatch');
    assert.deepEqual(warning?.actions, ['set-device:mlx']);
  });

  it('keeps suggesting mps for a v2 model even with mlx_lm installed', () => {
    const paths = managedVenv('0.5.0', '2.15.0');
    mkdirSync(join(paths.venvs, 'strands-decider', 'lib', 'python3.12', 'site-packages', 'mlx_lm'));
    const v2 = 'StrandsAgents/strands-decider-E2B-gemma4-v2-2611';
    const spec = strandsSpec(
      strandsConfig({ device: 'cuda', model: v2 }),
      paths,
      undefined,
      host(MAC),
    );
    assert.equal(spec.failureContext?.().deviceFix?.action, 'set-device:mps');
  });

  it('suggests cpu or a GPU build on Linux with CPU-only torch', () => {
    const paths = managedVenv('0.5.0', '2.15.0+cpu');
    const spec = strandsSpec(strandsConfig({ device: 'cuda' }), paths, undefined, host(LINUX));
    assert.equal(spec.binary().missingKind, 'device-unavailable');
    assert.match(spec.failureContext?.().deviceFix?.hint ?? '', /--device cpu.*--flavor cuda/);
  });

  it('warns about an extraArg the gateway already passes', () => {
    const paths = managedVenv('0.5.0', '2.15.0+cu126');
    const config = strandsConfig({ device: 'cuda', extraArgs: ['--no-batch-tune'] });
    const warnings = strandsSpec(config, paths, undefined, host(LINUX)).warnings?.() ?? [];
    assert.deepEqual(
      warnings.map((w) => w.kind),
      ['redundant-arg'],
    );
    assert.match(warnings[0]?.hint ?? '', /remove --no-batch-tune from engine\.extraArgs/);
  });

  it('reports a managed venv older than the pin, and the flags it lacks', () => {
    const paths = managedVenv('0.3.1.dev2', '2.15.0+cu126');
    const config = strandsConfig({ device: 'cuda', extraArgs: ['--no-batch-tune'] });
    const spec = strandsSpec(config, paths, undefined, host(LINUX));
    const kinds = (spec.warnings?.() ?? []).map((w) => w.kind);
    assert.deepEqual(kinds, ['outdated-engine', 'unsupported-arg']);
    assert.equal(spec.failureContext?.().outdated?.installed, '0.3.1.dev2');
    assert.equal(spec.launchKey?.(), '0.3.1.dev2 2.15.0+cu126');
  });

  it('passes version-gated flags only to an engine that knows them', () => {
    const config = strandsConfig({ device: 'cuda', maxConcurrency: 4 });
    assert.ok(serveArgs(config, 1, 'cuda', undefined, false, null).includes('--max-concurrency'));
    assert.ok(serveArgs(config, 1, 'cuda', undefined, true, '0.5.0').includes('--max-concurrency'));
    const old = serveArgs(config, 1, 'cuda', undefined, false, '0.3.1');
    assert.ok(!old.includes('--max-concurrency'));
    assert.ok(!old.includes('--no-batch-tune'));
  });

  it('leaves out extraArgs the managed version does not know', () => {
    const config = strandsConfig({ device: 'mlx', extraArgs: ['--no-batch-tune', '--foo', '1'] });
    const old = serveArgs(config, 1, 'mlx', undefined, false, '0.3.1.dev2+g846b69e');
    assert.ok(!old.includes('--no-batch-tune'));
    assert.deepEqual(old.slice(-2), ['--foo', '1'], 'flags the gateway has no version for pass');
    const current = serveArgs(config, 1, 'mlx', undefined, true, '0.5.0');
    assert.ok(current.includes('--no-batch-tune'));
    // A binary on PATH (version unknown) gets everything the user asked for.
    assert.ok(serveArgs(config, 1, 'mlx', undefined, false, null).includes('--no-batch-tune'));
    const paths = managedVenv('0.3.1.dev2', '2.15.0');
    const warning = (strandsSpec(config, paths, undefined, host(LINUX)).warnings?.() ?? []).find(
      (w) => w.kind === 'unsupported-arg',
    );
    assert.match(warning?.message ?? '', /leaves it out until you upgrade/);
  });
});
