/**
 * The `agent.tool.before` decision. Orca's hook can only refuse a call (the person is still asked
 * as usual), so the plugin never approves anything: it denies what the deterministic guard or an
 * enforced `command-risk` decision refuses, and passes everything else. Any failure passes, and a
 * gateway that did not answer or refused the call is
 * left alone for `BREAKER_MS` so agents are not slowed by it.
 */
import { createHash } from 'node:crypto';

import { guardCommand, MAX_COMMAND_CHARS, OVERSIZE_COMMAND, type GuardHit } from './core/guard.ts';
import { CALL_ID } from './core/ids.ts';
import { capInput } from './core/input-cap.ts';
import { projectLabel } from './core/permission-input.ts';
import {
  isDecision,
  type DecideBody,
  type DecideReply,
  type Decision,
  type GatewayClient,
} from './gateway.ts';
import type { ToolBeforeEvent, ToolBeforeResult } from './orca-types.ts';
import type { Settings } from './settings.ts';

const POLICY = 'command-risk';
const PREFIX = 'local-decider';
/**
 * Orca stops waiting for one plugin's hook after 2 s; the gateway gets what is left of this. The
 * budget counts from the start of `check`, guard included.
 */
const HOOK_BUDGET_MS = 1800;
/** Below this the gateway cannot decide in time, so the call is not sent. */
const MIN_DECIDE_MS = 150;
/** Longest wait for the workspace path before deciding without it. */
const CWD_TIMEOUT_MS = 200;
export const BREAKER_MS = 30_000;
const DETAIL_CHARS = 120;

/** Tools the Claude Code PreToolUse hook gates (`plugins/local-decider/hooks/hooks.json`). */
const GATED_TOOLS = new Set(['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/** Only Claude Code waits for the hook; other agents' calls are reported after the fact. */
const WAITING_AGENTS = new Set(['claude', 'claude-code']);

export interface GateDeps {
  readonly settings: () => Settings;
  readonly gateway: () => GatewayClient;
  /** The workspace's path, or undefined when unknown or slower than `timeoutMs`. */
  readonly cwdFor: (workspaceId: string | null, timeoutMs: number) => Promise<string | undefined>;
  readonly now: () => number;
  /** Told what the gateway answered (a decision, a refusal, or null), after the decision is made. */
  readonly onReply?: (reply: DecideReply) => void;
}

export interface Gate {
  check(event: ToolBeforeEvent): Promise<ToolBeforeResult>;
  /** Forget a tripped breaker, e.g. after the gateway was started. */
  reset(): void;
}

export function isGated(event: ToolBeforeEvent): boolean {
  return (
    WAITING_AGENTS.has(event.agent) &&
    (GATED_TOOLS.has(event.tool) || event.tool.startsWith('mcp__'))
  );
}

function oneLine(text: string): string {
  const flat = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  return flat.length > DETAIL_CHARS ? `${flat.slice(0, DETAIL_CHARS - 1)}…` : flat;
}

function commandOf(event: ToolBeforeEvent): string | undefined {
  if (event.tool !== 'Bash' || typeof event.input !== 'object' || event.input === null) {
    return undefined;
  }
  const command = (event.input as Record<string, unknown>)['command'];
  return typeof command === 'string' ? command : undefined;
}

function guardHit(command: string): GuardHit | null {
  return command.length > MAX_COMMAND_CHARS ? OVERSIZE_COMMAND : guardCommand(command);
}

/** A deny for a guard hit, or undefined when the hit only asks and asks pass. */
function guardResult(hit: GuardHit, settings: Settings): ToolBeforeResult {
  if (hit.ask === true && settings.askAction === 'pass') return undefined;
  return { deny: `${PREFIX} guard: ${oneLine(hit.reason)}. Ask the user before retrying.` };
}

/** Orca's call id when the gateway accepts it, else a stable hash of it. */
export function callIdOf(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (CALL_ID.test(raw)) return raw;
  return `orca-${createHash('sha256').update(raw).digest('hex').slice(0, 40)}`;
}

export function decideBody(event: ToolBeforeEvent, cwd: string | undefined): DecideBody {
  const input = capInput({
    ...(cwd === undefined ? {} : { project: projectLabel(cwd) }),
    tool: event.tool,
    command: commandOf(event) ?? event.input,
  });
  const id = callIdOf(event.callId);
  return {
    harness: 'orca',
    ...(event.terminalId === undefined ? {} : { sessionId: event.terminalId }),
    input,
    ...(cwd === undefined ? {} : { workspace: { cwd } }),
    ...(id === undefined ? {} : { call: { id } }),
  };
}

function answerDetail(answers: Readonly<Record<string, unknown>>): string {
  const [question, value] = Object.entries(answers)[0] ?? [];
  if (question === undefined || typeof value !== 'object' || value === null) return '';
  const { answer, confidence } = value as Record<string, unknown>;
  if (typeof answer !== 'string' || typeof confidence !== 'number') return '';
  if (!Number.isFinite(confidence)) return '';
  return ` (${oneLine(question)}=${oneLine(answer)}, confidence ${confidence.toFixed(2)})`;
}

/** A deny for an enforced `deny`, or for an enforced `ask` when asks deny. */
function decisionResult(decision: Decision, settings: Settings): ToolBeforeResult {
  if (!decision.enforced || decision.mode !== 'act' || decision.error !== undefined) {
    return undefined;
  }
  const refuses =
    decision.action === 'deny' || (decision.action === 'ask' && settings.askAction === 'deny');
  if (!refuses) return undefined;
  const detail = answerDetail(decision.answers);
  return {
    deny:
      `${PREFIX} ${POLICY}: ${oneLine(decision.action)}${detail}. ` +
      `Decision ${decision.decisionId}. Ask the user before retrying.`,
  };
}

export function createGate(deps: GateDeps): Gate {
  let openUntil = 0;

  async function decide(
    event: ToolBeforeEvent,
    settings: Settings,
    started: number,
  ): Promise<ToolBeforeResult> {
    const cwd = await deps.cwdFor(event.workspaceId, CWD_TIMEOUT_MS);
    const left = Math.min(settings.timeoutMs, HOOK_BUDGET_MS - (deps.now() - started));
    if (left < MIN_DECIDE_MS) return undefined;
    const reply = await deps.gateway().decide(POLICY, decideBody(event, cwd), left);
    if (!isDecision(reply)) openUntil = deps.now() + BREAKER_MS;
    deps.onReply?.(reply);
    return isDecision(reply) ? decisionResult(reply, settings) : undefined;
  }

  return {
    async check(event) {
      const settings = deps.settings();
      if (settings.mode === 'off' || !isGated(event)) return undefined;
      const started = deps.now();
      const command = commandOf(event);
      const hit = command === undefined ? null : guardHit(command);
      if (hit !== null) return guardResult(hit, settings);
      if (started < openUntil) return undefined;
      return decide(event, settings, started);
    },
    reset() {
      openUntil = 0;
    },
  };
}
