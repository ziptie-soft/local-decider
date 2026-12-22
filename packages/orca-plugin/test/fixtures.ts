import type { DecideBody, DecideReply, Decision, GatewayClient } from '../src/gateway.ts';
import type { ToolBeforeEvent } from '../src/orca-types.ts';

const DECISION_ID = '0b8f6c1e-7d3a-4f2b-9c1d-2e3f4a5b6c7d';

export function event(over: Partial<ToolBeforeEvent> = {}): ToolBeforeEvent {
  return {
    agent: 'claude',
    workspaceId: 'repo-1::/home/u/proj',
    terminalId: 'term-1',
    tool: 'Bash',
    input: { command: 'ls -la' },
    callId: 'toolu_01',
    ...over,
  };
}

export function decision(over: Partial<Decision> = {}): Decision {
  return {
    decisionId: DECISION_ID,
    mode: 'act',
    action: 'deny',
    enforced: true,
    answers: { 'risky?': { answer: 'yes', confidence: 0.93 } },
    ...over,
  };
}

/** A gateway that answers with `reply` and records what it was sent. */
export function fakeGateway(reply: DecideReply): GatewayClient & {
  calls: { policy: string; body: DecideBody; timeoutMs: number }[];
} {
  const calls: { policy: string; body: DecideBody; timeoutMs: number }[] = [];
  return {
    calls,
    async decide(policy, body, timeoutMs) {
      calls.push({ policy, body, timeoutMs });
      return reply;
    },
    async health() {
      return reply === null ? null : { status: 'ok' };
    },
    async policies() {
      return [];
    },
    async setPolicyMode() {
      return { ok: false, message: 'not available' };
    },
    async setPolicyVariant() {
      return { ok: false, message: 'not available' };
    },
    async setPolicySelection() {
      return { ok: false, message: 'not available' };
    },
    async setRoutingPreset() {
      return { ok: false, message: 'not available' };
    },
    async controlGet() {
      return { ok: false, message: 'not available' };
    },
    async engineLoad() {
      return { ok: false, message: 'not available' };
    },
    async engineUpgrade() {
      return { ok: false, message: 'not available' };
    },
    async engineFix() {
      return { ok: false, message: 'not available' };
    },
    async doctor() {
      return { ok: false, message: 'not available' };
    },
    async engineUse() {
      return { ok: false, message: 'not available' };
    },
    async engineAuto() {
      return { ok: false, message: 'not available' };
    },
    async engineLifecycle() {
      return { ok: false, message: 'not available' };
    },
    async modelDownload() {
      return { ok: false, message: 'not available' };
    },
    async modelRemove() {
      return { ok: false, message: 'not available' };
    },
    async benchmarkStart() {
      return { ok: false, message: 'not available' };
    },
    async benchmarkCancel() {
      return { ok: false, message: 'not available' };
    },
    async stats() {
      return null;
    },
    control() {
      return 'no-token';
    },
    bearer() {
      return false;
    },
  };
}
