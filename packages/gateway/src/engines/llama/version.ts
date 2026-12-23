import { execFile } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';

const VERSION_TIMEOUT_MS = 5000;
const MAX_OUTPUT_BYTES = 64 * 1024;

interface CachedVersion {
  readonly mtimeMs: number;
  readonly value: string;
}

const versions = new Map<string, CachedVersion>();

function versionOutput(binary: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      ['--version'],
      { encoding: 'utf8', maxBuffer: MAX_OUTPUT_BYTES, shell: false, timeout: VERSION_TIMEOUT_MS },
      // llama-server prints its version on stderr.
      (error, stdout, stderr) => (error === null ? resolve(`${stdout}\n${stderr}`) : reject(error)),
    );
  });
}

/** The binary's real path and mtime, or null when it is not a readable file. */
function binaryStat(
  binary: string | undefined,
): { real: string; mtimeMs: number; size: number } | null {
  if (binary === undefined) return null;
  try {
    const real = realpathSync(binary);
    const stat = statSync(real);
    return stat.isFile() ? { real, mtimeMs: stat.mtimeMs, size: stat.size } : null;
  } catch {
    return null;
  }
}

export async function llamaServerVersion(binary: string | undefined): Promise<string | null> {
  const stat = binaryStat(binary);
  if (stat === null) return null;
  const { real, mtimeMs, size } = stat;
  const cached = versions.get(real);
  if (cached?.mtimeMs === mtimeMs) return cached.value;
  const value = (await parseVersion(real)) ?? `stamp:${String(size)}-${String(mtimeMs)}`;
  versions.set(real, { mtimeMs, value });
  return value;
}

/**
 * What `llamaServerVersion` last read for this binary, without running it; null when it has not
 * run since the binary last changed.
 */
export function cachedLlamaServerVersion(binary: string | undefined): string | null {
  const stat = binaryStat(binary);
  if (stat === null) return null;
  const cached = versions.get(stat.real);
  return cached?.mtimeMs === stat.mtimeMs ? cached.value : null;
}

/** The build number of a `bNNNNN` version; undefined for a `stamp:` or unknown one. */
export function llamaBuildNumber(version: string | null): number | undefined {
  const match = version === null ? null : /^b(\d+)$/.exec(version);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

async function parseVersion(binary: string): Promise<string | null> {
  try {
    const output = await versionOutput(binary);
    // Current builds print `version: 1.0.0-dev (build 12359, commit …)`; older ones `version: 12318`.
    const match = /\bbuild\s+(\d+)/.exec(output) ?? /version:\s*(\d+)\s*(?:\(|$)/m.exec(output);
    return match?.[1] === undefined ? null : `b${match[1]}`;
  } catch {
    return null;
  }
}
