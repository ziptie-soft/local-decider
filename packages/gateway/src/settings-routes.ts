/**
 * Settings routes over config.yaml: read it, reload it after an outside edit, map routing
 * presets per harness, and fetch the prompt that has an agent write a policy variant.
 */
import { HARNESSES } from '@ziptie-soft/local-decider-core';

import type { PresetTarget } from './config.ts';
import type { Decider } from './decider.ts';
import { parseEngineConnection, type EngineConnection } from './engine-connection.ts';
import { EngineSwitchError, type EngineControl } from './engine-control.ts';
import { parseDiscoverRequest, type DiscoverRequest } from './engine-probe.ts';

type SettingsHandler = (
  body: unknown,
  control: EngineControl,
  decider: Decider,
) => Promise<[number, unknown]>;

const PRESET = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const promptRoute = /^\/v1\/policies\/([a-z][a-z0-9_-]{0,63})\/prompt$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface PresetUpdate {
  readonly harness: string;
  readonly preset: string;
  readonly target: PresetTarget | null;
}

const LIMITS = { model: 300, mode: 200, thinking: 100, profile: 200 } as const;

/** An optional non-empty string field of at most `max` characters; '' and null count as unset. */
function optionalText(
  record: Record<string, unknown>,
  key: keyof typeof LIMITS,
): string | undefined {
  const value = record[key];
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string' || value.length > LIMITS[key]) {
    throw new EngineSwitchError(
      400,
      `${key} must be a string of at most ${String(LIMITS[key])} characters`,
    );
  }
  return value;
}

const MAX_MODELS = 8;

/** Orca only: up to 8 further `<agent>/<model>` strings; null, undefined and [] count as unset. */
function optionalModels(record: Record<string, unknown>, harness: string): string[] | undefined {
  const value = record['models'];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (harness !== 'orca') {
    throw new EngineSwitchError(400, 'models is Orca only');
  }
  if (
    !Array.isArray(value) ||
    value.length > MAX_MODELS ||
    !value.every((m) => typeof m === 'string' && m.length >= 1 && m.length <= LIMITS.model)
  ) {
    throw new EngineSwitchError(
      400,
      `models must be at most ${String(MAX_MODELS)} strings of 1 to ${String(LIMITS.model)} characters`,
    );
  }
  return value.length === 0 ? undefined : (value as string[]);
}

/** A target needs a model, models or a profile; with none of them, the mapping is removed. */
function parseTarget(record: Record<string, unknown>, harness: string): PresetTarget | null {
  const fields = {
    model: optionalText(record, 'model'),
    models: optionalModels(record, harness),
    mode: optionalText(record, 'mode'),
    thinking: optionalText(record, 'thinking'),
    profile: optionalText(record, 'profile'),
  };
  if (fields.model === undefined && fields.models === undefined && fields.profile === undefined) {
    return null;
  }
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
}

/**
 * `{harness, preset, model?, models?, profile?, mode?, thinking?}`; `models` (Orca only) lists
 * further `<agent>/<model>` entries. No model, models or profile removes the mapping.
 */
function parsePresetUpdate(body: unknown): PresetUpdate {
  const record = isRecord(body) ? body : {};
  const { harness, preset } = record;
  if (typeof harness !== 'string' || !(HARNESSES as readonly string[]).includes(harness)) {
    throw new EngineSwitchError(400, `harness must be one of ${HARNESSES.join(', ')}`);
  }
  if (typeof preset !== 'string' || !PRESET.test(preset)) {
    throw new EngineSwitchError(400, 'preset must match [a-z0-9][a-z0-9_.-]*');
  }
  return { harness, preset, target: parseTarget(record, harness) };
}

const ROUTES: Readonly<Record<string, SettingsHandler>> = {
  'GET /v1/config': async (_body, c) => [200, c.describeSettings()],
  'POST /v1/config/reload': async (_body, c) => [200, await c.reloadConfig()],
  'POST /v1/config/engine': async (body, c) => {
    let connection: EngineConnection;
    try {
      connection = parseEngineConnection(body);
    } catch (error) {
      throw new EngineSwitchError(400, error instanceof Error ? error.message : 'invalid body');
    }
    const saved = await c.saveEngineConnection(connection);
    return [200, { engine: connection.engine, connection: saved }];
  },
  'POST /v1/engines/discover': async (body, c) => {
    let request: DiscoverRequest;
    try {
      request = parseDiscoverRequest(body);
    } catch (error) {
      throw new EngineSwitchError(400, error instanceof Error ? error.message : 'invalid body');
    }
    return [200, await c.discoverServers(request)];
  },
  'POST /v1/routing/presets': async (body, c) => {
    const { harness, preset, target } = parsePresetUpdate(body);
    c.setRoutingPreset(harness, preset, target);
    return [200, { harness, presets: c.settings.routing.presets[harness as 'paseo'] ?? {} }];
  },
};

export function settingsHandler(key: string, path: string): SettingsHandler | undefined {
  const prompt = key.startsWith('GET ') ? promptRoute.exec(path)?.[1] : undefined;
  if (prompt !== undefined) {
    return async (_body, c, d) => [200, c.policyPrompt(prompt, d.policies)];
  }
  return ROUTES[key];
}
