/** The status bar item's text, tone and tooltip, and the `local-decider.status` command's text. */
import type { DecideReply, GatewayHealth, PolicyMode } from './gateway.ts';
import type { RecentStats } from './panel-protocol.ts';
import { modeSummary, shortModel, statCells } from './panel/popup-model.ts';
import type { GateMode, StatusBarDisplay } from './settings.ts';

/**
 * `/health` status, `offline` when the gateway did not answer, `rejected` when it answers but
 * refuses decide calls, `unknown` before the first check.
 */
export type Health = 'ok' | 'degraded' | 'down' | 'offline' | 'rejected' | 'unknown';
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
}

export function healthOf(status: string | null): Health {
  if (status === null) return 'offline';
  return status === 'ok' || status === 'degraded' || status === 'down' ? status : 'degraded';
}

const TONES: Readonly<Record<Health, Tone>> = {
  ok: 'success',
  degraded: 'warning',
  down: 'danger',
  offline: 'warning',
  rejected: 'warning',
  unknown: 'neutral',
};

/** The health a decide reply shows. A decision clears offline and rejected. */
export function replyHealth(reply: DecideReply, current: Health): Health {
  if (reply === null) return 'offline';
  if ('rejected' in reply) return 'rejected';
  return current === 'offline' || current === 'rejected' ? 'ok' : current;
}

/** `/health` cannot see a refusal, so a poll that reaches the gateway keeps `rejected`. */
export function polledHealth(polled: Health, current: Health): Health {
  return current === 'rejected' && polled !== 'offline' ? 'rejected' : polled;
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

function tooltipOf(state: StatusState, recent?: RecentStats | null): string {
  return `${baseTooltip(state)}${countsOf(state, recent)}`.slice(0, TOOLTIP_MAX);
}

function baseTooltip(state: StatusState): string {
  if (state.mode === 'off') return 'local-decider: off';
  if (state.health === 'rejected') {
    return `local-decider: the gateway refuses this plugin's calls; only the guard is active. Run "local-decider: Show status".`;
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
    health === 'degraded' || health === 'offline' || health === 'rejected' || health === 'down'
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
  'hint: the gateway refused the call. The orca harness needs a gateway released after ' +
  '3.4.0 (update it, then local-decider gateway ensure); HTTP 401 or 403 means check ' +
  "the token in the panel's Gateway token card and the gateway URL.";

const GATEWAY_TEXT: Readonly<Record<Health, string>> = {
  ok: 'Gateway ok',
  degraded: 'Gateway degraded',
  down: 'Gateway down',
  offline: 'Gateway offline',
  rejected: 'Gateway refuses this plugin',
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
  return `${text} · ${version.startsWith('v') ? version : `v${version}`}`;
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
  const lines = [
    gatewayLine(state),
    modelLine(state.gateway),
    latencyLine(state.gateway),
    `Command risk: ${state.gatewayMode}. ${modeSummary(state.gatewayMode)}`,
    counts === '' ? undefined : counts,
    state.health === 'rejected' ? REJECTED_HINT : undefined,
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
