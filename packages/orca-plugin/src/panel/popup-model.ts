/**
 * Pure view functions for the Command risk counts and the mode meaning line. No `orca` import,
 * so node --test covers them; `panel.tsx` only draws what these return.
 */
import type { PolicyMode } from '../gateway.ts';
import type { RecentStats } from '../panel-protocol.ts';

export interface StatCell {
  readonly value: string;
  readonly label: string;
}

const MEANING: Readonly<Record<PolicyMode | 'unknown', string>> = {
  act: 'Asks before risky calls, blocks dangerous ones. Applies to every client.',
  shadow: 'Records verdicts only; asks and blocks nothing. Applies to every client.',
  off: 'The model rates nothing; the built-in guard still runs. Applies to every client.',
  unknown: 'The gateway did not report its mode.',
};

export function modeSummary(mode: PolicyMode | 'unknown'): string {
  return MEANING[mode];
}

export function statCells(
  recent: RecentStats | null,
  mode: PolicyMode | 'unknown',
): readonly StatCell[] {
  if (recent === null) return [];
  const { stats } = recent;
  const shadow = mode === 'shadow';
  return [
    { value: String(stats.decisions), label: 'decisions' },
    { value: String(stats.actions['ask'] ?? 0), label: shadow ? 'would ask' : 'asked' },
    { value: String(stats.actions['deny'] ?? 0), label: shadow ? 'would refuse' : 'refused' },
  ];
}

export function recentTitle(window: RecentStats['window']): string {
  return window === 'last-24h' ? 'Last 24 hours' : 'Since yesterday';
}

export function recentEmpty(recent: RecentStats | null): string | undefined {
  if (recent === null) return 'Stats unavailable.';
  if (recent.stats.decisions !== 0) return undefined;
  return recent.window === 'last-24h'
    ? 'No decisions in the last 24 hours.'
    : 'No decisions since yesterday.';
}

/** The model's file or path name without directories or a `.gguf` suffix. */
export function shortModel(id: string): string {
  const name = id.split(/[\\/]/).pop() ?? id;
  return name.replace(/\.gguf$/i, '') || id;
}
