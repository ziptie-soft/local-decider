/**
 * What the deterministic guard says about a shell command, as an Orca hook result. The tool gate
 * (`agent.tool.before`) and the terminal send guard (`terminal.send`) share it, so both refuse
 * with the same reason.
 */
import { guardCommand, MAX_COMMAND_CHARS, OVERSIZE_COMMAND, type GuardHit } from './core/guard.ts';
import type { Settings } from './settings.ts';

export const PREFIX = 'local-decider';
const DETAIL_CHARS = 120;

/** A hook's deny, or undefined to pass; the shape of both hooks' results. */
export type DenyResult = { readonly deny: string } | undefined;

export function oneLine(text: string): string {
  const flat = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  return flat.length > DETAIL_CHARS ? `${flat.slice(0, DETAIL_CHARS - 1)}…` : flat;
}

export function guardHit(command: string): GuardHit | null {
  return command.length > MAX_COMMAND_CHARS ? OVERSIZE_COMMAND : guardCommand(command);
}

/** A deny for a guard hit, or undefined when the hit only asks and asks pass. */
export function guardResult(hit: GuardHit, settings: Settings): DenyResult {
  if (hit.ask === true && settings.askAction === 'pass') return undefined;
  return { deny: `${PREFIX} guard: ${oneLine(hit.reason)}. Ask the user before retrying.` };
}
