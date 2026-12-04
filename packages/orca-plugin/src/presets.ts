/** The Orca routing presets the panel edits: `routing.presets.orca` joined with the routes. */
import { splitAgentModels } from './core/routing-presets.ts';
import type { PresetRow } from './panel-protocol.ts';

const EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh'];

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function text(x: unknown): string | undefined {
  return typeof x === 'string' && x !== '' ? x : undefined;
}

function strings(x: unknown): string[] {
  return Array.isArray(x) ? (x as unknown[]).filter((v): v is string => typeof v === 'string') : [];
}

/**
 * The presets of the active routing variant (`routes`) first, then the other mapped ones, each once.
 * Reads only `config.routing.presets.orca` of a `GET /v1/config` body.
 */
export function presetRows(config: unknown, routes: readonly string[]): PresetRow[] {
  const routing =
    isRecord(config) && isRecord(config['config']) ? config['config']['routing'] : null;
  const presets =
    isRecord(routing) && isRecord(routing['presets']) ? routing['presets']['orca'] : null;
  const mapped = isRecord(presets) ? presets : {};
  const names = [...new Set([...routes, ...Object.keys(mapped)])];
  return names.map((preset) => {
    const target = isRecord(mapped[preset]) ? mapped[preset] : {};
    const model = text(target['model']);
    const { claude, codex, editable } = splitAgentModels({
      ...(model === undefined ? {} : { model }),
      models: strings(target['models']),
    });
    const thinking = text(target['thinking']);
    return {
      preset,
      ...(claude === undefined ? {} : { claude }),
      ...(codex === undefined ? {} : { codex }),
      ...(thinking !== undefined && EFFORTS.includes(thinking) ? { thinking } : {}),
      editable,
    };
  });
}
