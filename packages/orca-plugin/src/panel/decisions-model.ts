/**
 * The Decisions tab's view model: pure functions from `PanelState` to the rows it draws. No `orca`
 * import, so node --test covers it.
 */
import type { PolicyMode } from '../gateway.ts';
import type { DecisionPolicy, PanelState, VariantPolicy } from '../panel-protocol.ts';
import type { ModeOption } from './model.ts';

/** The policies whose mode the Decisions tab sets (command risk keeps its Overview card). */
export type ModeCardPolicy = 'routing' | 'turn-outcome';

const MODE_LABELS: Readonly<Record<PolicyMode, string>> = {
  off: 'Off',
  shadow: 'Shadow',
  act: 'Act',
};

const MODE_TEXT: Readonly<Record<ModeCardPolicy, Readonly<Record<PolicyMode, string>>>> = {
  'routing': {
    off: 'Launches start on the model Orca asks for.',
    shadow: 'Picks a preset and records it; launches are unchanged.',
    act: "Launches start on the chosen preset's model and effort. Permissions never change.",
  },
  'turn-outcome': {
    off: 'Turns are not classified.',
    shadow: 'Classifies each turn and records it; no notification.',
    act: 'Shows an Orca notification when a turn needs input, is stuck or failed.',
  },
};

const MODES: readonly PolicyMode[] = ['off', 'shadow', 'act'];

/** The Mode radio's options for a policy. */
export function decisionModeOptions(policy: ModeCardPolicy): readonly ModeOption[] {
  return MODES.map((value) => ({
    value,
    label: MODE_LABELS[value],
    description: MODE_TEXT[policy][value],
  }));
}

/** The gateway's mode for `policy`, or `unknown` when the gateway did not list it. */
export function decisionMode(state: PanelState, policy: DecisionPolicy): PolicyMode | 'unknown' {
  return state.decisions.find((d) => d.id === policy)?.mode ?? 'unknown';
}

/**
 * The mode the radio shows: the person's pick, else the gateway's mode. Nothing when the mode is
 * unknown or control is not `ok`.
 */
export function decisionPicked(
  state: PanelState,
  policy: DecisionPolicy,
  picked: PolicyMode | undefined,
): PolicyMode | undefined {
  if (picked !== undefined) return picked;
  const mode = decisionMode(state, policy);
  return state.control !== 'ok' || mode === 'unknown' ? undefined : mode;
}

const SETTING_NAMES: Readonly<Record<ModeCardPolicy, string>> = {
  'routing': 'Routing',
  'turn-outcome': 'End of turn',
};

/** The muted line shown when the plugin's own setting stops it sending for `policy`. */
export function sendsNothing(state: PanelState, policy: ModeCardPolicy): string | undefined {
  const setting = policy === 'routing' ? state.settings.routing : state.settings.turnOutcome;
  if (setting !== 'off') return undefined;
  const name = SETTING_NAMES[policy];
  return `Orca sends nothing: the plugin's ${name} setting is off (Plugin tab).`;
}

/** The variants the Select offers for `policy`; empty unless there are at least two. */
export function variantOptions(
  state: PanelState,
  policy: VariantPolicy,
): readonly { value: string; label: string }[] {
  const { variants } = state.decisions.find((d) => d.id === policy) ?? {
    variants: [],
  };
  return variants.length < 2 ? [] : variants.map((v) => ({ value: v.id, label: v.id }));
}

/** The variant the Select shows: the person's pick, else the one answering now. */
export function variantPicked(
  state: PanelState,
  policy: VariantPolicy,
  picked: string | undefined,
): string | undefined {
  return picked ?? state.decisions.find((d) => d.id === policy)?.variant;
}

/** The description of `variant`, shown as the hint below the Select. */
export function variantHint(
  state: PanelState,
  policy: VariantPolicy,
  variant: string | undefined,
): string | undefined {
  const text = state.decisions.find((d) => d.id === policy)?.variants.find((v) => v.id === variant);
  return text === undefined || text.description === '' ? undefined : text.description;
}

/** The text above the cards. */
export const DECISIONS_NOTE =
  'These change the gateway for every client: Claude Code and Codex hooks, pi, Paseo and Orca.';
