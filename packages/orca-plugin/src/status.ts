/** The status bar item's text, tone and tooltip, and the `local-decider.status` command's text. */
import type { DecideReply, GatewayHealth, PolicyMode } from './gateway.ts';
import type { RecentStats } from './panel-protocol.ts';
import { statCells } from './panel/popup-model.ts';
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

const SHADOW_HINT =
  "hint: the model's verdicts are only recorded; switch with the panel or `local-decider: Enforce command-risk`.";

function engineLine(gateway: GatewayHealth | undefined): string | undefined {
  if (gateway?.engine === undefined && gateway?.model === undefined) return undefined;
  const state = gateway.engineState === undefined ? '' : ` (${gateway.engineState})`;
  return `engine: ${gateway.engine ?? '?'} · ${gateway.model ?? '?'}${state}`;
}

/** A few lines for the status command; never includes the token. */
export function statusReport(state: StatusState): string {
  const lines = [
    `local-decider mode: ${state.mode}`,
    `gateway: ${state.url} (${state.health})`,
    `last decision: ${state.lastDecision ?? 'none yet'}`,
    `command-risk: ${state.gatewayMode}`,
  ];
  const engine = engineLine(state.gateway);
  if (engine !== undefined) lines.push(engine);
  if (state.mode !== 'off' && state.gatewayMode === 'shadow') lines.push(SHADOW_HINT);
  if (state.health === 'rejected') lines.push(REJECTED_HINT);
  if (state.launch !== undefined) lines.push(`last start: ${state.launch}`);
  lines.push('panel: open the local-decider panel in the right sidebar to change the gateway.');
  return lines.join('\n');
}
