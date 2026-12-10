/**
 * The MCP backend of `local-decider mcp`: a thin client of a running gateway, used by agents that
 * start the stdio server. Decisions and classifications pass the MCP call's cancel signal on.
 */
import { fetchAgentDecision, fetchClassification, type DecideRequestFn } from './cli-support.ts';
import type { McpBackend, McpPolicyInfo } from './mcp.ts';

export interface StdioBackendOptions {
  /** The authenticated POST to the gateway. */
  readonly request: DecideRequestFn;
  readonly listPolicies: () => Promise<readonly McpPolicyInfo[]>;
  /** The local `decisionTimeoutMs`; classify waits it plus the client grace. */
  readonly decisionTimeoutMs: number;
  /** The message for a 401. */
  readonly refused: string;
  /** Offer the `classify` tool (`mcp.classify` in the local config, read at startup). */
  readonly classify: boolean;
}

export function stdioBackend(options: StdioBackendOptions): McpBackend {
  const { request, decisionTimeoutMs, refused } = options;
  return {
    decide: (policy, body, signal) =>
      fetchAgentDecision(request, policy, body, decisionTimeoutMs, refused, signal),
    listPolicies: options.listPolicies,
    ...(options.classify
      ? {
          classify: (body, signal) =>
            fetchClassification(request, body, decisionTimeoutMs, refused, signal),
        }
      : {}),
  };
}
