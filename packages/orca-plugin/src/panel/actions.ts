/**
 * State and request helpers shared by the panel and its tabs. The panel never calls `fetch`: every
 * gateway call goes through `plugin.request`.
 */
import { atom, plugin, read, set, type Json } from 'orca';

import type { PolicyMode } from '../gateway.ts';
import {
  PANEL_REQUESTS,
  type DecisionPolicy,
  type DoctorAnswer,
  isDoctorAnswer,
  isRecentStats,
  type ActionResult,
  type ModelsView,
  type PresetResult,
  type Unavailable,
  type StatsBundle,
  type PanelState,
  type RecentStats,
  type VariantPolicy,
} from '../panel-protocol.ts';
import { isBenchmarkAnswer, type BenchmarkAnswer } from './benchmark-model.ts';
import { isModelsAnswer } from './models-model.ts';
import { isPresetsAnswer, type PresetsAnswer } from './presets-model.ts';

export const GUIDE_URL =
  'https://github.com/ziptie-soft/local-decider/blob/master/packages/orca-plugin/README.md';
const START_TIMEOUT_MS = 60_000;

export const tabAtom = atom('tab', 'overview', { persist: 'plugin' });
export const stateAtom = atom<PanelState | null>(null);
export const busyAtom = atom<string | null>(null);
export const noticeAtom = atom<ActionResult | null>(null);
export const statsAtom = atom<StatsBundle | null>(null);
export const recentAtom = atom<RecentStats | null>(null);
/** The mode picked in each policy's radio, not yet applied. */
export const pickedAtom = atom<Partial<Record<DecisionPolicy, PolicyMode>>>({});
/** The variant picked in each policy's Select, not yet applied. */
export const variantPickedAtom = atom<Partial<Record<VariantPolicy, string>>>({});
/** The model picked in each decision's Select ('default' is the default model), not yet applied. */
export const policyModelPickedAtom = atom<Partial<Record<DecisionPolicy, string>>>({});
/** The default model picked in its Select, not yet applied; null shows the current default. */
export const defaultModelPickedAtom = atom<string | null>(null);
/** What `ld.models` last answered; null until the Models tab loads it. */
export const modelsAtom = atom<ModelsView | Unavailable | null>(null);
/** What `ld.presets` last answered; null until the Decisions tab loads it. */
export const presetsAtom = atom<PresetsAnswer | null>(null);
/** The Preset Select's pick and the editor's typed text, not yet saved; null shows the saved value. */
export const presetPickedAtom = atom<string | null>(null);
export const presetClaudeAtom = atom<string | null>(null);
export const presetCodexAtom = atom<string | null>(null);
export const presetEffortAtom = atom<string | null>(null);
/** What `ld.benchmark` last answered; null until the Models tab loads it. */
export const benchmarkAtom = atom<BenchmarkAnswer | null>(null);
/** The benchmark results table's selected row keys. */
export const benchmarkSelectedAtom = atom<string[]>([]);
/** The Models table's selected row keys. */
export const modelSelectedAtom = atom<string[]>([]);
/** What Run diagnostics (`ld.doctor`) last answered; null until it runs. */
export const doctorAtom = atom<DoctorAnswer | null>(null);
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

/** Run diagnostics: `GET /v1/doctor` through the worker. */
export async function loadDoctor(): Promise<void> {
  const answer = await ask(PANEL_REQUESTS.doctor);
  set(
    doctorAtom,
    isDoctorAnswer(answer) ? answer : { unavailable: 'the worker sent no diagnostics' },
  );
}

/** Apply one offered fix, then re-run diagnostics when their result is showing. */
export async function applyFix(id: string): Promise<void> {
  await act(PANEL_REQUESTS.engine, { action: 'fix', id });
  if (read(doctorAtom) !== null) await loadDoctor();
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

/** The gateway's benchmark job; a failure leaves the last answer. */
export async function loadBenchmark(): Promise<void> {
  try {
    const answer = await ask(PANEL_REQUESTS.benchmark);
    if (isBenchmarkAnswer(answer)) set(benchmarkAtom, answer);
  } catch {
    // keep the last answer; the next poll retries
  }
}

/** The gateway's Orca presets; a failure leaves the last answer. */
async function loadPresets(): Promise<void> {
  try {
    const answer = await ask(PANEL_REQUESTS.presets);
    if (isPresetsAnswer(answer)) set(presetsAtom, answer);
  } catch {
    // keep the last answer; the next visit retries
  }
}

/** Save or remove one preset: the notice is the answer, the table the presets after it. */
export async function savePreset(input: Record<string, string>): Promise<void> {
  const answer = (await ask(PANEL_REQUESTS.preset, input)) as PresetResult;
  set(noticeAtom, { ok: answer.ok, message: answer.message });
  if (answer.presets !== undefined) set(presetsAtom, { presets: answer.presets });
  if (!answer.ok) return;
  set(presetClaudeAtom, null);
  set(presetCodexAtom, null);
  set(presetEffortAtom, null);
}

/** What a tab needs from the worker when it is shown: models for Decisions and Models, presets too. */
export async function loadTabData(tab: string, force: boolean): Promise<void> {
  if (tab === 'models') await loadBenchmark();
  if (tab === 'models' || tab === 'decisions') await loadModels(force);
  if (tab === 'decisions') await loadPresets();
}
