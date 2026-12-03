/**
 * Says when a launched agent's hooks never arrive. A PTY wrapper in the shell's start-up files
 * puts its own PTY between the pane and the agent, and Orca then drops that agent's hooks: the
 * plugin sees the launch but never an `agent.status.changed` from the terminal. After a grace
 * period the terminal is logged once and counted for the panel, until a status arrives from it.
 * It holds terminal ids only: never terminal text, commands, prompts or tokens.
 */
import { addBounded, setBounded } from './bounded.ts';

/** How long a launched agent may stay silent before it is reported. */
export const HOOK_WAIT_MS = 60_000;

export interface HookWatchDeps {
  /** Runs `fn` after `ms`; returns a cancel function. */
  readonly after: (fn: () => void, ms: number) => () => void;
  readonly log: (message: string) => void;
  /** The count of silent terminals changed. */
  readonly onChange: () => void;
}

export interface HookWatch {
  /** A Claude Code agent was launched in `terminalId`. Never throws. */
  launched(terminalId: string): void;
  /** An agent status arrived from `terminalId`. Never throws. */
  seen(terminalId: string): void;
  /** Launched agents whose hooks have not been seen after the wait. */
  silent(): number;
  /** Cancel every timer. */
  dispose(): void;
}

function warning(terminalId: string): string {
  return `local-decider: no agent status from terminal ${terminalId} after 60 s; a PTY wrapper in the shell start-up may hide its hooks (see README, Troubleshooting)`;
}

export function createHookWatch(deps: HookWatchDeps): HookWatch {
  /** Terminals waiting for their first status, with the cancel function of their timer. */
  const waiting = new Map<string, () => void>();
  const silent = new Set<string>();
  const logged = new Set<string>();

  function expire(terminalId: string): void {
    if (!waiting.delete(terminalId)) return;
    addBounded(silent, terminalId);
    if (!logged.has(terminalId)) {
      addBounded(logged, terminalId);
      deps.log(warning(terminalId));
    }
    deps.onChange();
  }

  return {
    launched(terminalId) {
      try {
        waiting.get(terminalId)?.();
        setBounded(
          waiting,
          terminalId,
          deps.after(() => expire(terminalId), HOOK_WAIT_MS),
        );
      } catch {
        // a failing timer never reaches the launch
      }
    },
    seen(terminalId) {
      waiting.get(terminalId)?.();
      waiting.delete(terminalId);
      if (silent.delete(terminalId)) deps.onChange();
    },
    silent: () => silent.size,
    dispose() {
      for (const cancel of waiting.values()) cancel();
      waiting.clear();
    },
  };
}
