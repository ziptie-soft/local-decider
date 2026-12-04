/** How a client reads `GET /v1/engines`: only what a small settings view shows. */

/** The most model rows kept; the gateway lists far fewer. */
export const MAX_MODEL_ROWS = 200;
const MAX_ENGINES = 50;
const MAX_DOWNLOADS = 50;
const MAX_TEXT = 300;

export interface ActiveModel {
  readonly engine: string | null;
  readonly model: string | null;
  /** The catalog label of `model`; the id when the catalog has no row for it. */
  readonly label: string | null;
  readonly device: string | null;
  readonly state: string | null;
  readonly selectionMode: 'auto' | 'manual' | null;
  readonly lifecycle: 'lazy' | 'eager' | null;
  readonly idleUnloadMinutes: number | null;
}

export interface ModelRecommendation {
  readonly engine: string;
  readonly model: string;
  readonly label: string;
  readonly reason: string;
}

export interface ModelRow {
  readonly engine: string;
  readonly id: string;
  readonly label: string;
  readonly memoryGb: number | null;
  readonly installed: boolean;
  readonly fits: boolean;
  readonly recommended: boolean;
}

export interface EngineRow {
  readonly id: string;
  readonly label: string;
  readonly devices: readonly string[];
}

export interface DownloadRow {
  readonly engine: string;
  readonly model: string;
  readonly state: 'running' | 'done' | 'failed';
  /** 0 to 1; null when the gateway does not say. */
  readonly progress: number | null;
  readonly error: string | null;
}

export interface EngineSummary {
  readonly active: ActiveModel | null;
  /** False when the gateway's engine cannot switch models (remote, or `engine.url`). */
  readonly switchable: boolean;
  readonly recommendation?: ModelRecommendation;
  readonly models: readonly ModelRow[];
  readonly engines: readonly EngineRow[];
  readonly downloads: readonly DownloadRow[];
}

function record(x: unknown): Record<string, unknown> | null {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
    ? (x as Record<string, unknown>)
    : null;
}

function str(x: unknown): string | null {
  return typeof x === 'string' && x !== '' ? x.slice(0, MAX_TEXT) : null;
}

function num(x: unknown): number | null {
  return typeof x === 'number' && Number.isFinite(x) ? x : null;
}

function rows<T>(
  x: unknown,
  limit: number,
  read: (entry: Record<string, unknown>) => T | null,
): T[] {
  if (!Array.isArray(x)) return [];
  const out: T[] = [];
  for (const entry of x as unknown[]) {
    if (out.length >= limit) break;
    const row = record(entry);
    const parsed = row === null ? null : read(row);
    if (parsed !== null) out.push(parsed);
  }
  return out;
}

function readModel(v: Record<string, unknown>): ModelRow | null {
  const id = str(v['id']);
  const engine = str(v['engine']);
  if (id === null || engine === null) return null;
  const memory = num(v['memoryGb']);
  return {
    engine,
    id,
    label: str(v['label']) ?? id,
    memoryGb: memory !== null && memory >= 0 ? memory : null,
    installed: v['installed'] === true,
    fits: v['fits'] !== false,
    recommended: v['recommended'] === true,
  };
}

function readEngine(v: Record<string, unknown>): EngineRow | null {
  const id = str(v['id']);
  if (id === null) return null;
  const devices = Array.isArray(v['devices'])
    ? (v['devices'] as unknown[]).flatMap((d) => str(d) ?? [])
    : [];
  return { id, label: str(v['label']) ?? id, devices };
}

function readDownload(v: Record<string, unknown>): DownloadRow | null {
  const engine = str(v['engine']);
  const model = str(v['model']);
  const state = v['state'];
  if (engine === null || model === null) return null;
  if (state !== 'running' && state !== 'done' && state !== 'failed') return null;
  const progress = num(v['progress']);
  return {
    engine,
    model,
    state,
    progress: progress === null ? null : Math.min(1, Math.max(0, progress)),
    error: str(v['error']),
  };
}

function readActive(value: unknown, models: readonly ModelRow[]): ActiveModel | null {
  const v = record(value);
  if (v === null) return null;
  const engine = str(v['engine']);
  const model = str(v['model']);
  const row = models.find((m) => m.engine === engine && m.id === model);
  const mode = v['selectionMode'];
  const lifecycle = v['lifecycle'];
  const minutes = num(v['idleUnloadMinutes']);
  return {
    engine,
    model,
    label: model === null ? null : (row?.label ?? model),
    device: str(v['device']),
    state: str(v['state']),
    selectionMode: mode === 'auto' || mode === 'manual' ? mode : null,
    lifecycle: lifecycle === 'lazy' || lifecycle === 'eager' ? lifecycle : null,
    idleUnloadMinutes: minutes !== null && minutes > 0 ? Math.trunc(minutes) : null,
  };
}

function readRecommendation(
  value: unknown,
  models: readonly ModelRow[],
): ModelRecommendation | undefined {
  const target = record(record(value)?.['recommended']);
  const engine = str(target?.['engine']);
  const model = str(target?.['model']);
  if (target === null || engine === null || model === null) return undefined;
  const row = models.find((m) => m.engine === engine && m.id === model);
  return { engine, model, label: row?.label ?? model, reason: str(target['reason']) ?? '' };
}

/**
 * Reads a `GET /v1/engines` body leniently: a body that is not an object gives an empty summary, a
 * row without its ids is skipped, and the model rows are cut to `MAX_MODEL_ROWS`.
 */
export function parseEngineSummary(body: unknown): EngineSummary {
  const v = record(body) ?? {};
  const models = rows(v['models'], MAX_MODEL_ROWS, readModel);
  const recommendation = readRecommendation(v['recommendation'], models);
  return {
    active: readActive(v['active'], models),
    switchable: v['switchable'] === true,
    ...(recommendation === undefined ? {} : { recommendation }),
    models,
    engines: rows(v['engines'], MAX_ENGINES, readEngine),
    downloads: rows(v['downloads'], MAX_DOWNLOADS, readDownload),
  };
}
