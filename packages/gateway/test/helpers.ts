import type { LogRecord } from '@ziptie-soft/local-decider-core';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfig, type GatewayConfig } from '../src/config.ts';
import type { HostCapabilities } from '../src/engines/host-capabilities.ts';
import type { Paths } from '../src/paths.ts';
import { ensureControlToken } from '../src/report-token.ts';
import { openLogStore, SqliteLog } from '../src/sqlite-log.ts';

export function tempPaths(): Paths {
  const data = mkdtempSync(join(tmpdir(), 'ld-test-'));
  return {
    data,
    config: join(data, 'config'),
    logs: join(data, 'logs'),
    venvs: join(data, 'venvs'),
    engines: join(data, 'engines'),
    run: join(data, 'run'),
    models: join(data, 'models'),
  };
}

export function controlHeaders(paths: Paths): Record<string, string> {
  return { 'x-local-decider-control': ensureControlToken(paths) };
}

export function testConfig(overrides: Record<string, unknown> = {}): GatewayConfig {
  return parseConfig({ port: 0, ...overrides });
}

export { FakeEngine } from '../src/testing.ts';

/** A fixed accelerator probe result for tests: nothing found, so no real probe runs. */
export const NO_CAPABILITIES: HostCapabilities = {
  npu: { status: 'unavailable', evidence: 'stub' },
  nvidia: { status: 'unavailable', evidence: 'stub' },
  rocm: { status: 'unavailable', evidence: 'stub' },
  apple: { status: 'unavailable', evidence: 'stub' },
  vulkan: { status: 'unavailable', evidence: 'stub' },
  probedAt: 0,
};

export const stubCapabilities = (): Promise<HostCapabilities> => Promise.resolve(NO_CAPABILITIES);

/** A writable SQLite store on a fresh temp-dir file. */
export function tempLog(): SqliteLog {
  return SqliteLog.open(join(mkdtempSync(join(tmpdir(), 'ld-log-test-')), 'decider.db'));
}

/**
 * Every record, read through a short-lived read-only handle (a gateway may hold the writer).
 * The writer is flushed first so queued appends are in the file.
 */
export function readLog(paths: Paths, writer: { flushLog(): void }): LogRecord[] {
  writer.flushLog();
  const log = openLogStore(paths, { readOnly: true });
  try {
    return log.read();
  } finally {
    log.close();
  }
}
