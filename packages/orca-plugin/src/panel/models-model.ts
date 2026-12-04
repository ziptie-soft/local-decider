/**
 * The Models tab's view model: pure functions from the gateway's model list to the rows it draws.
 * No `orca` import, so node --test covers it.
 */
import type { DownloadRow, ModelRow } from '../core/engine-summary.ts';
import type { ModelsView, Unavailable } from '../panel-protocol.ts';

export const MODELS_URL = 'https://github.com/ziptie-soft/local-decider/blob/master/docs/models.md';

export const MODELS_DESCRIPTION =
  'Answers every decision without a model of its own. Gateway wide.';

const NONE = '—';

/** What `ld.models` answered: the view, or why there is none. */
export type ModelsAnswer = ModelsView | Unavailable;

export function isUnavailable(answer: ModelsAnswer): answer is Unavailable {
  return 'unavailable' in answer;
}

/** `ld.models` answers `{unavailable}` or a view; anything else is no answer. */
export function isModelsAnswer(x: unknown): x is ModelsAnswer {
  if (typeof x !== 'object' || x === null) return false;
  return 'unavailable' in x ? typeof x.unavailable === 'string' : 'models' in x && 'active' in x;
}

/** "1.5 GB"; a dash when the gateway gave no size. */
export function formatSize(gb: number | null): string {
  return gb === null ? NONE : `${Number(gb.toFixed(1))} GB`;
}

function runtimeLabel(view: ModelsView, engine: string | null): string {
  if (engine === null) return NONE;
  return view.engines.find((e) => e.id === engine)?.label ?? engine;
}

function inUse(view: ModelsView, row: ModelRow): boolean {
  const { active } = view;
  return active !== null && active.engine === row.engine && active.model === row.id;
}

/** The State column: "In use", "Downloaded", "Not downloaded" or "Too big for this machine". */
export function modelState(view: ModelsView, row: ModelRow): string {
  if (inUse(view, row)) return 'In use';
  if (!row.fits) return 'Too big for this machine';
  return row.installed ? 'Downloaded' : 'Not downloaded';
}

export interface ModelTableRow {
  readonly key: string;
  readonly cells: Readonly<Record<string, string>>;
}

export function modelKey(row: ModelRow): string {
  return `${row.engine}/${row.id}`;
}

/** One table row per model, in the order the gateway lists them. */
export function modelTableRows(view: ModelsView): readonly ModelTableRow[] {
  return view.models.map((row) => ({
    key: modelKey(row),
    cells: {
      model: row.label,
      runtime: runtimeLabel(view, row.engine),
      size: formatSize(row.memoryGb),
      state: modelState(view, row),
    },
  }));
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The Default model card's rows: Model, Runtime, State, Selection and Recommended. */
export function defaultModelItems(
  view: ModelsView,
): readonly { readonly label: string; readonly value: string }[] {
  const { active, recommendation } = view;
  const selection =
    active?.selectionMode === 'auto'
      ? 'Automatic'
      : active?.selectionMode === 'manual'
        ? 'Manual'
        : NONE;
  return [
    { label: 'Model', value: active?.label ?? active?.model ?? NONE },
    { label: 'Runtime', value: runtimeLabel(view, active?.engine ?? null) },
    { label: 'State', value: active?.state == null ? NONE : capitalize(active.state) },
    { label: 'Selection', value: selection },
    {
      label: 'Recommended',
      value:
        recommendation === undefined ? NONE : `${recommendation.label} · ${recommendation.reason}`,
    },
  ];
}

/** The row behind the table's selected key, or undefined when nothing is selected. */
export function selectedModel(view: ModelsView, keys: readonly string[]): ModelRow | undefined {
  const key = keys[0];
  return key === undefined ? undefined : view.models.find((row) => modelKey(row) === key);
}

/** Whether "Use as default" applies: the gateway can switch, and the model is installed and fits. */
export function canUseAsDefault(view: ModelsView, row: ModelRow | undefined): row is ModelRow {
  return view.switchable && row !== undefined && row.installed && row.fits && !inUse(view, row);
}

/** Whether "Use automatic" applies: the gateway can switch and a model was picked by hand. */
export function canUseAutomatic(view: ModelsView): boolean {
  return view.switchable && view.active?.selectionMode === 'manual';
}

/** Whether "Download" applies: the model is not on disk and is not downloading now. */
export function canDownload(view: ModelsView, row: ModelRow | undefined): row is ModelRow {
  return row !== undefined && !row.installed && !downloadOf(view, row, 'running');
}

/** Whether "Remove" applies: the model is on disk and is not the one in use. */
export function canRemove(view: ModelsView, row: ModelRow | undefined): row is ModelRow {
  return row !== undefined && row.installed && !inUse(view, row);
}

function downloadOf(
  view: ModelsView,
  row: ModelRow,
  state: DownloadRow['state'],
): DownloadRow | undefined {
  return view.downloads.find(
    (d) => d.engine === row.engine && d.model === row.id && d.state === state,
  );
}

/** Whether any download is running, so the tab keeps polling. */
export function hasRunningDownload(answer: ModelsAnswer | null): boolean {
  return (
    answer !== null && !isUnavailable(answer) && answer.downloads.some((d) => d.state === 'running')
  );
}

export interface DownloadBar {
  readonly key: string;
  readonly label: string;
  /** 0 to 100, or undefined while the gateway reports none. */
  readonly value?: number;
}

/** One bar per running download: "Downloading <label>". */
export function downloadBars(view: ModelsView): readonly DownloadBar[] {
  return view.downloads
    .filter((d) => d.state === 'running')
    .map((d) => {
      const row = view.models.find((m) => m.engine === d.engine && m.id === d.model);
      const bar = { key: `${d.engine}/${d.model}`, label: `Downloading ${row?.label ?? d.model}` };
      return d.progress === null
        ? bar
        : { ...bar, value: Math.round(Math.min(1, Math.max(0, d.progress)) * 100) };
    });
}

export const NOT_SWITCHABLE_NOTE =
  "This gateway's engine can't switch models (remote or engine.url).";

export const IDLE_HINT =
  'Frees memory when no decision has come for that long; it loads again on the next decision.';

const NEVER = 'never';
const IDLE_CHOICES: readonly {
  readonly minutes: number;
  readonly label: string;
}[] = [
  { minutes: 5, label: 'After 5 min' },
  { minutes: 15, label: 'After 15 min' },
  { minutes: 30, label: 'After 30 min' },
  { minutes: 60, label: 'After 1 hour' },
  { minutes: 240, label: 'After 4 hours' },
];

/** The current choice's Select value: "never", the idle minutes, or undefined when unknown. */
export function idleValue(view: ModelsView): string | undefined {
  const { active } = view;
  if (active?.lifecycle === 'eager') return NEVER;
  if (active?.lifecycle === 'lazy' && active.idleUnloadMinutes !== null) {
    return String(active.idleUnloadMinutes);
  }
  return undefined;
}

/** "Unload when idle" options, plus "After N min" for a custom current value. */
export function idleOptions(
  view: ModelsView,
): readonly { readonly value: string; readonly label: string }[] {
  const options = [
    { value: NEVER, label: 'Never (keep loaded)' },
    ...IDLE_CHOICES.map((c) => ({ value: String(c.minutes), label: c.label })),
  ];
  const current = idleValue(view);
  if (current !== undefined && !options.some((o) => o.value === current)) {
    options.push({ value: current, label: `After ${current} min` });
  }
  return options;
}

/** The `ld.lifecycle` minutes for a Select value: null for "never". */
export function idleMinutes(value: string): number | null {
  return value === NEVER ? null : Number(value);
}
