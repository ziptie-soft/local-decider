/** The status bar item's text, tone and tooltip, and the `local-decider.status` command's text. */
import { restartCommands, type CliView } from './cli-command.ts';
import { engineHealthSummary } from './core/engine-health.ts';
import type { DecideReply, EngineUpgrade, GatewayHealth, PolicyMode } from './gateway.ts';
import type { RecentStats } from './panel-protocol.ts';
import { modeSummary, shortModel, statCells } from './panel/popup-model.ts';
import type { GateMode, StatusBarDisplay } from './settings.ts';

/**
 * `/health` status, `offline` when the gateway did not answer, `rejected` when it answers but
 * refuses decide calls, `outdated` when its version predates the orca harness, `unknown` before
 * the first check.
 */
export type Health = 'ok' | 'degraded' | 'down' | 'offline' | 'rejected' | 'outdated' | 'unknown';
export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

export interface StatusView {
  readonly text: string;
  readonly tone: Tone;
  readonly tooltip: string;
}

export interface StatusState {
  readonly mode: GateMode;
  readonly health: Health;
  readonly url: string;
  readonly gatewayMode: PolicyMode | 'unknown';
  readonly gateway?: GatewayHealth | undefined;
  readonly lastDecision?: string | undefined;
  readonly launch?: string | undefined;
  /** The CLI for the restart command; set only while `outdated` and the gateway is local. */
  readonly cli?: CliView | undefined;
}

/** The first gateway whose core accepts the `orca` harness. */
export const ORCA_GATEWAY_MIN = '3.5.0';

/** Whether dotted version `a` is at least `b`; a missing or odd version is older. */
export function atLeast(a: string | undefined, b: string): boolean {
  const left = /^v?(\d+)\.(\d+)\.(\d+)/
    .exec(a ?? '')
    ?.slice(1)
    .map(Number);
  if (left === undefined) return false;
  const right = b.split('.').map(Number);
  const at = left.findIndex((n, i) => n !== right[i]);
  return at === -1 || (left[at] ?? 0) > (right[at] ?? 0);
}

/** A gateway that reports a release older than 3.5.0; a missing or odd version is not one. */
function outdatedGateway(version: string | undefined): boolean {
  return /^v?\d+\.\d+\.\d+/.test(version ?? '') && !atLeast(version, ORCA_GATEWAY_MIN);
}

function healthOf(status: string | null): Health {
  if (status === null) return 'offline';
  return status === 'ok' || status === 'degraded' || status === 'down' ? status : 'degraded';
}

const TONES: Readonly<Record<Health, Tone>> = {
  ok: 'success',
  degraded: 'warning',
  down: 'danger',
  offline: 'warning',
  rejected: 'warning',
  outdated: 'warning',
  unknown: 'neutral',
};

/** The health a decide reply shows. A refusal keeps outdated; a decision clears offline,
 * rejected and outdated. */
export function replyHealth(reply: DecideReply, current: Health): Health {
  if (reply === null) return 'offline';
  if ('rejected' in reply) return current === 'outdated' ? 'outdated' : 'rejected';
  return current === 'offline' || current === 'rejected' || current === 'outdated' ? 'ok' : current;
}

/** `/health` cannot see a refusal, so a poll that reaches the gateway keeps `rejected`. */
export function polledHealth(polled: Health, current: Health): Health {
  return current === 'rejected' && polled !== 'offline' ? 'rejected' : polled;
}

/**
 * The health a `/health` poll shows: `outdated` while the gateway reports a release older than
 * 3.5.0, unless that same version already returned a decision (a dev build). Not sticky.
 */
export function pollHealth(
  gateway: GatewayHealth | null,
  current: Health,
  accepted: string | undefined,
): Health {
  if (gateway === null) return 'offline';
  if (outdatedGateway(gateway.version) && gateway.version !== accepted) return 'outdated';
  return polledHealth(healthOf(gateway.status), current);
}

/** What the gateway's command-risk mode means for a call. */
export function modeMeaning(mode: PolicyMode | 'unknown'): string {
  switch (mode) {
    case 'act':
      return 'model refuses risky calls';
    case 'shadow':
      return 'model only records';
    case 'off':
      return 'model off';
    default:
      return 'unknown';
  }
}

const TOOLTIP_MAX = 256;

/** ` · 12 decisions, 3 asked, 1 refused in the last 24 h`; empty without counts or while off. */
function countsOf(state: StatusState, recent: RecentStats | null | undefined): string {
  if (state.mode === 'off' || recent === null || recent === undefined) return '';
  const [decisions, asked, refused] = statCells(recent, state.gatewayMode);
  if (decisions === undefined || asked === undefined || refused === undefined) return '';
  const window = recent.window === 'last-24h' ? 'in the last 24 h' : 'since yesterday';
  return ` · ${decisions.value} ${decisions.label}, ${asked.value} ${asked.label}, ${refused.value} ${refused.label} ${window}`;
}

/** The engine diagnosis to show, from a `/health` poll. */
export interface EngineNote {
  /** True for `engineError` (the engine is not running), false for a warning. */
  readonly error: boolean;
  readonly kind: string | null;
  readonly reason: string;
  readonly hint: string | null;
  readonly command: string | null;
  readonly logPath: string | null;
}

/**
 * What the gateway says about its engine, or undefined. Only gateways that send `engineError` or
 * `engineWarnings` get one, so an older gateway (only `detail`) shows exactly what it did before.
 */
function engineNote(gateway: GatewayHealth | undefined): EngineNote | undefined {
  if (gateway?.engineError === undefined && gateway?.engineWarnings === undefined) {
    return undefined;
  }
  const summary = engineHealthSummary(gateway);
  if (summary.reason === null) return undefined;
  return {
    error: gateway.engineError !== undefined,
    kind: summary.kind,
    reason: summary.reason,
    hint: summary.hint,
    command: summary.command,
    logPath: gateway.engineError?.logPath ?? null,
  };
}

/** The note for a gateway that answered `/health`; none while off, offline, rejected or outdated. */
export function polledNote(state: StatusState): EngineNote | undefined {
  const answered = state.health === 'ok' || state.health === 'degraded' || state.health === 'down';
  return state.mode !== 'off' && answered ? engineNote(state.gateway) : undefined;
}

function sentence(text: string): string {
  return text.replace(/[.\s]+$/, '');
}

/** ` — <reason>. Fix: <hint>`; empty without a note. */
function engineTooltip(state: StatusState): string {
  const note = polledNote(state);
  if (note === undefined) return '';
  const fix = note.hint ?? note.command;
  const label = note.error ? '' : 'warning: ';
  return ` — ${label}${sentence(note.reason)}${fix === null ? '' : `. Fix: ${fix}`}`;
}

function tooltipOf(state: StatusState, recent?: RecentStats | null): string {
  return `${baseTooltip(state)}${engineTooltip(state)}${countsOf(state, recent)}`.slice(
    0,
    TOOLTIP_MAX,
  );
}

function baseTooltip(state: StatusState): string {
  if (state.mode === 'off') return 'local-decider: off';
  if (state.health === 'rejected') {
    return `local-decider: the gateway refuses this plugin's calls; only the guard is active. Run "local-decider: Show status".`;
  }
  if (state.health === 'outdated') {
    return `local-decider: gateway ${versionText(state.gateway?.version)} is older than ${ORCA_GATEWAY_MIN} and refuses this plugin's calls; only the guard is active. Run "local-decider: Show status".`;
  }
  if (state.health === 'ok') {
    return `local-decider: guard on; command-risk in ${state.gatewayMode} (${modeMeaning(state.gatewayMode)})`;
  }
  return `local-decider: guarding Claude Code tool calls, gateway ${state.health}`;
}

function labelOf(state: StatusState): string {
  if (state.mode === 'off') return state.mode;
  if (state.health === 'ok') return state.gatewayMode === 'act' ? 'guard+model' : state.mode;
  return state.health === 'unknown' ? state.mode : state.health;
}

/** A health the person should look at; `unknown` (before the first check) is not one. */
export function isProblem(health: Health): boolean {
  return (
    health === 'degraded' ||
    health === 'offline' ||
    health === 'rejected' ||
    health === 'outdated' ||
    health === 'down'
  );
}

export function statusView(state: StatusState, recent?: RecentStats | null): StatusView {
  const off = state.mode === 'off';
  return {
    text: `ld: ${labelOf(state)}`,
    tone: off ? 'neutral' : TONES[state.health],
    tooltip: tooltipOf(state, recent),
  };
}

/** The `statusBar.update` params for `display`: hidden, an icon alone (accent while the
 * model enforces, else the health tone), or the icon and text. Plugin mode `off` is always hidden. */
export function statusParams(
  id: string,
  state: StatusState,
  display: StatusBarDisplay,
  recent?: RecentStats | null,
): Record<string, unknown> {
  if (display === 'off' || state.mode === 'off') return { id, visible: false };
  const problem = isProblem(state.health);
  if (display === 'problems' && !problem) return { id, visible: false };
  const view = statusView(state, recent);
  const enforcing = state.health === 'ok' && state.gatewayMode === 'act';
  const tone = enforcing ? 'accent' : view.tone;
  return { id, icon: 'zap', ...view, tone, text: problem ? view.text : '', visible: true };
}

const REJECTED_HINT =
  `hint: the gateway refused the call. The orca harness needs gateway ${ORCA_GATEWAY_MIN} or ` +
  'newer (update it, then local-decider gateway ensure); HTTP 401 or 403 means check ' +
  "the token in the panel's Gateway token card and the gateway URL.";

/** `v3.4.0` for `3.4.0` or `v3.4.0`; `an unknown version` when missing. */
function versionText(version: string | undefined): string {
  if (version === undefined) return 'an unknown version';
  return version.startsWith('v') ? version : `v${version}`;
}

/**
 * What to do about a gateway older than 3.5.0: the text, and the commands that restart it with
 * `cli` (none for a remote gateway, `cli` undefined). Never starts or restarts anything itself.
 */
export function outdatedHint(
  version: string | undefined,
  cli: CliView | undefined,
): { readonly text: string; readonly commands: readonly string[] } {
  const needs = `Orca needs gateway ${ORCA_GATEWAY_MIN} or newer; this one is ${versionText(version)}.`;
  if (cli === undefined) {
    return { text: `${needs} Update and restart the gateway on its host.`, commands: [] };
  }
  const affects = 'Restarting it briefly affects every client of this gateway';
  const text =
    'command' in cli
      ? `${needs} ${affects}; if it still reports an older version, update that CLI first.`
      : `${needs} Install the CLI and restart the gateway. ${affects}.`;
  return { text, commands: restartCommands(cli) };
}

function hintLine(state: StatusState): string | undefined {
  if (state.health === 'rejected') return REJECTED_HINT;
  if (state.health !== 'outdated') return undefined;
  const { text, commands } = outdatedHint(state.gateway?.version, state.cli);
  return commands.length === 0 ? `hint: ${text}` : `hint: ${text} Run: ${commands.join(' && ')}`;
}

const GATEWAY_TEXT: Readonly<Record<Health, string>> = {
  ok: 'Gateway ok',
  degraded: 'Gateway degraded',
  down: 'Gateway down',
  offline: 'Gateway offline',
  rejected: 'Gateway refuses this plugin',
  outdated: 'Gateway too old for this plugin',
  unknown: 'Checking the gateway',
};

const ENGINE_TEXT: Readonly<Record<string, string>> = {
  ready: 'Ready',
  loading: 'Loading',
  starting: 'Loading',
  stopped: 'Stopped',
};

function gatewayLine(state: StatusState): string {
  const version = state.gateway?.version;
  const text = GATEWAY_TEXT[state.health];
  if (version === undefined) return text;
  return `${text} · ${versionText(version)}`;
}

/** The gateway line, with the engine error's reason after it when there is one. */
function reportGatewayLine(state: StatusState, note: EngineNote | undefined): string {
  const line = gatewayLine(state);
  return note?.error === true ? `${line} — ${note.reason}` : line;
}

/** `Engine upgrade: running (0.3.1 -> 0.5.0)`, or undefined when no upgrade ran. */
export function upgradeLine(upgrade: EngineUpgrade | undefined): string | undefined {
  if (upgrade === undefined) return undefined;
  const versions =
    upgrade.from !== undefined && upgrade.to !== undefined
      ? ` (${upgrade.from} -> ${upgrade.to})`
      : '';
  const message = upgrade.message === undefined ? '' : `: ${upgrade.message}`;
  return `Engine upgrade: ${upgrade.state}${versions}${message}`;
}

/** The warning, fix, command, log and upgrade lines of the status report. */
function engineLines(state: StatusState, note: EngineNote | undefined): (string | undefined)[] {
  const upgrade = state.mode === 'off' ? undefined : upgradeLine(state.gateway?.engineUpgrade);
  if (note === undefined) return [upgrade];
  return [
    note.error ? undefined : `Warning: ${note.reason}`,
    note.hint === null ? undefined : `Fix: ${note.hint}`,
    note.command === null ? undefined : `Run: ${note.command}`,
    note.logPath === null ? undefined : `Engine log: ${note.logPath}`,
    upgrade,
  ];
}

function modelLine(gateway: GatewayHealth | undefined): string | undefined {
  if (gateway?.model === undefined) return undefined;
  const engine = gateway.engineState;
  const label = engine === undefined ? 'Unknown' : (ENGINE_TEXT[engine] ?? engine);
  return `Model: ${label} · ${shortModel(gateway.model)}`;
}

function latencyLine(gateway: GatewayHealth | undefined): string | undefined {
  const parts = [
    gateway?.p50Ms === undefined ? undefined : `p50 ${Math.round(gateway.p50Ms)} ms`,
    gateway?.p95Ms === undefined ? undefined : `p95 ${Math.round(gateway.p95Ms)} ms`,
  ].filter((part) => part !== undefined);
  return parts.length === 0 ? undefined : `Latency: ${parts.join(' · ')}`;
}

/**
 * The press message: gateway, model, latency, command-risk, 24-hour counts and where the
 * settings live. Never includes the gateway URL (it may carry userinfo) or the token.
 */
export function statusReport(state: StatusState, recent?: RecentStats | null): string {
  const counts = countsOf(state, recent).replace(/^ · /, '');
  const note = polledNote(state);
  const lines = [
    reportGatewayLine(state, note),
    ...engineLines(state, note),
    modelLine(state.gateway),
    latencyLine(state.gateway),
    `Command risk: ${state.gatewayMode}. ${modeSummary(state.gatewayMode)}`,
    counts === '' ? undefined : counts,
    hintLine(state),
    state.launch !== undefined && (state.health === 'down' || state.health === 'offline')
      ? `Last start: ${state.launch}`
      : undefined,
    'Settings: open the local-decider panel (⚡) in the right sidebar.',
  ];
  return lines.filter((line) => line !== undefined).join('\n');
}

const NOTIFY_TITLE_MAX = 80;
const NOTIFY_BODY_MAX = 300;
const NOTIFY_LINES = 4;

/**
 * The press notification: the gateway line, model, command-risk and 24-hour counts, at most 4
 * lines and 300 characters. Leaves out the last start and settings lines and any URL.
 */
export function statusNotification(
  state: StatusState,
  recent?: RecentStats | null,
): { readonly title: string; readonly body: string } {
  const counts = countsOf(state, recent).replace(/^ · /, '');
  const lines = [
    gatewayLine(state),
    modelLine(state.gateway),
    `Command risk: ${state.gatewayMode}. ${modeSummary(state.gatewayMode)}`,
    counts === '' ? undefined : counts,
  ];
  const body = lines
    .filter((line) => line !== undefined)
    .slice(0, NOTIFY_LINES)
    .join('\n')
    .replace(/https?:\/\/\S*/gi, '')
    .slice(0, NOTIFY_BODY_MAX);
  return {
    title: `local-decider: ${GATEWAY_TEXT[state.health]}`.slice(0, NOTIFY_TITLE_MAX),
    body,
  };
}
