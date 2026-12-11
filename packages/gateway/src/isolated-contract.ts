import type { Device } from './engines/descriptor.ts';

/** Engines an isolated session may run: spawned locally, one model at a time. */
export const ISOLATED_ENGINES = ['strands-decider', 'llama-vulkan'] as const;
export type IsolatedEngine = (typeof ISOLATED_ENGINES)[number];
/** Model ids accepted from an agent; catalogue ids all match. */
export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;
export const MODEL_ID_MAX = 300;
export const SWITCH_COOLDOWN_MS = 5000;
export const IDLE_UNLOAD_CAP_MINUTES = 5;
export const STOP_BUDGET_MS = 1500;
export const GENERIC_SWITCH_ERROR = 'could not switch the model';

/** A refusal whose fixed message may be shown to the agent. */
export class IsolatedRefusal extends Error {
  override readonly name = 'IsolatedRefusal';
}

export interface McpModelRequest {
  readonly engine: IsolatedEngine;
  readonly model: string;
  readonly device?: Device | undefined;
}
export interface McpActiveModel {
  readonly engine: string;
  readonly model: string;
  readonly device: string | null;
  readonly state: string;
}
export interface McpModelEntry {
  readonly engine: IsolatedEngine;
  readonly model: string;
  readonly label: string;
  readonly memoryGb: number;
  readonly recommended: boolean;
}
export interface McpModelsView {
  readonly active: McpActiveModel | null;
  readonly models: readonly McpModelEntry[];
}
export interface McpSelectResult {
  readonly selected: {
    readonly engine: IsolatedEngine;
    readonly model: string;
    readonly device: Device | null;
  };
  readonly state: 'selected';
}
export interface McpModels {
  list(): Promise<McpModelsView>;
  select(request: McpModelRequest, signal: AbortSignal): Promise<McpSelectResult>;
}
