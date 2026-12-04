/** How a client reads `GET /v1/benchmark`: only what a small settings view shows. */

const MAX_TARGETS = 64;
const MAX_TEXT = 300;
/** The prompt size the gateway reports as the typical one. */
const TYPICAL_TOKENS = 1024;

export type BenchmarkState = 'idle' | 'running' | 'cancelling' | 'done' | 'cancelled' | 'failed';

export interface BenchmarkTarget {
  readonly engine: string;
  readonly model: string;
  readonly device: string | null;
  /** The model id; a client with a catalog may show a friendlier label. */
  readonly label: string;
  /** Median milliseconds at the typical prompt size; null when it was not measured. */
  readonly p50Ms: number | null;
  readonly error: string | null;
}

export interface BenchmarkSummary {
  readonly state: BenchmarkState;
  readonly total: number;
  readonly completed: number;
  readonly etaSeconds: number | null;
  /** The model being measured now. */
  readonly current: string | null;
  readonly targets: readonly BenchmarkTarget[];
  readonly restoredOk: boolean | null;
  readonly restoreError: string | null;
  /** What a run would measure, while none is running. */
  readonly preview: { readonly total: number; readonly etaSeconds: number | null } | null;
}

const STATES: readonly BenchmarkState[] = [
  'idle',
  'running',
  'cancelling',
  'done',
  'cancelled',
  'failed',
];

function record(x: unknown): Record<string, unknown> | null {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
    ? (x as Record<string, unknown>)
    : null;
}

function str(x: unknown): string | null {
  return typeof x === 'string' && x !== '' ? x.slice(0, MAX_TEXT) : null;
}

function count(x: unknown): number {
  return typeof x === 'number' && Number.isFinite(x) && x > 0 ? Math.trunc(x) : 0;
}

function seconds(x: unknown): number | null {
  return typeof x === 'number' && Number.isFinite(x) && x >= 0 ? Math.round(x) : null;
}

function typicalMs(sizes: unknown): number | null {
  if (!Array.isArray(sizes)) return null;
  const measured = (sizes as unknown[]).flatMap((entry) => {
    const v = record(entry);
    const p50 = v?.['p50Ms'];
    return v !== null && typeof p50 === 'number' && Number.isFinite(p50) && p50 >= 0
      ? [{ tokens: v['targetTokens'], p50 }]
      : [];
  });
  return (measured.find((s) => s.tokens === TYPICAL_TOKENS) ?? measured[0])?.p50 ?? null;
}

function readTarget(value: unknown): BenchmarkTarget | null {
  const v = record(value);
  const engine = str(v?.['engine']);
  const model = str(v?.['model']);
  if (v === null || engine === null || model === null) return null;
  return {
    engine,
    model,
    device: str(v['device']),
    label: model,
    p50Ms: typicalMs(v['sizes']),
    error: str(v['error']),
  };
}

function readPreview(value: unknown): BenchmarkSummary['preview'] {
  const v = record(value);
  return v === null ? null : { total: count(v['total']), etaSeconds: seconds(v['etaSeconds']) };
}

/**
 * Reads a `GET /v1/benchmark` body leniently: a body that is not an object reads as idle, an unknown
 * state reads as idle, and a target without its ids is skipped.
 */
export function parseBenchmarkSummary(body: unknown): BenchmarkSummary {
  const v = record(body) ?? {};
  const state = STATES.find((s) => s === v['state']) ?? 'idle';
  const current = record(v['current']);
  const targets: BenchmarkTarget[] = [];
  for (const entry of Array.isArray(v['targets']) ? (v['targets'] as unknown[]) : []) {
    if (targets.length >= MAX_TARGETS) break;
    const target = readTarget(entry);
    if (target !== null) targets.push(target);
  }
  return {
    state,
    total: count(v['total']),
    completed: count(v['completed']),
    etaSeconds: seconds(v['etaSeconds']),
    current: str(current?.['model']),
    targets,
    restoredOk: typeof v['restoredOk'] === 'boolean' ? v['restoredOk'] : null,
    restoreError: str(v['restoreError']),
    preview: readPreview(v['preview']),
  };
}
