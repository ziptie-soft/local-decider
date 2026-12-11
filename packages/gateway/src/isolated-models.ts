import type { GatewayConfig } from './config.ts';
import type { EngineControl, EngineSelection, SelectionFacts } from './engine-control.ts';
import { isOpenAILike } from './engine-discovery.ts';
import { DEVICES, type ModelDescriptor } from './engines/descriptor.ts';
import { allModels, engineDescriptor, type EngineId } from './engines/registry.ts';
import {
  ISOLATED_ENGINES,
  IsolatedRefusal,
  MODEL_ID,
  MODEL_ID_MAX,
  SWITCH_COOLDOWN_MS,
  type IsolatedEngine,
  type McpModelEntry,
  type McpModelRequest,
  type McpModels,
} from './isolated-contract.ts';
import { catalogModel } from './models.ts';

/** Share of physical memory an isolated session may take, at most. */
const ISOLATED_SHARE = 0.4;
/** Share of physical memory the shared gateway and isolated sessions may take together. */
const TOTAL_SHARE = 0.8;
/** Engines whose model runs outside this machine's decision budget. */
const REMOTE_ENGINES: ReadonlySet<string> = new Set([
  'openai-compatible',
  'lmstudio',
  'systemone-remote',
]);

function isIsolatedEngine(engine: unknown): engine is IsolatedEngine {
  return (ISOLATED_ENGINES as readonly unknown[]).includes(engine);
}

/** Memory a catalogue model may need on any device, in GB; null when its size is unknown. */
function modelNeedGb(model: ModelDescriptor): number | null {
  return model.memoryGb === null ? null : Math.max(model.memoryGb, model.gpuMemoryGb ?? 0);
}

/**
 * Whether the seed's block for `engine` points at a server the shared gateway does not run: the
 * `engine` block for its own type, else `engines.<engine>`, as the shared gateway builds engines.
 */
function seedAttached(seed: GatewayConfig, engine: EngineId): boolean {
  const block: { readonly url?: unknown } | undefined =
    seed.engine.type === engine ? seed.engine : seed.engines?.[engine];
  return block?.url !== undefined;
}

/**
 * What the shared gateway may hold for one selection, in bytes: nothing for a remote engine,
 * 40 % for a local engine attached to a server or a model of unknown size, else its need.
 */
function selectionReserve(
  seed: GatewayConfig,
  engine: EngineId,
  model: string,
  totalBytes: number,
): number {
  if (REMOTE_ENGINES.has(engine)) return 0;
  if (seedAttached(seed, engine)) return ISOLATED_SHARE * totalBytes;
  const catalog = catalogModel(model, engine);
  const need = catalog === undefined ? null : modelNeedGb(catalog);
  return need === null ? ISOLATED_SHARE * totalBytes : need * 1e9;
}

interface SharedSelection {
  readonly engine: EngineId;
  readonly model: string;
}

/**
 * The saved manual selection the shared gateway starts with, or null when it keeps its `engine`
 * block: as its EngineControl does, a local engine's model must be one it knows.
 */
function savedSelection(seed: GatewayConfig): SharedSelection | null {
  const { selection, engine: block } = seed;
  if (selection?.engine === undefined || selection.model === undefined) return null;
  const { engine, model } = selection;
  const known =
    isOpenAILike(engine) ||
    catalogModel(model, engine) !== undefined ||
    (engine === block.type && model === block.model);
  return known ? { engine, model } : null;
}

/**
 * The shared gateway's default model as its EngineControl resolves it; null for automatic
 * selection. A gateway whose `engine` block is remote or attached never switches away from it.
 */
function sharedDefault(seed: GatewayConfig): SharedSelection | null {
  const block = seed.engine;
  const fixed = { engine: block.type, model: block.model };
  const switchable =
    block.type !== 'systemone-remote' && (isOpenAILike(block.type) || block.url === undefined);
  if (!switchable) return fixed;
  if (seed.selection?.mode === 'auto') return null;
  return savedSelection(seed) ?? fixed;
}

/**
 * The memory an isolated session may use, in bytes: at most 40 % of `totalBytes`, and what is
 * left of 80 % once the shared gateway's default and per-policy models are counted. An estimate.
 */
export function isolatedBudgetBytes(seed: GatewayConfig, totalBytes: number): number {
  const primary = sharedDefault(seed);
  let reserve =
    primary === null
      ? ISOLATED_SHARE * totalBytes
      : selectionReserve(seed, primary.engine, primary.model, totalBytes);
  for (const { selection } of Object.values(seed.policies)) {
    if (selection !== undefined) {
      reserve += selectionReserve(seed, selection.engine, selection.model, totalBytes);
    }
  }
  const budget = Math.min(ISOLATED_SHARE * totalBytes, TOTAL_SHARE * totalBytes - reserve);
  return Math.max(0, budget);
}

function deviceRefusal(next: EngineSelection, facts: SelectionFacts): string | null {
  if (next.engine === 'llama-vulkan') {
    return next.device === null ? null : 'device not supported';
  }
  if (next.device === 'mlx' && facts.catalog?.generation === 2) {
    return 'this model cannot run on mlx';
  }
  if (next.device !== 'auto' && !facts.devices.includes(next.device ?? '')) {
    return 'device not supported';
  }
  return null;
}

function memoryRefusal(catalog: ModelDescriptor, budgetBytes: number): string | null {
  const need = modelNeedGb(catalog);
  if (need === null) return 'memory need unknown';
  if (need * 1e9 > budgetBytes) {
    return `needs ~${Math.ceil(need)} GB; isolated mode allows ~${Math.floor(budgetBytes / 1e9)} GB`;
  }
  return null;
}

/** Why an isolated session may not load `next`, or null when it may. */
export function isolatedRefusal(
  next: EngineSelection,
  facts: SelectionFacts,
  budgetBytes: number,
): string | null {
  const { engine } = next;
  if (!isIsolatedEngine(engine)) return `${engine} is not available in isolated mode`;
  if (facts.attached) return `${engine} is attached to a server; isolated mode runs its own`;
  if (facts.catalog === undefined) return `unknown ${engine} model`;
  if (!facts.engineSupported || !facts.engineAvailable) return `${engine} is not available`;
  const refusal = deviceRefusal(next, facts) ?? memoryRefusal(facts.catalog, budgetBytes);
  if (refusal !== null) return refusal;
  return facts.pinned && facts.installed ? null : 'not downloaded or not verified';
}

function byListing(a: McpModelEntry, b: McpModelEntry): number {
  if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
  if (a.engine !== b.engine) return a.engine < b.engine ? -1 : 1;
  if (a.model !== b.model) return a.model < b.model ? -1 : 1;
  return 0;
}

/** The catalogue models an isolated session may switch to, recommended first. */
export async function eligibleModels(
  control: Pick<EngineControl, 'candidate'>,
  budgetBytes: number,
): Promise<McpModelEntry[]> {
  const judged = await Promise.all(
    allModels().map(async (model): Promise<McpModelEntry | null> => {
      const { engine } = model;
      if (!isIsolatedEngine(engine)) return null;
      const next: EngineSelection = {
        engine,
        model: model.id,
        device: engine === 'strands-decider' ? 'auto' : null,
      };
      const facts = await control.candidate(next);
      const need = modelNeedGb(model);
      if (isolatedRefusal(next, facts, budgetBytes) !== null || need === null) return null;
      return {
        engine,
        model: model.id,
        label: model.label,
        memoryGb: need,
        recommended: model.recommended === true,
      };
    }),
  );
  return judged.filter((entry): entry is McpModelEntry => entry !== null).toSorted(byListing);
}

/** Why a raw request from an agent is malformed, or null; never echoes unknown text. */
function requestRefusal(request: McpModelRequest): string | null {
  const { engine, model, device } = request as {
    readonly engine: unknown;
    readonly model: unknown;
    readonly device: unknown;
  };
  if (!isIsolatedEngine(engine)) {
    return typeof engine === 'string' && engineDescriptor(engine) !== undefined
      ? `${engine} is not available in isolated mode`
      : 'unknown engine';
  }
  if (typeof model !== 'string' || model.length > MODEL_ID_MAX || !MODEL_ID.test(model)) {
    return 'unknown model';
  }
  if (engine === 'llama-vulkan' && device !== undefined) return 'device not supported';
  if (device !== undefined && !(DEVICES as readonly unknown[]).includes(device)) {
    return 'device not supported';
  }
  return null;
}

/**
 * The `models` and `select_model` backing of an isolated session: one switch at a time, at most
 * one successful switch per cooldown. The control's select guard enforces admission.
 */
export function isolatedModels(
  control: Pick<EngineControl, 'candidate' | 'select' | 'current' | 'activeHealth'>,
  budgetBytes: number,
  now: () => number = Date.now,
): McpModels {
  let inFlight = false;
  let lastSwitch: number | undefined;

  function gate(request: McpModelRequest, signal: AbortSignal): void {
    const refusal = signal.aborted ? 'shutting down' : requestRefusal(request);
    if (refusal !== null) throw new IsolatedRefusal(refusal);
    if (inFlight) throw new IsolatedRefusal('a model switch is already running');
    if (lastSwitch !== undefined && now() - lastSwitch < SWITCH_COOLDOWN_MS) {
      throw new IsolatedRefusal('switched less than 5 s ago; retry later');
    }
  }

  return {
    async list() {
      const sel = control.current();
      const active =
        sel === null
          ? null
          : {
              engine: sel.engine,
              model: sel.model,
              device: sel.device,
              state: control.activeHealth().state,
            };
      return { active, models: await eligibleModels(control, budgetBytes) };
    },
    async select(request, signal) {
      gate(request, signal);
      inFlight = true;
      try {
        const { engine, model } = request;
        const sel = await control.select({
          engine,
          model,
          ...(engine === 'strands-decider' ? { device: request.device ?? 'auto' } : {}),
        });
        lastSwitch = now();
        return {
          selected: { engine: request.engine, model: sel.model, device: sel.device },
          state: 'selected',
        };
      } finally {
        inFlight = false;
      }
    },
  };
}
