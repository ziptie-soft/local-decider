/**
 * The `terminal.send` decision. Orca fires the hook when Orca, its CLI or a plugin is about to type
 * text into a terminal (a person typing is never hooked). Text that would run as a shell command
 * is checked against the deterministic guard only; no model is asked. Text for an agent's own TUI
 * is a prompt, not a command, and other hooks cover it. Any failure passes.
 */
import { guardHit, guardResult, type DenyResult } from './guard-result.ts';
import type { TerminalSendEvent } from './orca-types.ts';
import type { Settings } from './settings.ts';

export interface SendGuardDeps {
  readonly settings: () => Settings;
  /** True for a terminal an agent still runs in. Asked only after the guard flagged the text. */
  readonly isAgentTerminal: (terminalId: string) => Promise<boolean>;
}

export interface SendGuard {
  check(event: TerminalSendEvent): Promise<DenyResult>;
}

/** Text typed by Orca on someone's behalf runs when it is submitted, or holds a line break. */
function isChecked(event: TerminalSendEvent): boolean {
  if (event.inputKind !== 'driving') return false;
  return event.enter || (typeof event.text === 'string' && /[\r\n]/.test(event.text));
}

export function createSendGuard(deps: SendGuardDeps): SendGuard {
  return {
    async check(event) {
      try {
        const settings = deps.settings();
        if (settings.mode === 'off' || !isChecked(event) || typeof event.text !== 'string') {
          return undefined;
        }
        const hit = guardHit(event.text);
        // Only a hit pays for the agent lookup (`agents.list`, at most 300 ms): text for an agent's
        // own TUI is a prompt, not a shell command.
        if (hit === null || (await deps.isAgentTerminal(event.terminalId))) return undefined;
        return guardResult(hit, settings);
      } catch {
        return undefined;
      }
    },
  };
}
