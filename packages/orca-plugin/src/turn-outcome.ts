/**
 * `agent.status.changed` → the gateway's `turn-outcome` policy: when an agent in an Orca terminal
 * ends its turn (working → done or waiting), read the end of the terminal, ask whether the turn
 * is done, needs input, is stuck or failed, and, when the decision is enforced and says `notify`,
 * show an Orca notification.
 *
 * Nothing waits on it and it never throws. The terminal text goes only to the gateway (which
 * redacts it before the engine); it never reaches a notification or a log line. The notification
 * carries the answer, the agent's title and the decision's reason.
 */
import { setBounded } from './bounded.ts';
import { cutText } from './core/truncate.ts';
import { isDecision, type DecideBody, type Decision, type GatewayClient } from './gateway.ts';
import type { AgentStatusEvent } from './orca-types.ts';
import type { Settings } from './settings.ts';
import { turnKeyOfPane } from './turn-key.ts';
import type { HostCall } from './workspaces.ts';

export const TURN_POLICY = 'turn-outcome';
/** Lines read from the terminal. */
const READ_LINES = 200;
/** Lines of those that make up the final message. */
const LAST_LINES = 40;
const HISTORY_CHARS = 12_000;
const LAST_CHARS = 3000;
const REASON_CHARS = 200;
const TITLE_CHARS = 80;
/** The gateway may need a cold model; nothing waits on it. */
const DECIDE_TIMEOUT_MS = 10_000;
const CWD_TIMEOUT_MS = 200;
/** At most one decision per terminal in this time. */
export const COOLDOWN_MS = 30_000;
/**
 * Wait this long after a turn ends before deciding, so the Claude Code or Codex `Stop` hook of the
 * same pane usually decides first and this notification reuses its answer.
 */
export const TURN_SHARE_DELAY_MS = 1500;
/** Outcomes where the person stopped the agent: nothing to tell them. */
const STOPPED = new Set(['cancellation', 'superseded', 'interruption']);
const ANSI = new RegExp(
  String.raw`\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])`,
  'g',
);

export interface TurnWatcherDeps {
  readonly settings: () => Settings;
  readonly gateway: () => GatewayClient;
  readonly cwdFor: (workspaceId: string | null, timeoutMs: number) => Promise<string | undefined>;
  /** Orca host call: `terminal.read` and `notifications.show`. */
  readonly call: HostCall;
  readonly now: () => number;
  /** Resolves after `ms`; defaults to a timer. Tests inject their own. */
  readonly delay?: (ms: number) => Promise<void>;
  /** Told what one turn came to, for the log. Never holds terminal text. */
  readonly onOutcome?: (note: string) => void;
}

export interface TurnWatcher {
  /** Feed one `agent.status.changed`. Returns at once; never throws. */
  onStatus(event: AgentStatusEvent): void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** The terminal's lines as `terminal.read` returned them, without escape sequences. */
function linesOf(reply: unknown): string[] | undefined {
  const lines = (reply as { lines?: unknown } | null)?.lines;
  if (!Array.isArray(lines) || !lines.every((l) => typeof l === 'string')) return undefined;
  return lines.map((l: string) => l.replace(ANSI, '').trimEnd());
}

/** The decision body: the end of the terminal as `history`, its last lines as `lastMessage`. */
function turnBody(
  terminalId: string,
  lines: readonly string[],
  cwd: string | undefined,
  paneKey: string | undefined,
): DecideBody {
  const key = paneKey === undefined ? undefined : turnKeyOfPane(paneKey);
  return {
    harness: 'orca',
    sessionId: terminalId,
    input: {
      history: cutText(lines.join('\n').trim(), HISTORY_CHARS, 'tail'),
      lastMessage: cutText(lines.slice(-LAST_LINES).join('\n').trim(), LAST_CHARS, 'tail'),
    },
    ...(cwd === undefined ? {} : { workspace: { cwd } }),
    ...(key === undefined ? {} : { turn: { key } }),
  };
}

/** The `outcome` answer: `done`, `needs_input`, `stuck`, `failed`. */
function answerOf(reply: Decision): string | undefined {
  return str((reply.answers['outcome'] as { answer?: unknown } | undefined)?.answer);
}

const FALLBACK_BODY: Readonly<Record<string, string>> = {
  needs_input: 'The agent is waiting for your input.',
  stuck: 'The agent looks stuck.',
  failed: 'The agent reports a failure.',
};

/**
 * One line for the notification: the decision's reason when the gateway sends one (its response
 * has no such field today), else a fixed sentence for the answer. Never terminal text.
 */
function bodyOf(reply: Decision, answer: string): string {
  const reason = str((reply as { reason?: unknown }).reason);
  return reason === undefined
    ? (FALLBACK_BODY[answer] ?? 'This turn needs your attention.')
    : cutText(reason.replace(/\s+/g, ' '), REASON_CHARS, 'head');
}

function isNotify(reply: Decision): boolean {
  return reply.enforced && reply.mode === 'act' && reply.action === 'notify';
}

export function createTurnWatcher(deps: TurnWatcherDeps): TurnWatcher {
  const lastState = new Map<string, string>();
  const lastAsked = new Map<string, number>();

  function enabled(): boolean {
    const settings = deps.settings();
    return settings.mode !== 'off' && settings.turnOutcome !== 'off';
  }

  /** True when this event is a turn ending that is worth a decision; records the state either way. */
  function turnEnded(event: AgentStatusEvent): event is AgentStatusEvent & { terminalId: string } {
    const key = str(event.paneKey) ?? str(event.terminalId);
    const state = str(event.state);
    if (key === undefined || state === undefined) return false;
    const before = lastState.get(key);
    setBounded(lastState, key, state);
    if (before !== 'working' || (state !== 'done' && state !== 'waiting')) return false;
    const outcome = event.mainAgent?.outcome;
    return str(event.terminalId) !== undefined && !(outcome !== undefined && STOPPED.has(outcome));
  }

  /** True while the terminal's last decision is within the cooldown. */
  function cooling(terminalId: string): boolean {
    const last = lastAsked.get(terminalId);
    return last !== undefined && deps.now() - last < COOLDOWN_MS;
  }

  async function notify(event: AgentStatusEvent, reply: Decision, answer: string): Promise<void> {
    const title = cutText(str(event.title) ?? 'agent', TITLE_CHARS, 'head');
    await deps.call('notifications.show', {
      title: `local-decider: ${title} ${answer.replace(/_/g, ' ')}`,
      body: bodyOf(reply, answer),
    });
  }

  async function decide(event: AgentStatusEvent, terminalId: string): Promise<void> {
    if (cooling(terminalId)) return;
    const read = await deps.call('terminal.read', { terminalId, maxLines: READ_LINES });
    const lines = linesOf(read);
    if (lines === undefined || lines.every((l) => l === '')) return;
    // Claim the slot before the awaits below, so a second event cannot ask for the same turn.
    if (cooling(terminalId)) return;
    setBounded(lastAsked, terminalId, deps.now());
    const cwd = await deps.cwdFor(event.workspaceId ?? null, CWD_TIMEOUT_MS);
    const reply = await deps
      .gateway()
      .decide(TURN_POLICY, turnBody(terminalId, lines, cwd, str(event.paneKey)), DECIDE_TIMEOUT_MS);
    if (!isDecision(reply)) return;
    const answer = answerOf(reply) ?? 'unknown';
    if (!isNotify(reply)) {
      deps.onOutcome?.(`turn-outcome ${answer} (${reply.mode}, ${reply.action})`);
      return;
    }
    await notify(event, reply, answer);
    deps.onOutcome?.(`turn-outcome ${answer} (notified)`);
  }

  async function handle(event: AgentStatusEvent): Promise<void> {
    if (!turnEnded(event) || !enabled()) return;
    const key = str(event.paneKey) ?? event.terminalId;
    await (deps.delay ?? sleep)(TURN_SHARE_DELAY_MS);
    // Working again: this was not the end of the turn after all.
    if (lastState.get(key) === 'working') return;
    await decide(event, event.terminalId);
  }

  return {
    onStatus(event) {
      try {
        handle(event).catch(() => {});
      } catch {
        // a failing watcher never reaches the status handler
      }
    },
  };
}
