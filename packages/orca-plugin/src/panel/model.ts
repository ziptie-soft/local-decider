/**
 * The panel's view model: pure functions from the worker's `PanelState` to plain rows. No `orca`
 * import, so node --test covers it; `panel.tsx` only draws what these return.
 */
import type { EngineActionInfo } from '../core/engine-health.ts';
import { DOCTOR_OK } from '../doctor.ts';
import type { PolicyMode } from '../gateway.ts';
import {
  TOKEN_MAX_CHARS,
  TOKEN_MIN_CHARS,
  type DoctorAnswer,
  type PolicyStats,
  type ControlState,
  type PanelState,
  type StatsBundle,
  type TokenSource,
  type TokenStorage,
} from '../panel-protocol.ts';
import {
  modeMeaning,
  outdatedHint,
  polledNote,
  statusView,
  upgradeLine,
  type Tone,
} from '../status.ts';

export interface Row {
  readonly label: string;
  readonly value: string;
}

export interface ModeOption {
  readonly value: PolicyMode;
  readonly label: string;
  readonly description: string;
}

export interface StatsGroup {
  readonly title: string;
  readonly rows: readonly Row[];
  /** Shown instead of the rows when the gateway has no row for this decision. */
  readonly empty?: string;
}

export interface StatsView {
  readonly groups: readonly StatsGroup[];
  /** Shown instead of the rows when there is nothing to show yet. */
  readonly empty?: string;
}

const MODE_OPTIONS: readonly ModeOption[] = [
  {
    value: 'off',
    label: 'Off',
    description:
      'Adds no prompts. Claude Code, Codex and pi still ask by their own permission rules.',
  },
  {
    value: 'shadow',
    label: 'Shadow',
    description: 'Rates every call and records it; nothing is asked or blocked.',
  },
  {
    value: 'act',
    label: 'Act',
    description:
      'Asks you before calls it rates risky and blocks ones it rates dangerous. It never approves anything.',
  },
];

const BADGE_TEXT: Readonly<Record<PanelState['health'], string>> = {
  ok: 'Gateway ok',
  degraded: 'Gateway degraded',
  down: 'Gateway down',
  offline: 'Gateway offline',
  rejected: 'Gateway refuses this plugin',
  outdated: 'Gateway too old for this plugin',
  unknown: 'Checking the gateway',
};

export function healthBadge(state: PanelState): { text: string; tone: Tone } {
  return { text: BADGE_TEXT[state.health], tone: statusView(state).tone };
}

export function modeOptions(): readonly ModeOption[] {
  return MODE_OPTIONS;
}

const CONTROL_REASONS: Readonly<Record<ControlState, string | undefined>> = {
  'ok': undefined,
  'no-token':
    'Needs the local control token, read from ~/.config/local-decider/control-token (Orca does not pass XDG_CONFIG_HOME or LOCAL_DECIDER_CONFIG_DIR to the plugin). Start the gateway on this machine from this panel.',
  'remote': 'Needs a local gateway: run the local-decider CLI on the gateway host.',
};

/** Why control buttons are disabled, or undefined when they are not. */
export function controlReason(control: ControlState): string | undefined {
  return CONTROL_REASONS[control];
}

const OFFLINE_REASON = 'gateway offline';

/**
 * Why the engine and mode buttons are disabled: the control reason, else `gateway offline`, else
 * undefined.
 */
export function actionReason(state: PanelState): string | undefined {
  return controlReason(state.control) ?? (state.health === 'offline' ? OFFLINE_REASON : undefined);
}

/**
 * The mode the radio shows: the person's pick, else the gateway's mode. Nothing when the mode is
 * unknown or control is not `ok`, so the radio never claims a mode it cannot know.
 */
export function pickedMode(state: PanelState, picked: PolicyMode | null): PolicyMode | undefined {
  if (picked !== null) return picked;
  if (state.control !== 'ok' || state.gatewayMode === 'unknown') return undefined;
  return state.gatewayMode;
}

const REMOTE_START = 'Remote gateways are started on their host.';
export const INSTALL_HINT =
  'To let Start install it, turn on Install the gateway in Settings → Plugins → local-decider.';

/**
 * What the Offline callout offers: a Start button only for a gateway this machine can start, and
 * a hint when the last start found no gateway and may not install one.
 */
export function offlineStart(state: PanelState): { canStart: boolean; note?: string } {
  if (state.control === 'remote') return { canStart: false, note: REMOTE_START };
  const missing =
    state.launch?.startsWith('not-installed:') === true && !state.settings.autoInstall;
  return missing ? { canStart: true, note: INSTALL_HINT } : { canStart: true };
}

/**
 * What the Outdated callout says: the text and the commands to paste, none for a remote gateway;
 * undefined unless the gateway is too old for Orca. The panel never restarts the gateway itself.
 */
export function outdatedNotice(
  state: PanelState,
): { readonly text: string; readonly commands: readonly string[] } | undefined {
  if (state.health !== 'outdated') return undefined;
  return outdatedHint(state.gateway?.version, state.control === 'remote' ? undefined : state.cli);
}

export const YOUNG_RELEASE_TITLE = 'This gateway release is less than 72 hours old';
export const YOUNG_RELEASE_TEXT =
  'Automatic install waits 72 hours after a release so a bad release can be pulled first. Installing it now is at your own risk.';

/** True when the last start refused the pinned release for being younger than 72 hours. */
export function youngRelease(state: PanelState): boolean {
  return state.launch?.startsWith('too-new:') === true && state.health === 'offline';
}

export function modeLine(mode: PolicyMode | 'unknown'): string {
  return `${mode} (${modeMeaning(mode)})`;
}

function fixed(label: string, value: string | undefined): Row[] {
  return value === undefined || value === '' ? [] : [{ label, value }];
}

function ms(value: number | undefined): string | undefined {
  return value === undefined ? undefined : `${String(Math.round(value))} ms`;
}

function engineValue(state: PanelState): string | undefined {
  const { engine, model, engineState } = state.gateway ?? {};
  const parts = [engine, model].filter((p) => p !== undefined);
  if (parts.length === 0) return undefined;
  return engineState === undefined ? parts.join(' · ') : `${parts.join(' · ')} (${engineState})`;
}

function latency(p50: number | undefined, p95: number | undefined): string | undefined {
  const parts = [
    p50 === undefined ? undefined : `p50 ${ms(p50) ?? ''}`,
    p95 === undefined ? undefined : `p95 ${ms(p95) ?? ''}`,
  ].filter((p) => p !== undefined);
  return parts.length === 0 ? undefined : parts.join(' · ');
}

/** The gateway card's rows; a field the gateway did not report is left out. */
export function gatewayRows(state: PanelState): Row[] {
  const transport = state.transport === 'socket' ? 'unix socket' : 'tcp';
  return [
    { label: 'URL', value: `${state.url} (${transport})` },
    ...fixed('Version', state.gateway?.version),
    ...fixed('Engine', engineValue(state)),
    ...fixed('Latency', latency(state.gateway?.p50Ms, state.gateway?.p95Ms)),
    ...fixed('Last decision', state.lastDecision),
    ...fixed('Last route', state.lastRoute),
    ...fixed('Last start', state.launch),
  ];
}

function actionsValue(actions: Readonly<Record<string, number>>): string {
  const parts = Object.entries(actions)
    .toSorted(([, a], [, b]) => b - a)
    .map(([action, n]) => `${action} ${String(n)}`);
  return parts.length === 0 ? 'none' : parts.join(' · ');
}

function usdValue(value: number): string {
  return `${value < 0 ? '-' : ''}$${Math.abs(value).toFixed(2)}`;
}

function statsGroup(title: string, stats: PolicyStats | null, full: boolean): StatsGroup {
  if (stats === null) return { title, rows: [], empty: 'No decisions in this window.' };
  const savings =
    stats.savedUsd === undefined ? [] : [{ label: 'Saved', value: usdValue(stats.savedUsd) }];
  const potential =
    stats.potentialUsd === undefined
      ? []
      : [{ label: 'Would save', value: usdValue(stats.potentialUsd) }];
  return {
    title,
    rows: [
      { label: 'Decisions', value: String(stats.decisions) },
      ...(full ? [{ label: 'Enforced', value: String(stats.enforced) }] : []),
      { label: 'Actions', value: actionsValue(stats.actions) },
      ...savings,
      ...potential,
      ...(full
        ? [
            { label: 'Errors', value: `${String(stats.errors)} (busy ${String(stats.busy)})` },
            ...fixed('Latency', latency(stats.p50Ms, stats.p95Ms)),
          ]
        : []),
    ],
  };
}

/** The last-7-days groups; `null` (not loaded) gives an empty state. */
export function statsRows(stats: StatsBundle | null): StatsView {
  if (stats === null) return { groups: [], empty: 'No stats loaded yet.' };
  return {
    groups: [
      statsGroup('Command risk', stats.commandRisk, true),
      statsGroup('Routing', stats.routing, false),
      statsGroup('End of turn', stats.turnOutcome, false),
    ],
  };
}

/** The routing setting, and what the gateway's `routing` mode makes of it. */
function routingValue(state: PanelState): string {
  if (state.settings.routing === 'off') return 'off';
  const mode = state.routingMode;
  if (mode === 'act') return 'on (gateway routing act: launches get the routed model)';
  if (mode === 'shadow') return 'on (gateway routing shadow: recorded, not applied)';
  return mode === 'off' ? 'on (gateway routing off)' : 'on';
}

/** The end-of-turn setting, and what the gateway's `turn-outcome` mode makes of it. */
function turnOutcomeValue(state: PanelState): string {
  if (state.settings.turnOutcome === 'off') return 'off';
  const mode = state.turnOutcomeMode;
  if (mode === 'act') return 'on (gateway turn-outcome act: notifications shown)';
  if (mode === 'shadow') return 'on (gateway turn-outcome shadow: recorded, not shown)';
  return mode === 'off' ? 'on (gateway turn-outcome off)' : 'on';
}

/** The read-only rows under the plugin's settings: what the gateway does with them. */
export function pluginRows(state: PanelState): Row[] {
  const missing = state.hooksMissing ?? 0;
  return [
    { label: 'Routing', value: routingValue(state) },
    { label: 'End of turn', value: turnOutcomeValue(state) },
    ...(missing > 0
      ? [
          {
            label: 'Agent hooks',
            value: `not seen from ${String(missing)} launched agent${missing === 1 ? '' : 's'}`,
          },
        ]
      : []),
  ];
}

export const TOKEN_RULE = `Paste the gateway's LOCAL_DECIDER_TOKEN: ${String(TOKEN_MIN_CHARS)} to ${String(TOKEN_MAX_CHARS)} characters, no spaces.`;
export const TOKEN_SAVED = "Token saved in Orca's secret store.";
export const TOKEN_REMOVED = 'Token removed.';
export const TOKEN_NOT_STORED =
  'Orca could not change the token: its secret storage did not accept it.';
const TOKEN_UNAVAILABLE =
  'Orca found no OS key store here (on Linux, a Secret Service such as GNOME Keyring or KWallet), so it cannot save a new token.';
const TOKEN_NOT_SENT =
  'This URL is plain http to another host, so the token is not sent. Use https.';

const SOURCE_TEXT: Readonly<Record<TokenSource, string>> = {
  secret: "saved in Orca's secret store",
  env: 'from LOCAL_DECIDER_TOKEN (outside Orca only)',
  none: 'none',
};
const STORAGE_TEXT: Readonly<Record<TokenStorage, string>> = {
  'os-keyring': 'OS key store',
  'unavailable': 'not available here',
  'unknown': 'unknown',
};

export interface TokenView {
  readonly rows: readonly Row[];
  readonly note?: string;
  /** Save needs storage Orca can write. */
  readonly canSave: boolean;
  /** Remove works whenever a stored secret is in use, even if new writes cannot be saved. */
  readonly canClear: boolean;
}

function tokenNote(state: PanelState): string | undefined {
  const { source, storage, sent } = state.token;
  if (storage === 'unavailable') return TOKEN_UNAVAILABLE;
  return source !== 'none' && !sent ? TOKEN_NOT_SENT : undefined;
}

/** The Gateway token card: where the token comes from, and what Save and Remove may do. */
export function tokenView(state: PanelState): TokenView {
  const note = tokenNote(state);
  return {
    rows: [
      { label: 'Token', value: SOURCE_TEXT[state.token.source] },
      { label: 'Storage', value: STORAGE_TEXT[state.token.storage] },
    ],
    ...(note === undefined ? {} : { note }),
    canSave: state.token.storage !== 'unavailable',
    canClear: state.token.source === 'secret',
  };
}

/** One fix the gateway offers (`engineActions`): a button that sends `ld.engine` `fix`. */
export interface FixButton {
  readonly id: string;
  readonly label: string;
  /** The gateway's description of what it does. */
  readonly tooltip?: string;
  /** No control (remote, no token, offline), or an upgrade already running. */
  readonly disabled: boolean;
}

/** The Gateway card's engine callout: why the engine is not running (or what to watch) and the fix. */
export interface EngineNotice {
  readonly tone: Tone;
  readonly title: string;
  readonly reason: string;
  readonly hint?: string;
  readonly command?: string;
  /** The last upgrade job, `Engine upgrade: running (0.3.1 -> 0.5.0)`. */
  readonly upgradeStatus?: string;
  /** The fixes the gateway offers now; absent when it offers none (or is older). */
  readonly actions?: readonly FixButton[];
}

const UPGRADE_ENGINE = 'upgrade-engine';

/** One button per offered fix; `upgrade-engine` reads `Upgrading engine…` while one runs. */
export function fixButtons(
  state: PanelState,
  actions: readonly EngineActionInfo[],
): readonly FixButton[] {
  const blocked = actionReason(state) !== undefined;
  const upgrading = state.gateway?.engineUpgrade?.state === 'running';
  return actions.map((action) => {
    const running = upgrading && action.id === UPGRADE_ENGINE;
    return {
      id: action.id,
      label: running ? 'Upgrading engine…' : action.label,
      ...optionalText('tooltip', action.description),
      disabled: blocked || running,
    };
  });
}

function optionalText<K extends string>(
  key: K,
  value: string | null | undefined,
): { [P in K]?: string } {
  return (value === null || value === undefined ? {} : { [key]: value }) as { [P in K]?: string };
}

/**
 * What the Gateway card says about the engine, or undefined. Only newer gateways (with
 * `engineError` or `engineWarnings`) get one, with a button for each fix in `engineActions`.
 */
export function engineNotice(state: PanelState): EngineNotice | undefined {
  const note = polledNote(state);
  if (note === undefined) return undefined;
  const actions = fixButtons(state, state.gateway?.engineActions ?? []);
  return {
    tone: note.error ? 'danger' : 'warning',
    title: note.error ? 'Engine not running' : 'Engine warning',
    reason: note.reason,
    ...optionalText('hint', note.hint),
    ...optionalText('command', note.command),
    ...optionalText('upgradeStatus', upgradeLine(state.gateway?.engineUpgrade)),
    ...(actions.length === 0 ? {} : { actions }),
  };
}

/** One `GET /v1/doctor` finding as the panel shows it. */
export interface DoctorRow {
  readonly tone: Tone;
  readonly text: string;
  readonly fix?: string;
}

/** The Run diagnostics result in the Gateway card. */
export interface DoctorView {
  /** Why there is no report (an older gateway, no control, unreachable). */
  readonly unavailable?: string;
  /** `ok: no engine problems found` when the report has no findings. */
  readonly ok?: string;
  readonly findings: readonly DoctorRow[];
  /** `Engine log (last 12 lines)`; absent without log lines. */
  readonly logTitle?: string;
  readonly log: string;
  readonly actions: readonly FixButton[];
}

/** What the panel shows for an `ld.doctor` answer. */
export function doctorView(state: PanelState, answer: DoctorAnswer): DoctorView {
  if ('unavailable' in answer) {
    return { unavailable: answer.unavailable, findings: [], log: '', actions: [] };
  }
  const { findings, log, actions } = answer.report;
  return {
    ...(findings.length === 0 ? { ok: DOCTOR_OK } : {}),
    findings: findings.map((f) => ({
      tone: f.level === 'error' ? 'danger' : 'warning',
      text: `${f.level}: ${f.message}`,
      ...optionalText('fix', f.fix),
    })),
    ...(log.length === 0 ? {} : { logTitle: `Engine log (last ${log.length} lines)` }),
    log: log.join('\n'),
    actions: fixButtons(state, actions),
  };
}
