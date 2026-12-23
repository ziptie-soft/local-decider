import type { SystemOneRequest } from '@ziptie-soft/local-decider-core';
import assert from 'node:assert/strict';
import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  closeSync,
  fstatSync,
  ftruncateSync,
  futimesSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
  utimesSync,
  writeSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';

import type { EngineContext, HostInfo } from '../../src/engines/descriptor.ts';
import {
  llamaVulkanSchema,
  llamaVulkanEngine,
  forwardedConditions,
} from '../../src/engines/llama/index.ts';
import { GGUF, LLAMA_MODELS, llamaMinimumBuild } from '../../src/engines/llama/models.ts';
import {
  effectiveLlamaBinary,
  llamaBuildTooOld,
  llamaServerArgs,
  llamaSpec,
  LlamaVulkanEngine,
} from '../../src/engines/llama/server.ts';
import { hasVulkanDevice, llamaModelsPresent } from '../../src/engines/llama/status.ts';
import { recordMatches, recordPath, writeRecord } from '../../src/engines/llama/verified.ts';
import { llamaServerVersion } from '../../src/engines/llama/version.ts';
import type { Paths } from '../../src/paths.ts';
import { tempPaths } from '../helpers.ts';

describe('llama Vulkan descriptor', () => {
  it('applies schema defaults and rejects invalid model, device and context', () => {
    const config = llamaVulkanSchema.parse({ type: 'llama-vulkan' });
    assert.deepEqual(
      [config.model, config.ctxSize, config.gpuLayers, config.startTimeoutSeconds],
      ['d3-mini-q4_k_m', 4096, 'all', 300],
    );
    assert.throws(() => llamaVulkanSchema.parse({ type: 'llama-vulkan', model: 'nope' }));
    assert.throws(() =>
      llamaVulkanSchema.parse({ type: 'llama-vulkan', vulkanDevice: 'Vulkan0;rm' }),
    );
    assert.throws(() => llamaVulkanSchema.parse({ type: 'llama-vulkan', ctxSize: 100_000 }));
  });

  it('has pinned model metadata and the fixed loopback argv', () => {
    const config = llamaVulkanSchema.parse({ type: 'llama-vulkan', model: 'd3-lite-q8_0' });
    assert.equal(LLAMA_MODELS.filter((model) => model.recommended).length, 1);
    assert.ok(LLAMA_MODELS.every((model) => !model.latencyHint?.includes('TODO')));
    assert.match(
      LLAMA_MODELS.find((model) => model.id === 'd3-lite-q8_0')?.latencyHint ?? '',
      /0\.15–0\.6 s/,
    );
    for (const model of LLAMA_MODELS) {
      const pin = GGUF[model.id];
      assert.ok(pin);
      assert.match(pin.url, /\/resolve\/[a-f0-9]{40}\//);
      assert.match(pin.sha256, /^sha256:[a-f0-9]{64}$/);
    }
    const args = llamaServerArgs(config, '/models/model.gguf', 8123);
    assert.ok(args.includes('--host') && args.includes('127.0.0.1'));
    assert.ok(args.includes('-a') && args.includes('d3-lite-q8_0'));
    assert.equal(args[args.indexOf('-ub') + 1], args[args.indexOf('-c') + 1]);
    assert.ok(args.includes('--offline') && args.includes('--no-webui'));
    assert.equal(args[args.indexOf('--cors-origins') + 1], 'localhost');
    assert.ok(!args.includes('-hf') && !args.includes('--api-key'));
    assert.ok(!args.includes('-dev'));
    const deviceArgs = llamaServerArgs(
      { ...config, vulkanDevice: 'Vulkan1' },
      '/models/model.gguf',
      8123,
    );
    assert.deepEqual(deviceArgs.slice(-2), ['-dev', 'Vulkan1']);
  });

  it('supports only Linux x64 and emits a fixed gateway install command', () => {
    assert.equal(
      llamaVulkanEngine.supports({ platform: 'linux', arch: 'x64', totalMemoryBytes: 8e9 }).ok,
      true,
    );
    assert.equal(
      llamaVulkanEngine.supports({ platform: 'darwin', arch: 'arm64', totalMemoryBytes: 8e9 }).ok,
      false,
    );
    const model = LLAMA_MODELS[0]!;
    const paths = tempPaths();
    const ctx: EngineContext = {
      paths,
      host: { platform: 'linux', arch: 'x64', totalMemoryBytes: 8e9 } satisfies HostInfo,
      env: {},
    };
    const steps = llamaVulkanEngine.downloadSteps?.(model, ctx);
    assert.ok(steps);
    assert.equal(steps[0]?.command, process.execPath);
    assert.deepEqual(steps[0]?.args.slice(-6), [
      'engine',
      'install',
      '--engine',
      'llama-vulkan',
      '--model',
      model.id,
    ]);
    assert.throws(() =>
      llamaVulkanEngine.downloadSteps?.(model, {
        ...ctx,
        host: { ...ctx.host, platform: 'darwin' },
      }),
    );
  });

  it('normalizes only safe Node conditions', () => {
    assert.deepEqual(forwardedConditions(['--conditions=source']), ['--conditions=source']);
    assert.deepEqual(forwardedConditions(['--conditions', 'source']), ['--conditions=source']);
    assert.deepEqual(forwardedConditions(['-C', 'source', '--no-warnings']), [
      '--conditions=source',
    ]);
    assert.deepEqual(forwardedConditions(['--conditions']), []);
    assert.deepEqual(forwardedConditions(['--conditions', 'a;b']), []);
    assert.deepEqual(forwardedConditions(['--inspect', '--conditions=a', '-C', 'b']), [
      '--conditions=a',
      '--conditions=b',
    ]);
  });

  it('treats only pinned GGUF records as installed, including same-size files', async () => {
    const paths = tempPaths();
    const pin = GGUF['d3-lite-q8_0']!;
    const path = join(paths.data, 'models', 'gguf', pin.file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '');
    truncateSync(path, pin.bytes);
    assert.equal(recordMatches(path, pin.sha256), false);
    const selectedModel = LLAMA_MODELS.filter((model) => model.id === 'd3-lite-q8_0');
    const ctx: EngineContext = {
      paths,
      host: { platform: 'linux', arch: 'x64', totalMemoryBytes: 8e9 },
      env: {},
    };
    assert.equal((await llamaModelsPresent(selectedModel, ctx)).get('d3-lite-q8_0'), false);
    writeRecord(path, pin.sha256, ['']);
    assert.equal(recordMatches(path, pin.sha256), true);
    assert.equal((await llamaModelsPresent(selectedModel, ctx)).get('d3-lite-q8_0'), true);
    // One descriptor for read-modify-write, so the stat and the rewrite see the same file.
    const fd = openSync(path, 'r+');
    try {
      const oldTime = fstatSync(fd).mtimeMs;
      writeSync(fd, 'x', 0);
      ftruncateSync(fd, pin.bytes);
      futimesSync(fd, new Date(), new Date(oldTime - 10_000));
    } finally {
      closeSync(fd);
    }
    assert.equal(recordMatches(path, pin.sha256), false);
    assert.equal(statSync(path).size, pin.bytes);
    assert.ok(recordPath(path).endsWith('.verified.json'));
    writeFileSync(
      recordPath(path),
      JSON.stringify({
        sha256: pin.sha256,
        files: { '../outside': { size: 1, mtimeMs: 1, ino: 1 } },
      }),
    );
    assert.equal(recordMatches(path, pin.sha256), false);
    const symlink = join(paths.data, 'linked-model.gguf');
    symlinkSync(path, symlink);
    assert.throws(() => writeRecord(symlink, pin.sha256, ['']), /cannot verify missing file/);
  });

  it('uses a valid config binary before tools and requires a verified model for the spec', () => {
    const paths = tempPaths();
    const binary = join(paths.data, 'custom', 'my-llama');
    mkdirSync(join(binary, '..'), { recursive: true });
    writeFileSync(binary, '');
    chmodSync(binary, 0o755);
    const toolBinary = join(paths.data, 'bin', 'llama-server');
    mkdirSync(join(toolBinary, '..'), { recursive: true });
    writeFileSync(toolBinary, '');
    chmodSync(toolBinary, 0o755);
    const config = llamaVulkanSchema.parse({ type: 'llama-vulkan', model: 'd3-lite-q8_0', binary });
    const tools = {
      flm: undefined,
      strandsDecider: undefined,
      uv: undefined,
      llamaServer: toolBinary,
      env: {},
    };
    assert.equal(effectiveLlamaBinary(config, tools), binary);
    assert.equal(effectiveLlamaBinary({ binary: 'relative' }, tools), undefined);
    assert.equal(effectiveLlamaBinary({}, tools), tools.llamaServer);
    const spec = llamaSpec(config, paths, tools);
    assert.match(spec.binary().missing ?? '', /not downloaded or not verified/);
    const path = join(paths.data, 'models', 'gguf', GGUF[config.model]!.file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, 'model');
    writeRecord(path, GGUF[config.model]!.sha256, ['']);
    assert.deepEqual(spec.binary(), { path: binary, missing: `${binary} not found` });
  });

  it('detects a Vulkan device in llama-server output', () => {
    assert.equal(hasVulkanDevice('Available devices:\n  Vulkan0: AMD Radeon 880M Graphics'), true);
    assert.equal(hasVulkanDevice('Available devices:\n'), false);
  });

  it('reports an old server clearly when /v1/systemone is missing', async () => {
    let responseBody = 'Not Found';
    const server = createServer((request, response) => {
      if (request.url === '/health') {
        response.end('{"status":"ok"}');
      } else {
        response.statusCode = 404;
        response.end(responseBody);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const config = llamaVulkanSchema.parse({
      type: 'llama-vulkan',
      url: `http://127.0.0.1:${String(address.port)}`,
    });
    const engine = new LlamaVulkanEngine(config, tempPaths());
    try {
      await engine.start();
      const request = { state: 'test', questions: {} } as SystemOneRequest;
      await assert.rejects(
        engine.decide(request, AbortSignal.timeout(2000)),
        /llama-server too old: needs \/v1\/systemone and d3-mini-q4_k_m support \(llama\.cpp ≥ b11572\)/,
      );
      responseBody = '{"error":"model alias not found"}';
      await assert.rejects(
        engine.decide(request, AbortSignal.timeout(2000)),
        (error: unknown) =>
          error instanceof Error &&
          error.message === 'engine HTTP 404: {"error":"model alias not found"}',
      );
    } finally {
      await engine.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error === undefined ? resolve() : reject(error))),
      );
    }
  });
});

const NEMOTRON = 'nemotron-decision-8b-q4_k_m';
const REQUEST: SystemOneRequest = { state: 'test', questions: {} };

/** A fake `llama-server` that prints `version`, and a verified record for `model`. */
function serverScript(version: string): string {
  return `#!/bin/sh\nprintf '%s\\n' '${version}' >&2\n`;
}

/** Replaces `binary` by rename, as an upgrade does, keeping its size and mtime. */
function replaceBinary(binary: string, version: string): void {
  const { mtimeMs, size } = statSync(binary);
  const mtime = new Date(mtimeMs);
  assert.equal(mtime.getTime(), mtimeMs, 'the mtime must be one utimes can copy exactly');
  const next = `${binary}.new`;
  writeFileSync(next, serverScript(version));
  chmodSync(next, 0o755);
  assert.equal(statSync(next).size, size);
  utimesSync(next, mtime, mtime);
  renameSync(next, binary);
}

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.die(null, signal);
    return true;
  }

  die(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
  }
}

function nemotronSetup(version: string): {
  paths: Paths;
  binary: string;
  config: ReturnType<typeof llamaVulkanSchema.parse>;
} {
  const paths = tempPaths();
  const binary = join(paths.data, 'bin', 'llama-server');
  mkdirSync(join(binary, '..'), { recursive: true });
  writeFileSync(binary, serverScript(version));
  chmodSync(binary, 0o755);
  const mtime = new Date('2026-12-01T00:00:00Z');
  utimesSync(binary, mtime, mtime);
  const model = join(paths.data, 'models', 'gguf', GGUF[NEMOTRON]!.file);
  mkdirSync(join(model, '..'), { recursive: true });
  writeFileSync(model, 'model');
  writeRecord(model, GGUF[NEMOTRON]!.sha256, ['']);
  return {
    paths,
    binary,
    config: llamaVulkanSchema.parse({ type: 'llama-vulkan', model: NEMOTRON, binary }),
  };
}

describe('llama.cpp minimum build per model', () => {
  it('pins b13209 for Nemotron and the b11572 floor for every other model', () => {
    for (const model of LLAMA_MODELS) {
      const expected = model.id.startsWith('nemotron-') ? 'b13209' : 'b11572';
      assert.equal(llamaMinimumBuild(model.id), expected, model.id);
    }
  });

  it('refuses a known build below the model minimum and names both builds', () => {
    assert.equal(
      llamaBuildTooOld(NEMOTRON, 'b13208'),
      `llama-server b13208 is too old for ${NEMOTRON}: it needs llama.cpp ≥ b13209`,
    );
    assert.match(llamaBuildTooOld('d3-mini-q4_k_m', 'b11571') ?? '', /needs llama\.cpp ≥ b11572/);
  });

  it('accepts a build at or above the minimum, and does not block an unknown version', () => {
    assert.equal(llamaBuildTooOld(NEMOTRON, 'b13209'), undefined);
    assert.equal(llamaBuildTooOld(NEMOTRON, 'b14000'), undefined);
    assert.equal(llamaBuildTooOld('d3-mini-q4_k_m', 'b12359'), undefined);
    assert.equal(llamaBuildTooOld(NEMOTRON, 'stamp:123-456'), undefined);
    assert.equal(llamaBuildTooOld(NEMOTRON, null), undefined);
  });

  it('gates the launch on the cached server version', async () => {
    const old = nemotronSetup('version: 1.0.0 (build 12359, commit abc)');
    const oldSpec = llamaSpec(old.config, old.paths);
    assert.deepEqual(oldSpec.binary(), { path: old.binary, missing: `${old.binary} not found` });
    await llamaServerVersion(old.binary);
    assert.deepEqual(oldSpec.binary(), {
      missing: `llama-server b12359 is too old for ${NEMOTRON}: it needs llama.cpp ≥ b13209`,
      missingKind: 'outdated-engine',
    });
    assert.equal(oldSpec.launchKey?.(), 'b12359');
    const current = nemotronSetup('version: 1.0.0 (build 13209, commit def)');
    await llamaServerVersion(current.binary);
    assert.equal(llamaSpec(current.config, current.paths).binary().path, current.binary);
    const unknown = nemotronSetup('no version here');
    await llamaServerVersion(unknown.binary);
    assert.equal(llamaSpec(unknown.config, unknown.paths).binary().path, unknown.binary);
  });

  it('fails the start of an old server with outdated-engine and the upgrade hint', async () => {
    const { paths, config } = nemotronSetup('version: 1.0.0 (build 12359, commit abc)');
    const engine = new LlamaVulkanEngine(config, paths);
    try {
      await engine.start();
      const health = engine.health();
      assert.equal(health.state, 'failed');
      assert.equal(health.error?.kind, 'outdated-engine');
      assert.equal(
        health.error?.message,
        `llama-server b12359 is too old for ${NEMOTRON}: it needs llama.cpp ≥ b13209`,
      );
      assert.match(
        health.error?.hint ?? '',
        /install llama\.cpp b13209 or newer, compiled with Vulkan/,
      );
      await assert.rejects(
        engine.decide(REQUEST, AbortSignal.timeout(2000)),
        /engine failed \(install llama\.cpp b13209 or newer/,
      );
    } finally {
      await engine.stop();
    }
  });

  it('names the model minimum when an attached server lacks /v1/systemone', async () => {
    const server = createServer((request, response) => {
      if (request.url === '/health') {
        response.end('{"status":"ok"}');
      } else {
        response.statusCode = 404;
        response.end('Not Found');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const config = llamaVulkanSchema.parse({
      type: 'llama-vulkan',
      model: NEMOTRON,
      url: `http://127.0.0.1:${String(address.port)}`,
    });
    const engine = new LlamaVulkanEngine(config, tempPaths());
    try {
      await engine.start();
      await assert.rejects(
        engine.decide(REQUEST, AbortSignal.timeout(2000)),
        new RegExp(`needs /v1/systemone and ${NEMOTRON} support \\(llama\\.cpp ≥ b13209\\)`),
      );
    } finally {
      await engine.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error === undefined ? resolve() : reject(error))),
      );
    }
  });

  it('retries at once after an upgrade and re-checks the build on a restart', async () => {
    const OLD = 'version: 1.0.0 (build 12359, commit abc)';
    const { paths, binary, config } = nemotronSetup(OLD);
    const children: FakeChild[] = [];
    const engine = new LlamaVulkanEngine(config, paths, undefined, {
      spawn: ((): ChildProcess => {
        const child = new FakeChild();
        children.push(child);
        return child as unknown as ChildProcess;
      }) as unknown as typeof spawn,
      freePort: () => Promise.resolve(4000),
      fetch: (() => Promise.resolve(new Response('{}'))) as unknown as typeof fetch,
      sleep: () => Promise.resolve(),
    });
    try {
      await engine.start();
      assert.equal(engine.health().error?.kind, 'outdated-engine');
      assert.equal(children.length, 0);
      // Same size and mtime, so only the file identity tells the upgrade apart.
      replaceBinary(binary, 'version: 1.0.0 (build 13209, commit abc)');
      await engine.start();
      assert.equal(engine.health().state, 'ready');
      assert.equal(children.length, 1);
      // Downgraded under the running server, which then crashes: the restart is refused.
      replaceBinary(binary, OLD);
      children[0]!.die(1, null);
      // The restart runs the real `--version` probe; wait for it, up to the probe's timeout.
      for (let waited = 0; engine.health().state === 'starting' && waited < 5000; waited += 20) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(children.length, 1);
      assert.equal(engine.health().state, 'failed');
      assert.match(engine.health().error?.message ?? '', /b12359 is too old/);
    } finally {
      await engine.stop();
    }
  });
});
