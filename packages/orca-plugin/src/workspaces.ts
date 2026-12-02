/**
 * Maps an Orca workspace id to its folder. A worktree id is `<repoId>::<path>`, so the path is
 * read from the id when it holds one; otherwise it comes from `workspace.list` (`workspace:read`),
 * cached and re-read at most every `REFRESH_MS`, or when an id is missing; a hook never waits for
 * it longer than the timeout it passes. Only local workspaces get a path: the gateway runs on this
 * machine, and Orca does not hook SSH or WSL agents yet.
 */

const REFRESH_MS = 30_000;
const WSL_PATH = /^(?:\\\\wsl\.localhost\\|\\\\wsl\$\\|\/\/wsl\.localhost\/)/i;

/** The absolute local path after `::` in a worktree id, if any. */
export function pathInId(workspaceId: string): string | undefined {
  const at = workspaceId.indexOf('::');
  if (at < 0) return undefined;
  const path = workspaceId.slice(at + 2);
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) ? path : undefined;
}

export type HostCall = (method: string, params?: unknown) => Promise<unknown>;

interface Row {
  readonly id?: unknown;
  readonly path?: unknown;
  readonly hostId?: unknown;
}

function isLocal(row: Row): boolean {
  return (row.hostId === 'local' || row.hostId === null) && typeof row.path === 'string';
}

/** `id → path` for the local rows of a `workspace.list` answer. */
export function pathsOf(reply: unknown): Map<string, string> {
  const paths = new Map<string, string>();
  const rows = (reply as { workspaces?: unknown } | null)?.workspaces;
  if (!Array.isArray(rows)) return paths;
  for (const row of rows as Row[]) {
    if (typeof row.id !== 'string' || !isLocal(row)) continue;
    const path = row.path as string;
    if (path !== '' && !WSL_PATH.test(path)) paths.set(row.id, path);
  }
  return paths;
}

function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export interface WorkspacePaths {
  readonly refresh: () => Promise<void>;
  readonly cwdFor: (workspaceId: string | null, timeoutMs: number) => Promise<string | undefined>;
}

export function createWorkspacePaths(call: HostCall, now: () => number = Date.now): WorkspacePaths {
  let paths = new Map<string, string>();
  let readAt = Number.NEGATIVE_INFINITY;
  let pending: Promise<void> | null = null;

  function refresh(): Promise<void> {
    pending ??= call('workspace.list')
      .then((reply) => {
        paths = pathsOf(reply);
        readAt = now();
      })
      .catch(() => {})
      .finally(() => {
        pending = null;
      });
    return pending;
  }

  return {
    refresh,
    async cwdFor(workspaceId: string | null, timeoutMs: number): Promise<string | undefined> {
      if (workspaceId === null) return undefined;
      const inId = pathInId(workspaceId);
      if (inId !== undefined) return WSL_PATH.test(inId) ? undefined : inId;
      const stale = now() - readAt > REFRESH_MS;
      if (stale || !paths.has(workspaceId)) await within(refresh(), timeoutMs);
      return paths.get(workspaceId);
    },
  };
}
