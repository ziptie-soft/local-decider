/**
 * The Models tab's benchmark card: pure functions from the gateway's benchmark job to the text and
 * rows it draws. No `orca` import, so node --test covers it.
 */
import type { BenchmarkSummary, BenchmarkTarget } from '../core/benchmark-summary.ts';
import type { BenchmarkView, ModelsView, Unavailable } from '../panel-protocol.ts';
import type { ModelTableRow } from './models-model.ts';

export const BENCHMARK_DESCRIPTION =
  'Times every installed model on every runtime, one at a time, with a typical prompt.';

export const BENCHMARK_WARNING =
  'While it runs, every decision fails open: the built-in guard still refuses what it flags, but no model rates calls. Your model comes back when it ends.';

const NONE = '—';

/** What `ld.benchmark` answered: the view, or why there is none. */
export type BenchmarkAnswer = BenchmarkView | Unavailable;

/** `ld.benchmark` answers `{unavailable}` or a view; anything else is no answer. */
export function isBenchmarkAnswer(x: unknown): x is BenchmarkAnswer {
  if (typeof x !== 'object' || x === null) return false;
  return 'unavailable' in x ? typeof x.unavailable === 'string' : 'state' in x && 'targets' in x;
}

/** Whether a run is going (or stopping), so the card polls and shows the warning. */
export function isBenchmarkRunning(answer: BenchmarkAnswer | null): boolean {
  return (
    answer !== null &&
    !('unavailable' in answer) &&
    (answer.state === 'running' || answer.state === 'cancelling')
  );
}

/** "About 4 min for 6 runs."; undefined when there is nothing to measure or no estimate. */
export function etaLine(view: BenchmarkView): string | undefined {
  const running = view.state === 'running' || view.state === 'cancelling';
  const total = running ? view.total : (view.preview?.total ?? 0);
  const seconds = running ? view.etaSeconds : (view.preview?.etaSeconds ?? null);
  if (total === 0 || seconds === null) return undefined;
  const minutes = Math.max(1, Math.round(seconds / 60));
  return `About ${minutes} min for ${total} run${total === 1 ? '' : 's'}.`;
}

/** The bar's label, "Benchmark 3 of 6". */
export function progressLabel(view: BenchmarkView): string {
  return `Benchmark ${Math.min(view.completed, view.total)} of ${view.total}`;
}

/** 0 to 100; undefined while the gateway has no total. */
export function progressValue(view: BenchmarkView): number | undefined {
  return view.total === 0 ? undefined : Math.round(Math.min(1, view.completed / view.total) * 100);
}

/** "Run benchmark" needs a free job and something to measure. */
export function canRun(view: BenchmarkView): boolean {
  return !isBenchmarkRunning(view) && (view.preview?.total ?? 1) > 0;
}

export const BENCHMARK_COLUMNS = [
  { key: 'model', label: 'Model', minWidth: 'md' },
  { key: 'runtime', label: 'Runtime', hideBelow: 'md' },
  { key: 'format', label: 'Format', hideBelow: 'md' },
  { key: 'typical', label: 'Typical (ms)', align: 'end', width: 'sm' },
] as const;

function targetKey(target: BenchmarkTarget): string {
  return `${target.engine}/${target.model}/${target.device ?? ''}`;
}

function runtimeLabel(models: ModelsView | null, engine: string): string {
  return models?.engines.find((e) => e.id === engine)?.label ?? engine;
}

/** One row per measured target, in the order the gateway reports them. */
export function benchmarkRows(
  view: BenchmarkView,
  models: ModelsView | null,
): readonly ModelTableRow[] {
  return view.targets.map((t) => ({
    key: targetKey(t),
    cells: {
      model: t.label,
      runtime: runtimeLabel(models, t.engine),
      format: t.device ?? NONE,
      typical: t.p50Ms === null ? (t.error ?? NONE) : String(Math.round(t.p50Ms)),
    },
  }));
}

/** The target behind the table's selected key. */
export function selectedTarget(
  view: BenchmarkView,
  keys: readonly string[],
): BenchmarkTarget | undefined {
  const key = keys[0];
  return key === undefined ? undefined : view.targets.find((t) => targetKey(t) === key);
}

/** "Use selected as default" needs a measured target and a gateway that can switch. */
export function canUseTarget(
  models: ModelsView | null,
  view: BenchmarkView,
  target: BenchmarkTarget | undefined,
): target is BenchmarkTarget {
  return (
    models !== null &&
    models.switchable &&
    !isBenchmarkRunning(view) &&
    target !== undefined &&
    target.p50Ms !== null &&
    target.error === null
  );
}

/** The `ld.default-model` input for a target, with its device when it has one. */
export function useInput(target: BenchmarkTarget): Record<string, string> {
  return target.device === null
    ? { engine: target.engine, model: target.model }
    : { engine: target.engine, model: target.model, device: target.device };
}

/** The fastest measured target. */
export function fastest(targets: readonly BenchmarkTarget[]): BenchmarkTarget | undefined {
  let best: BenchmarkTarget | undefined;
  for (const t of targets) {
    if (t.p50Ms === null || t.error !== null) continue;
    if (best === undefined || t.p50Ms < (best.p50Ms ?? Infinity)) best = t;
  }
  return best;
}

/** The result lines: "Finished. Fastest here: …" and "Couldn't restore your model: …". */
export function benchmarkLines(view: BenchmarkSummary, models: ModelsView | null): string[] {
  if (isBenchmarkRunning(view)) return [];
  const lines: string[] = [];
  const best = fastest(view.targets);
  if (view.state === 'done' && best !== undefined && best.p50Ms !== null) {
    lines.push(
      `Finished. Fastest here: ${best.label} on ${runtimeLabel(models, best.engine)} (${Math.round(best.p50Ms)} ms).`,
    );
  }
  if (view.restoredOk === false) {
    lines.push(`Couldn't restore your model: ${view.restoreError ?? 'unknown error'}`);
  }
  return lines;
}
