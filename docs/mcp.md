# MCP server

The gateway serves an MCP server. Any agent or client that speaks MCP can use it to ask the local
decision model a fixed-choice question. This page is for people wiring it into an agent, and for
plugin authors who want to offer it to the agents their host launches.

## Transports

| Transport | How to reach it | Notes |
| --- | --- | --- |
| stdio | `local-decider mcp` | Proxies to the running gateway. Use this in agent configs when the CLI is on `PATH`. |
| Streamable HTTP | `POST http://127.0.0.1:8765/mcp` | Stateless; a fresh server per request. Served by the gateway itself. |

Both transports expose the same two tools. The stdio server reaches the gateway the way the CLI
does: the URL comes from `config.yaml` or `LOCAL_DECIDER_URL`, with the CLI's headers, and each
call waits at most `decisionTimeoutMs`. It needs `local-decider` on the agent's `PATH` and a
running gateway; it does not start one.

The HTTP route accepts an `mcp-protocol-version` header the SDK does not know (Codex and Claude
Code send `2026-07-28`) by rewriting it to the newest version the SDK supports.

## Tools

### `policies`

Lists the policies an agent may call. Read-only. Each entry has:

- `id` and `description`;
- `inputKeys`: the keys the policy reads from `input` (its `state.sections[].from`);
- `questions`: each question's `instructions` and its `options`.

Criteria text, rules and thresholds are not shown.

### `decide`

Runs one policy. Arguments:

- `policy`: a policy id from `policies`, e.g. `turn-outcome` or `routing`;
- `input`: an object whose keys follow the policy's `inputKeys`.

It returns the agent view of the decision:

```json
{
  "decisionId": "…",
  "policy": "turn-outcome",
  "action": "notify",
  "enforced": false,
  "primary": { "question": "outcome", "answer": "needs_input", "confidence": 0.87 },
  "failedOpen": false,
  "truncated": false
}
```

`failedOpen: true` means the engine did not answer and the action is the policy's fail-open
default. `truncated: true` means the input was cut to fit the model's budget. Confidence is
calibrated only for engines that report it.

Example input for the shipped policies:

| Policy | `input` keys |
| --- | --- |
| `turn-outcome` | `task`, `history`, `lastMessage` |
| `routing`, `routing-budget`, `routing-task-kind` | `project`, `prompt` |

Call `policies` for the authoritative list; your own policies may read other keys.

## What MCP callers can and cannot do

- **Advisory only.** An MCP decision is never enforced: the gateway caps it at shadow, so
  `enforced` is always false. The caller decides what to do with the answer.
- **Hook-enforced policies are closed.** Policies with `mcp: false` (`permission`, `command-risk`,
  `command-risk-binary`) are not listed, and `decide` refuses them, so an agent cannot probe the
  checks that gate its own tool calls. See `mcp` in [policies.md](policies.md).
- **Logged, not counted.** Each call is written to the decision log with harness `mcp`, which is
  why `decide` is not marked read-only. MCP and CLI decisions are excluded from stats, savings,
  calibration and precedent.
- **Redacted.** The gateway redacts secrets in `input` before the model sees it, as for every
  other client.
- **Errors are tool errors.** A stopped gateway, a refused token or an unknown policy comes back
  as an MCP tool error. Treat it as "no answer".

## Adding it to an agent

Claude Code:

```fish
claude mcp add local-decider -- local-decider mcp
```

Codex, in `~/.codex/config.toml`:

```toml
[mcp_servers.local-decider]
command = "local-decider"
args = ["mcp"]
```

Any client with a JSON MCP config:

```json
{ "mcpServers": { "local-decider": { "command": "local-decider", "args": ["mcp"] } } }
```

A client that speaks streamable HTTP can use `http://127.0.0.1:8765/mcp` instead.

## Offering it from a plugin

A host plugin can hand the server to the agents its host launches, so each agent gets it without
its own configuration:

- **Orca** declares the gateway's HTTP endpoint in the manifest (`contributes.mcpServers` with a
  `url`, Orca 1.4.276 or later): a manifest entry can't point at the plugin's managed gateway
  install, and `local-decider` is often not on the agent's `PATH`; see
  [packages/orca-plugin/README.md](../packages/orca-plugin/README.md#mcp-server).
- **Paseo** serves its own `local_decider_*` tools through Paseo's MCP server instead; see
  [packages/paseo-plugin/README.md](../packages/paseo-plugin/README.md).

For a new plugin:

1. Prefer the stdio form, `local-decider mcp`, with no arguments beyond `mcp`, when the host can
   find the CLI; otherwise offer the gateway's loopback URL, `http://127.0.0.1:8765/mcp`.
2. Put no token in the server's `env` or arguments. Agent processes must never receive a bearer
   token, so do not offer the server when the gateway is remote or needs one
   ([security.md](security.md)).
3. Keep enforcement in hooks. The MCP tools are for agents that want advice; a plugin that must
   allow or refuse something calls `POST /v1/decide/:policy` from its hook and fails open.
4. Let the person turn it off in the host's MCP settings, and say how in the plugin's README.
