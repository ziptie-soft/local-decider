import assert from 'node:assert/strict';
import { chmodSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { setSecretEnvNames } from '../src/engines/child-env.ts';
import {
  cachedLlamaServerVersion,
  llamaBuildNumber,
  llamaServerVersion,
} from '../src/engines/llama/version.ts';
import { tempPaths } from './helpers.ts';

function executable(file: string, output: string, stream: 1 | 2 = 1): void {
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' '${output}' >&${String(stream)}\n`);
  chmodSync(file, 0o700);
}

describe('llama-server version stamp', () => {
  it('parses the version and invalidates the cache when the binary mtime changes', async () => {
    const file = join(tempPaths().data, 'llama-server');
    executable(file, 'version: 12318');
    assert.equal(await llamaServerVersion(file), 'b12318');
    executable(file, 'version: 12319');
    utimesSync(file, new Date(), new Date(Date.now() + 2000));
    assert.equal(await llamaServerVersion(file), 'b12319');
  });

  it('reads the build number from semver version output', async () => {
    const file = join(tempPaths().data, 'llama-server');
    executable(file, 'version: 1.0.0-dev (build 12359, commit b1b770d90)', 2);
    assert.equal(await llamaServerVersion(file), 'b12359');
    executable(file, 'version: 0.9.0-dev (build 12110, commit cd959bae9)');
    utimesSync(file, new Date(), new Date(Date.now() + 2000));
    assert.equal(await llamaServerVersion(file), 'b12110');
  });

  it('falls back to a binary size and mtime stamp and returns null without a binary', async () => {
    const file = join(tempPaths().data, 'llama-server');
    executable(file, 'no version available');
    const stat = statSync(file);
    assert.equal(
      await llamaServerVersion(file),
      `stamp:${String(stat.size)}-${String(stat.mtimeMs)}`,
    );
    assert.equal(await llamaServerVersion(undefined), null);
  });

  it('returns the cached version without running the binary, until it changes', async () => {
    const file = join(tempPaths().data, 'llama-server');
    executable(file, 'version: 13209');
    assert.equal(cachedLlamaServerVersion(file), null);
    assert.equal(await llamaServerVersion(file), 'b13209');
    assert.equal(cachedLlamaServerVersion(file), 'b13209');
    utimesSync(file, new Date(), new Date(Date.now() + 2000));
    assert.equal(cachedLlamaServerVersion(file), null);
    assert.equal(cachedLlamaServerVersion(undefined), null);
  });

  it('reads build numbers only from bNNNNN versions', () => {
    assert.equal(llamaBuildNumber('b13209'), 13209);
    assert.equal(llamaBuildNumber('stamp:123-456'), undefined);
    assert.equal(llamaBuildNumber(null), undefined);
  });

  it('re-reads a binary replaced with the same size and mtime', async () => {
    const dir = tempPaths().data;
    const file = join(dir, 'llama-server');
    executable(file, 'version: 12359');
    // A whole-second mtime, which utimes can copy exactly.
    const mtime = new Date('2026-12-01T00:00:00Z');
    utimesSync(file, mtime, mtime);
    assert.equal(await llamaServerVersion(file), 'b12359');
    const upgrade = join(dir, 'llama-server.new');
    executable(upgrade, 'version: 13209');
    utimesSync(upgrade, mtime, mtime);
    renameSync(upgrade, file);
    assert.equal(statSync(file).mtimeMs, mtime.getTime());
    assert.equal(cachedLlamaServerVersion(file), null);
    assert.equal(await llamaServerVersion(file), 'b13209');
  });

  it('runs the probe with the engine environment, without gateway secrets', async () => {
    const file = join(tempPaths().data, 'llama-server');
    writeFileSync(file, `#!/bin/sh\nenv > "$0.env"\nprintf 'version: 13209\\n'\n`);
    chmodSync(file, 0o700);
    const saved = { token: process.env['LOCAL_DECIDER_TOKEN'], hf: process.env['HF_TOKEN'] };
    process.env['LOCAL_DECIDER_TOKEN'] = 'gateway-bearer';
    process.env['HF_TOKEN'] = 'token-env-secret';
    setSecretEnvNames(['HF_TOKEN']);
    try {
      assert.equal(await llamaServerVersion(file, { LLAMA_ARG_TEST: 'toolchain' }), 'b13209');
    } finally {
      setSecretEnvNames([]);
      for (const [name, value] of [
        ['LOCAL_DECIDER_TOKEN', saved.token],
        ['HF_TOKEN', saved.hf],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    const env = readFileSync(`${file}.env`, 'utf8');
    assert.doesNotMatch(env, /gateway-bearer|token-env-secret|LOCAL_DECIDER_TOKEN|HF_TOKEN/);
    assert.match(env, /^LLAMA_ARG_TEST=toolchain$/m);
    assert.match(env, /^PATH=/m);
  });

  it('settles within the timeout when the binary ignores SIGTERM and leaves a child', async () => {
    const file = join(tempPaths().data, 'llama-server');
    // The shell ignores SIGTERM, and `sleep` keeps the output pipes open after the shell dies.
    writeFileSync(file, `#!/bin/sh\ntrap '' TERM\nsleep 5\n`);
    chmodSync(file, 0o700);
    const started = Date.now();
    const version = await llamaServerVersion(file, undefined, 300);
    const elapsed = Date.now() - started;
    assert.match(version ?? '', /^stamp:/);
    assert.ok(elapsed < 2000, `settled after ${String(elapsed)} ms`);
  });
});
