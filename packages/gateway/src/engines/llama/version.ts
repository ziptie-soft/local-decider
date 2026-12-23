import { execFile, type ChildProcess } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';

import { engineChildEnv } from '../child-env.ts';

const VERSION_TIMEOUT_MS = 5000;
const MAX_OUTPUT_BYTES = 64 * 1024;

interface CachedVersion {
  /** `BinaryStat.identity` of the binary the value was read from. */
  readonly identity: string;
  readonly value: string;
}

const versions = new Map<string, CachedVersion>();

/** Settles within `timeoutMs`, even when the binary ignores SIGTERM or leaves a child behind. */
function versionOutput(
  binary: string,
  extraEnv: Readonly<Record<string, string>> | undefined,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess | undefined;
    // A grandchild holding the pipes keeps execFile's callback from firing after the kill.
    const timer = setTimeout(() => {
      child?.kill('SIGKILL');
      reject(new Error(`${binary} --version did not exit within ${String(timeoutMs)} ms`));
    }, timeoutMs);
    timer.unref();
    child = execFile(
      binary,
      ['--version'],
      {
        encoding: 'utf8',
        maxBuffer: MAX_OUTPUT_BYTES,
        shell: false,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        // The engine launch's environment: no gateway bearer or `tokenEnv` secrets.
        env: engineChildEnv(process.env, extraEnv),
      },
      (error, stdout, stderr) => {
        clearTimeout(timer);
        // llama-server prints its version on stderr.
        if (error === null) resolve(`${stdout}\n${stderr}`);
        else reject(error);
      },
    );
  });
}

interface BinaryStat {
  readonly real: string;
  readonly size: number;
  readonly mtimeMs: number;
  /**
   * Size, mtime, ctime, inode and device: a replaced binary differs even when its mtime was kept,
   * because a rename changes the inode and a rewrite the ctime.
   */
  readonly identity: string;
}

/** The binary's real path and file identity, or null when it is not a readable file. */
function binaryStat(binary: string | undefined): BinaryStat | null {
  if (binary === undefined) return null;
  try {
    const real = realpathSync(binary);
    const stat = statSync(real);
    if (!stat.isFile()) return null;
    const { size, mtimeMs, ctimeMs, ino, dev } = stat;
    const identity = [size, mtimeMs, ctimeMs, ino, dev].map(String).join(':');
    return { real, size, mtimeMs, identity };
  } catch {
    return null;
  }
}

/**
 * `bNNNNN` from `llama-server --version`, else a size and mtime stamp; null without a binary.
 * Cached per binary until its file identity changes. `extraEnv` is the toolchain's engine
 * environment, the same the launch adds. A probe that outlives `timeoutMs` counts as no version.
 */
export async function llamaServerVersion(
  binary: string | undefined,
  extraEnv?: Readonly<Record<string, string>>,
  timeoutMs = VERSION_TIMEOUT_MS,
): Promise<string | null> {
  const stat = binaryStat(binary);
  if (stat === null) return null;
  const { real, size, mtimeMs, identity } = stat;
  const cached = versions.get(real);
  if (cached?.identity === identity) return cached.value;
  const value =
    (await parseVersion(real, extraEnv, timeoutMs)) ?? `stamp:${String(size)}-${String(mtimeMs)}`;
  versions.set(real, { identity, value });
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
  return cached?.identity === stat.identity ? cached.value : null;
}

/** The build number of a `bNNNNN` version; undefined for a `stamp:` or unknown one. */
export function llamaBuildNumber(version: string | null): number | undefined {
  const match = version === null ? null : /^b(\d+)$/.exec(version);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

async function parseVersion(
  binary: string,
  extraEnv: Readonly<Record<string, string>> | undefined,
  timeoutMs: number,
): Promise<string | null> {
  try {
    const output = await versionOutput(binary, extraEnv, timeoutMs);
    // Current builds print `version: 1.0.0-dev (build 12359, commit …)`; older ones `version: 12318`.
    const match = /\bbuild\s+(\d+)/.exec(output) ?? /version:\s*(\d+)\s*(?:\(|$)/m.exec(output);
    return match?.[1] === undefined ? null : `b${match[1]}`;
  } catch {
    return null;
  }
}
