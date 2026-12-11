import { constants, fchmodSync, fstatSync, mkdirSync, openSync, closeSync } from 'node:fs';

import type { Paths } from './paths.ts';

export const PRIVATE_MODE = 0o700;

/** Create and verify runtime directories using descriptors so checks apply to opened objects. */
export function ensurePrivatePaths(paths: Paths, includeGateway = false): void {
  const dirs = [
    paths.data,
    paths.run,
    paths.logs,
    ...(includeGateway ? [`${paths.data}/gateway`] : []),
  ];
  for (const dir of dirs) ensurePrivateDirectory(dir);
}

/** Create `dir` (and its parents) and make sure it is ours and not group- or world-writable. */
function ensurePrivateDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_MODE });
  let fd: number | undefined;
  try {
    fd = openSync(dir, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
    const stat = fstatSync(fd);
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) {
      throw new Error(`unsafe private directory: ${dir}`);
    }
    if ((stat.mode & 0o022) !== 0) fchmodSync(fd, PRIVATE_MODE);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function trySetUmask(mask: number): number | undefined {
  try {
    return process.umask(mask);
  } catch {
    return undefined; // A worker thread cannot set it.
  }
}

/**
 * Run the synchronous `create` with the owner bits cleared from the umask, so directories it
 * creates keep owner access (a umask of 0777 would leave them mode 0000 and unusable); group and
 * other bits stay masked. The umask is restored before returning.
 */
export function withOwnerAccess<T>(create: () => T): T {
  // Set a safe mask first: reading the umask alone is deprecated.
  const previous = trySetUmask(0o077);
  if (previous === undefined) {
    return create();
  }
  try {
    process.umask(previous & 0o077);
    return create();
  } finally {
    process.umask(previous);
  }
}

/**
 * Create `dir` (and its parents) and check it without repairing it: `dir` itself may not be a
 * symlink, and a directory that is not ours or is group- or world-writable is refused.
 */
export function ensureStrictPrivateDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_MODE });
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    const uid = process.getuid?.();
    if ((uid !== undefined && stat.uid !== uid) || (stat.mode & 0o022) !== 0) {
      throw new Error(`unsafe private directory: ${dir}`);
    }
  } finally {
    closeSync(fd);
  }
}
