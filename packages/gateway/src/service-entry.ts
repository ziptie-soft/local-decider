/**
 * The command a launchd agent or systemd unit runs `gateway run` with. The CLI's own paths move:
 * a version manager installs each Node release in its own directory, and pnpm reinstalls a global
 * package under a new hashed directory. So the unit prefers paths that stay put across both: the
 * `local-decider` bin found on PATH (or in pnpm's global bin directory) when it starts this same
 * package, and the version manager's node shim when it runs the same Node major.
 */
import { execFileSync } from 'node:child_process';
import { closeSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join } from 'node:path';

const BIN_NAME = 'local-decider';

/** `gateway run`'s own form of Node's flag, for a bin shim that cannot pass Node flags. */
export const ENV_FILE_FLAG = '--env-file-if-exists';

export interface EntryDeps {
  readonly execPath: string;
  readonly execArgv: readonly string[];
  /** The running CLI script (`process.argv[1]`). */
  readonly script: string;
  /** The running Node version (`process.versions.node`). */
  readonly version: string;
  readonly env: NodeJS.ProcessEnv;
  readonly exists: (file: string) => boolean;
  readonly realpath: (file: string) => string | undefined;
  /** A small text file's contents, else undefined (missing, unreadable or too big). */
  readonly readText: (file: string) => string | undefined;
  /** The version a Node binary reports when started the way a service starts it, else undefined. */
  readonly nodeVersion: (binary: string) => string | undefined;
}

export interface ServiceEntry {
  readonly command: readonly string[];
  /** A Node binary whose path survives version bumps, for the service PATH; undefined if none. */
  readonly stableNode: string | undefined;
}

/** Version-manager install paths and the shim that outlives each release. */
const STABLE_NODE_RULES: readonly (readonly [RegExp, string])[] = [
  [/^(.*)\/installs\/node\/[^/]+\/bin\/node$/, '$1/shims/node'], // mise
  [/^(.*)\/installs\/nodejs\/[^/]+\/bin\/node$/, '$1/shims/node'], // asdf
  [/^(.*)\/tools\/image\/node\/[^/]+\/bin\/node$/, '$1/bin/node'], // volta
  [/^(.*)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/, '$1/opt/$2/bin/node'], // Homebrew
];

/** The version-independent path for a versioned Node install, unchecked; else undefined. */
export function stableNodeCandidate(execPath: string): string | undefined {
  for (const [pattern, replacement] of STABLE_NODE_RULES) {
    if (pattern.test(execPath)) return execPath.replace(pattern, replacement);
  }
  return undefined;
}

const major = (version: string): string => version.replace(/^v/, '').split('.')[0] ?? '';

/** The stable Node path when it exists and runs the same major as this process. */
export function stableNode(deps: EntryDeps): string | undefined {
  const candidate = stableNodeCandidate(deps.execPath);
  if (candidate === undefined || !deps.exists(candidate)) return undefined;
  const reported = deps.nodeVersion(candidate);
  return reported !== undefined && major(reported) === major(deps.version) ? candidate : undefined;
}

/** Where a global `local-decider` bin may live: PATH first, then pnpm's global bin directories. */
export function binCandidates(env: NodeJS.ProcessEnv, home: string): string[] {
  const pathDirs = (env['PATH'] ?? '').split(delimiter);
  const pnpmHome = env['PNPM_HOME'];
  const pnpmDirs = [
    ...(pnpmHome === undefined || pnpmHome === '' ? [] : [pnpmHome]),
    join(home, 'Library', 'pnpm'),
    join(home, '.local', 'share', 'pnpm'),
  ].flatMap((dir) => [dir, join(dir, 'bin')]);
  const dirs = [...pathDirs, ...pnpmDirs].filter(
    // A project's node_modules/.bin belongs to that checkout, not to the user.
    (dir) => isAbsolute(dir) && !dir.split('/').includes('node_modules'),
  );
  return [...new Set(dirs.map((dir) => join(dir, BIN_NAME)))];
}

type ShimKind = 'script' | 'shell';

/** A shell shim that execs `realScript` (pnpm writes `# cmd-shim-target=<path>`). */
function shellShimTargets(text: string, realScript: string, deps: EntryDeps): boolean {
  if (!text.startsWith('#!')) return false;
  const target = /^# cmd-shim-target=(.+)$/m.exec(text)?.[1]?.trim();
  if (target !== undefined) return deps.realpath(target) === realScript;
  return text.includes(deps.script) || text.includes(realScript);
}

function shimKind(candidate: string, realScript: string, deps: EntryDeps): ShimKind | undefined {
  const real = deps.realpath(candidate);
  if (real === undefined) return undefined;
  // npm, yarn and bun link the bin straight to the script.
  if (real === realScript) return 'script';
  const text = deps.readText(real);
  return text !== undefined && shellShimTargets(text, realScript, deps) ? 'shell' : undefined;
}

/** The first `local-decider` bin that starts this same CLI script. */
export function findBinShim(
  deps: EntryDeps,
  home: string = deps.env['HOME'] ?? homedir(),
): { readonly path: string; readonly kind: ShimKind } | undefined {
  const realScript = deps.realpath(deps.script);
  if (realScript === undefined) return undefined;
  for (const candidate of binCandidates(deps.env, home)) {
    const kind = shimKind(candidate, realScript, deps);
    if (kind !== undefined) return { path: candidate, kind };
  }
  return undefined;
}

/**
 * The service's `gateway run` command. A shell shim cannot pass Node flags, so it is used only
 * when this process runs with none; otherwise Node runs the script (through a linked bin when one
 * exists), with the stable Node path when there is one. Falls back to this process's own paths.
 */
export function serviceEntry(deps: EntryDeps = defaultEntryDeps()): ServiceEntry {
  const node = stableNode(deps);
  const shim = findBinShim(deps);
  if (shim?.kind === 'shell' && deps.execArgv.length === 0) {
    return { command: [shim.path, 'gateway', 'run'], stableNode: node };
  }
  const script = shim?.kind === 'script' ? shim.path : deps.script;
  return {
    command: [node ?? deps.execPath, ...deps.execArgv, script, 'gateway', 'run'],
    stableNode: node,
  };
}

/** Whether a service command starts the bin shim itself rather than Node. */
export function isShimCommand(command: readonly string[]): boolean {
  return command[0] !== undefined && basename(command[0]) === BIN_NAME;
}

const MAX_SHIM_BYTES = 64 * 1024;

/** Reads through one descriptor, at most one byte past the limit, so no stat can go stale. */
function readSmallText(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(MAX_SHIM_BYTES + 1);
    let length = 0;
    for (let n = 1; n > 0 && length < buffer.length; length += n) {
      n = readSync(fd, buffer, length, buffer.length - length, null);
    }
    return length > MAX_SHIM_BYTES ? undefined : buffer.toString('utf8', 0, length);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function realpathOrUndefined(file: string): string | undefined {
  try {
    return realpathSync(file);
  } catch {
    return undefined;
  }
}

/** Run the binary as launchd or systemd would: from `/`, with a bare environment. */
function serviceNodeVersion(binary: string, home: string): string | undefined {
  try {
    return execFileSync(binary, ['-p', 'process.versions.node'], {
      cwd: '/',
      env: { HOME: home, PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
    }).trim();
  } catch {
    return undefined;
  }
}

export function defaultEntryDeps(): EntryDeps {
  const home = process.env['HOME'] ?? homedir();
  return {
    execPath: process.execPath,
    execArgv: process.execArgv,
    script: process.argv[1] ?? '',
    version: process.versions.node,
    env: process.env,
    exists: (file) => realpathOrUndefined(file) !== undefined,
    realpath: realpathOrUndefined,
    readText: readSmallText,
    nodeVersion: (binary) => serviceNodeVersion(binary, home),
  };
}

/**
 * Strip `--env-file-if-exists=<file>` from `gateway run`'s arguments and load the file the way
 * Node's flag does: a missing file is skipped and variables already set win.
 */
export function takeEnvFileArg(
  args: readonly string[],
  load: (file: string) => void = (file) => process.loadEnvFile(file),
): string[] {
  const prefix = `${ENV_FILE_FLAG}=`;
  const rest: string[] = [];
  for (const arg of args) {
    if (!arg.startsWith(prefix)) {
      rest.push(arg);
      continue;
    }
    try {
      load(arg.slice(prefix.length));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return rest;
}
