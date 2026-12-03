/**
 * The plugin's settings, as declared in `orca-plugin.json` `contributes.settings`. Orca checks the
 * declared types, but a value is still parsed defensively: anything unusable falls back to its
 * default. The token is never a setting: it is kept in Orca's secret store (`secrets:own`, see
 * `gateway-token.ts`), with `LOCAL_DECIDER_TOKEN` as the fallback outside Orca.
 */

export type GateMode = 'off' | 'guard';
/** When the status bar item shows: only on a problem, always (an icon), or never. */
export type StatusBarDisplay = 'problems' | 'always' | 'off';
/** What the plugin does when the guard or the model says "ask the person". */
export type AskAction = 'pass' | 'deny';
/** Whether agent launches are sent to the gateway's `routing` policy. */
export type RoutingSetting = 'on' | 'off';
/** Whether the end of an agent's turn is sent to the gateway's `turn-outcome` policy. */
export type TurnOutcomeSetting = 'on' | 'off';

export interface Settings {
  readonly mode: GateMode;
  readonly askAction: AskAction;
  readonly routing: RoutingSetting;
  readonly turnOutcome: TurnOutcomeSetting;
  readonly statusBar: StatusBarDisplay;
  /** Gateway base URL. */
  readonly url: string;
  /** True when no URL was set, so the gateway's local socket may be used. */
  readonly defaultEndpoint: boolean;
  /** Time the gateway gets for one decision; Orca stops waiting for a hook after 2 s. */
  readonly timeoutMs: number;
  readonly autoStart: boolean;
  /** Let a start install the pinned gateway when none is found (Install the gateway). */
  readonly autoInstall: boolean;
  /** Load the gateway's model when the plugin starts, so the first decision is not cold. */
  readonly preloadModel: boolean;
}

export const DEFAULT_URL = 'http://127.0.0.1:8765';
const MIN_TIMEOUT_MS = 200;
const MAX_TIMEOUT_MS = 1700;
const DEFAULT_TIMEOUT_MS = 1500;

export const DEFAULT_SETTINGS: Settings = {
  mode: 'guard',
  askAction: 'pass',
  routing: 'on',
  turnOutcome: 'on',
  statusBar: 'problems',
  url: DEFAULT_URL,
  defaultEndpoint: true,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  autoStart: true,
  autoInstall: false,
  preloadModel: false,
};

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.find((a) => a === value) ?? fallback;
}

function timeoutOf(value: unknown): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_TIMEOUT_MS &&
    value <= MAX_TIMEOUT_MS
    ? value
    : DEFAULT_TIMEOUT_MS;
}

/** Settings from what `orca.settings.get()` returned; never throws. */
export function parseSettings(raw: unknown): Settings {
  const values: Record<string, unknown> =
    typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const url = typeof values['gatewayUrl'] === 'string' ? values['gatewayUrl'].trim() : '';
  return {
    mode: pick(values['mode'], ['off', 'guard'], DEFAULT_SETTINGS.mode),
    askAction: pick(values['askAction'], ['pass', 'deny'], DEFAULT_SETTINGS.askAction),
    routing: pick(values['routing'], ['on', 'off'], DEFAULT_SETTINGS.routing),
    turnOutcome: pick(values['turnOutcome'], ['on', 'off'], DEFAULT_SETTINGS.turnOutcome),
    statusBar: pick(values['statusBar'], ['problems', 'always', 'off'], DEFAULT_SETTINGS.statusBar),
    url: url === '' ? DEFAULT_URL : url,
    defaultEndpoint: url === '',
    timeoutMs: timeoutOf(values['timeoutMs']),
    autoStart: typeof values['autoStart'] === 'boolean' ? values['autoStart'] : true,
    autoInstall: values['autoInstall'] === true,
    preloadModel: values['preloadModel'] === true,
  };
}
