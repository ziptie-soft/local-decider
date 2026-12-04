/** Rules for `routing.presets` bodies, shared by the gateway route and the clients that write them. */

/** A routing preset name, as in a policy's `route:<preset>` action. */
export const PRESET_ID = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

/** The most characters each text field of a preset target may hold. */
export const PRESET_TEXT_LIMITS = { model: 300, mode: 200, thinking: 100, profile: 200 } as const;

/** Orca only: the most further `<agent>/<model>` entries a preset may list. */
export const MAX_PRESET_MODELS = 8;

const AGENT_MODEL = /^(claude|codex)\/[A-Za-z0-9][A-Za-z0-9_\-.:[\]]{0,127}$/;

/** `claude/<model>` or `codex/<model>`. */
export function isAgentModel(x: unknown): x is string {
  return typeof x === 'string' && AGENT_MODEL.test(x);
}

export interface AgentModels {
  readonly claude?: string;
  readonly codex?: string;
  /** False when an agent has more than one entry, which a one-per-agent editor would drop. */
  readonly editable: boolean;
}

/** The first `claude/…` and first `codex/…` of `model` then `models`; extras make it not editable. */
export function splitAgentModels(target: {
  readonly model?: string | undefined;
  readonly models?: readonly string[] | undefined;
}): AgentModels {
  const all = [target.model, ...(target.models ?? [])].filter((m): m is string => m !== undefined);
  const claude = all.filter((m) => m.startsWith('claude/'));
  const codex = all.filter((m) => m.startsWith('codex/'));
  return {
    ...(claude[0] === undefined ? {} : { claude: claude[0] }),
    ...(codex[0] === undefined ? {} : { codex: codex[0] }),
    editable: claude.length <= 1 && codex.length <= 1,
  };
}

/** The effort levels a preset may ask for; '' leaves it to the agent. */
const THINKING = ['', 'low', 'medium', 'high', 'xhigh'] as const;

export interface OrcaPresetInput {
  readonly preset: string;
  readonly claude: string;
  readonly codex: string;
  readonly thinking: string;
}

export interface OrcaPresetBody {
  readonly harness: 'orca';
  readonly preset: string;
  readonly model?: string;
  readonly models?: readonly string[];
  readonly thinking?: string;
}

export type OrcaPresetResult =
  | { readonly ok: true; readonly body: OrcaPresetBody }
  | { readonly ok: false; readonly error: string };

const MODEL_ERROR = 'Write the model as claude/<model> or codex/<model>.';

/**
 * The `POST /v1/routing/presets` body for an Orca preset with one Claude Code and one Codex model.
 * With no model the body maps nothing, which removes the preset.
 */
export function orcaPresetBody(input: OrcaPresetInput): OrcaPresetResult {
  const { preset, claude, codex, thinking } = input;
  if (!PRESET_ID.test(preset)) return { ok: false, error: 'Choose a preset.' };
  const valid =
    (claude === '' || (isAgentModel(claude) && claude.startsWith('claude/'))) &&
    (codex === '' || (isAgentModel(codex) && codex.startsWith('codex/')));
  if (!valid) return { ok: false, error: MODEL_ERROR };
  if (!(THINKING as readonly string[]).includes(thinking)) {
    return { ok: false, error: 'Choose an effort.' };
  }
  const [first, ...rest] = [claude, codex].filter((m) => m !== '');
  return {
    ok: true,
    body: {
      harness: 'orca',
      preset,
      ...(first === undefined ? {} : { model: first }),
      ...(rest.length === 0 ? {} : { models: rest }),
      ...(first === undefined || thinking === '' ? {} : { thinking }),
    },
  };
}
