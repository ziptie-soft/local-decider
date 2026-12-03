/**
 * Which terminals an agent runs in, for the `terminal.send` guard. `agent.status.changed` names
 * them, but Orca sends no event when an agent exits; it only clears that agent's status, which the
 * `agents.list` host call reflects. So a remembered terminal is confirmed with `agents.list`
 * before the guard skips it. Every failure keeps the skip, as before.
 */
import { setBounded } from './bounded.ts';

/** Longest wait for `agents.list`; the `terminal.send` hook has 2 s in all. */
const AGENTS_LIST_TIMEOUT_MS = 300;

export interface AgentTerminals {
  /** Note that an agent runs in `terminalId`; `workspace` is the workspace it belongs to, if known. */
  remember(terminalId: string, workspace: unknown): void;
  /** True unless the terminal is unknown, or `agents.list` shows its agent is gone (forgotten). */
  isAgent(terminalId: string): Promise<boolean>;
}

export interface AgentTerminalsOptions {
  readonly timeoutMs?: number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

interface Entry {
  readonly workspace: string | undefined;
}

/** `undefined` when `agents.list` gave an unexpected shape, else the terminal ids it lists. */
function listedTerminals(reply: unknown): ReadonlySet<string> | undefined {
  if (typeof reply !== 'object' || reply === null) return undefined;
  const agents = (reply as { agents?: unknown }).agents;
  if (!Array.isArray(agents)) return undefined;
  const ids = new Set<string>();
  for (const agent of agents) {
    const id =
      typeof agent === 'object' && agent !== null
        ? (agent as { terminalId?: unknown }).terminalId
        : null;
    if (typeof id === 'string') ids.add(id);
  }
  return ids;
}

export function createAgentTerminals(
  call: (method: string, params?: unknown) => Promise<unknown>,
  options: AgentTerminalsOptions = {},
): AgentTerminals {
  const timeoutMs = options.timeoutMs ?? AGENTS_LIST_TIMEOUT_MS;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  const known = new Map<string, Entry>();

  /** The listed terminal ids, or `undefined` on a failure, a timeout or an odd reply. */
  async function listed(workspace: string | undefined): Promise<ReadonlySet<string> | undefined> {
    let handle: unknown;
    const timeout = new Promise<undefined>((resolve) => {
      handle = setTimer(() => resolve(undefined), timeoutMs);
    });
    try {
      const request = call(
        'agents.list',
        workspace === undefined ? undefined : { workspaceId: workspace },
      );
      return listedTerminals(await Promise.race([request, timeout]));
    } catch {
      return undefined;
    } finally {
      clearTimer(handle);
    }
  }

  return {
    remember(terminalId, workspace) {
      const named = typeof workspace === 'string' && workspace !== '' ? workspace : undefined;
      setBounded(known, terminalId, { workspace: named ?? known.get(terminalId)?.workspace });
    },
    async isAgent(terminalId) {
      const entry = known.get(terminalId);
      if (entry === undefined) return false;
      const ids = await listed(entry.workspace);
      if (ids === undefined || ids.has(terminalId)) return true;
      // A status event that arrived meanwhile replaced the entry: the agent is alive.
      if (known.get(terminalId) === entry) known.delete(terminalId);
      return known.has(terminalId);
    },
  };
}
