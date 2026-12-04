/**
 * The "Preset models for Orca" editor's view model: pure functions from the presets answer to the
 * rows and fields it draws. No `orca` import, so node --test covers it.
 */
import { orcaPresetBody } from '../core/routing-presets.ts';
import type { PresetInput, PresetRow, PresetsView, Unavailable } from '../panel-protocol.ts';

export type PresetsAnswer = PresetsView | Unavailable;

export const PRESETS_TITLE = 'Preset models for Orca';
export const PRESETS_HELP = "No Orca API lists your agents' models, so type the model id.";
export const CLAUDE_PLACEHOLDER = 'claude/sonnet';
export const CODEX_PLACEHOLDER = 'codex/gpt-6.1';

const NONE = '—';
const DEFAULT_EFFORT = 'default';

/** `ld.presets` answers `{unavailable}` or `{presets}`; anything else is no answer. */
export function isPresetsAnswer(x: unknown): x is PresetsAnswer {
  if (typeof x !== 'object' || x === null) return false;
  return 'unavailable' in x ? typeof x.unavailable === 'string' : 'presets' in x;
}

const EFFORT_LABELS: readonly { value: string; label: string; thinking: string }[] = [
  { value: DEFAULT_EFFORT, label: 'Agent default', thinking: '' },
  { value: 'low', label: 'Low', thinking: 'low' },
  { value: 'medium', label: 'Medium', thinking: 'medium' },
  { value: 'high', label: 'High', thinking: 'high' },
  { value: 'xhigh', label: 'Extra high', thinking: 'xhigh' },
];

/** The Effort Select's options. */
export const EFFORT_OPTIONS: readonly { value: string; label: string }[] = EFFORT_LABELS.map(
  ({ value, label }) => ({ value, label }),
);

/** The Select value for a preset's `thinking`. */
export function effortValue(thinking: string | undefined): string {
  return thinking === undefined || thinking === '' ? DEFAULT_EFFORT : thinking;
}

function effortLabel(thinking: string | undefined): string {
  return EFFORT_LABELS.find((e) => e.value === effortValue(thinking))?.label ?? NONE;
}

/** The Table's rows: Preset, Claude Code, Codex, Effort. */
export function presetTableRows(
  view: PresetsView,
): readonly { key: string; cells: Readonly<Record<string, string>> }[] {
  return view.presets.map((row) => ({
    key: row.preset,
    cells: {
      preset: row.preset,
      claude: row.claude ?? NONE,
      codex: row.codex ?? NONE,
      effort: effortLabel(row.thinking),
    },
  }));
}

/** The Preset Select's options. */
export function presetOptions(view: PresetsView): readonly { value: string; label: string }[] {
  return view.presets.map((row) => ({ value: row.preset, label: row.preset }));
}

/** The preset the editor shows: the person's pick if it still exists, else the first. */
export function presetPicked(view: PresetsView, picked: string | null): PresetRow | undefined {
  return view.presets.find((row) => row.preset === picked) ?? view.presets[0];
}

/** What the editor's fields hold: a draft, else the saved value. */
export interface PresetDraft {
  readonly claude: string | null;
  readonly codex: string | null;
  readonly effort: string | null;
}

export function presetFields(row: PresetRow, draft: PresetDraft): PresetInput & { effort: string } {
  const effort = draft.effort ?? effortValue(row.thinking);
  return {
    preset: row.preset,
    claude: draft.claude ?? row.claude ?? '',
    codex: draft.codex ?? row.codex ?? '',
    thinking: EFFORT_LABELS.find((e) => e.value === effort)?.thinking ?? '',
    effort,
  };
}

/** The error under the editor for what is typed now; undefined when it could be saved. */
export function presetError(fields: PresetInput): string | undefined {
  const body = orcaPresetBody(fields);
  return body.ok ? undefined : body.error;
}

/** The line shown for a preset the panel can't edit; `cli` is the command that runs the CLI, if found. */
export function presetReadOnlyNote(cli: string | undefined): string {
  return cli === undefined
    ? "Has more models than the panel edits; change it with the local-decider CLI's routing map command (see More settings on the Plugin tab)."
    : `Has more models than the panel edits; change it with ${cli} routing map.`;
}
