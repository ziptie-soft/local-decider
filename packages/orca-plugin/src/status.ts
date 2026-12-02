/** The status bar item's text, tone and tooltip, and the `local-decider.status` command's text. */
import type { DecideReply } from './gateway.ts';
import type { GateMode } from './settings.ts';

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

function tooltipOf(state: StatusState): string {
  if (state.mode === 'off') return 'local-decider: off';
  if (state.health === 'rejected') {
    return `local-decider: the gateway refuses this plugin's calls; only the guard is active. Run "local-decider: Show status".`;
  }
  return `local-decider: guarding Claude Code tool calls, gateway ${state.health}`;
}

export function statusView(state: StatusState): StatusView {
  const off = state.mode === 'off';
  const label =
    off || state.health === 'ok' || state.health === 'unknown' ? state.mode : state.health;
  return {
    text: `ld: ${label}`,
    tone: off ? 'neutral' : TONES[state.health],
    tooltip: tooltipOf(state),
  };
}

const REJECTED_HINT =
  'hint: the gateway refused the call. The orca harness needs a gateway released after ' +
  '3.4.0 (update it, then local-decider gateway ensure); HTTP 401 or 403 means check ' +
  'LOCAL_DECIDER_TOKEN and the gateway URL.';

/** A few lines for the status command; never includes the token. */
export function statusReport(state: StatusState): string {
  const lines = [
    `local-decider mode: ${state.mode}`,
    `gateway: ${state.url} (${state.health})`,
    `last decision: ${state.lastDecision ?? 'none yet'}`,
  ];
  if (state.health === 'rejected') lines.push(REJECTED_HINT);
  if (state.launch !== undefined) lines.push(`last start: ${state.launch}`);
  return lines.join('\n');
}
