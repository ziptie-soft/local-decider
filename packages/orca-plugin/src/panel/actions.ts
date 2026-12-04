/**
 * State and request helpers shared by the panel and its tabs. The panel never calls `fetch`: every
 * gateway call goes through `plugin.request`.
 */
import { atom, plugin, read, set, type Json } from 'orca';

import type { PolicyMode } from '../gateway.ts';
import {
  PANEL_REQUESTS,
  type DecisionPolicy,
  isRecentStats,
  type ActionResult,
  type ModelsView,
  type Unavailable,
  type CommandRiskStats,
  type PanelState,
  type RecentStats,
  type VariantPolicy,
} from '../panel-protocol.ts';
import { isModelsAnswer } from './models-model.ts';

export const GUIDE_URL =
  'https://github.com/ziptie-soft/local-decider/blob/master/packages/orca-plugin/README.md';
const START_TIMEOUT_MS = 60_000;

export const tabAtom = atom('tab', 'overview', { persist: 'plugin' });
export const stateAtom = atom<PanelState | null>(null);
export const busyAtom = atom<string | null>(null);
export const noticeAtom = atom<ActionResult | null>(null);
export const statsAtom = atom<CommandRiskStats | null>(null);
export const recentAtom = atom<RecentStats | null>(null);
/** The mode picked in each policy's radio, not yet applied. */
export const pickedAtom = atom<Partial<Record<DecisionPolicy, PolicyMode>>>({});
/** The variant picked in each policy's Select, not yet applied. */
export const variantPickedAtom = atom<Partial<Record<VariantPolicy, string>>>({});
/** The model picked in each decision's Select ('default' is the default model), not yet applied. */
export const policyModelPickedAtom = atom<Partial<Record<DecisionPolicy, string>>>({});
/** What `ld.models` last answered; null until the Models tab loads it. */
export const modelsAtom = atom<ModelsView | Unavailable | null>(null);
/** The Models table's selected row keys. */
export const modelSelectedAtom = atom<string[]>([]);
export const tokenDraftAtom = atom('');
/** Text typed into a plugin setting's Input and not yet saved; null shows the saved value. */
export const urlDraftAtom = atom<string | null>(null);
export const timeoutDraftAtom = atom<string | null>(null);

export async function ask(name: string, input?: Json): Promise<unknown> {
  return plugin.request(name, input, { timeoutMs: START_TIMEOUT_MS });
}

/** Run one request with the buttons disabled; a failure becomes the notice. */
export async function run(label: string, action: () => Promise<void>): Promise<void> {
  if (read(busyAtom) !== null) return;
  set(busyAtom, label);
  try {
    await action();
  } catch (error) {
    set(noticeAtom, { ok: false, message: String(error) });
  } finally {
    set(busyAtom, null);
  }
}

export async function refreshState(name: string): Promise<void> {
  set(stateAtom, (await ask(name)) as PanelState);
}

export async function act(name: string, input: Record<string, string>): Promise<void> {
  set(noticeAtom, (await ask(name, input)) as ActionResult);
  await refreshState(PANEL_REQUESTS.state);
}

/** The 24-hour counts; a failure leaves the last value, and the worker caches the window. */
export async function loadRecent(force: boolean): Promise<void> {
  try {
    const answer = await ask(PANEL_REQUESTS.recent, force ? { force: true } : {});
    set(recentAtom, isRecentStats(answer) ? answer : null);
  } catch {
    // keep the last counts; the next refresh retries
  }
}

/** The gateway's models; a failure leaves the last answer. */
export async function loadModels(force: boolean): Promise<void> {
  try {
    const answer = await ask(PANEL_REQUESTS.models, force ? { force: true } : {});
    if (isModelsAnswer(answer)) set(modelsAtom, answer);
  } catch {
    // keep the last answer; the next visit retries
  }
}
