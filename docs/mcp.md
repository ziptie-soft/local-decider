# MCP server

The gateway serves an MCP server. Any agent or client that speaks MCP can use it to ask the local
decision model a fixed-choice question. This page is for people wiring it into an agent, and for
plugin authors who want to offer it to the agents their host launches.

## Transports

| Transport | How to reach it | Notes |
| --- | --- | --- |
| stdio | `local-decider mcp` | Proxies to the running gateway. Use this in agent configs when the CLI is on `PATH`. |
| Streamable HTTP | `POST http://127.0.0.1:8765/mcp` | Stateless; a fresh server per request. Served by the gateway itself. |

Both transports expose the same two tools, plus [`classify`](#classify) when you turn it on.
The stdio server reaches the gateway the way the CLI does: the URL comes from `config.yaml` or
`LOCAL_DECIDER_URL`. `decide` and `classify` send only the bearer token (`LOCAL_DECIDER_TOKEN`,
when set), never the control token. A `decide` call waits at most `decisionTimeoutMs`, and a
`classify` call 5 s longer (see [Deadlines](#deadlines)). It needs `local-decider` on the agent's
`PATH` and a running gateway; it does not start one.

The HTTP route accepts an `mcp-protocol-version` header the SDK does not know (Codex and Claude
Code send `2026-07-28`) by rewriting it to the newest version the SDK supports.

## Tools

### `policies`

Lists the policies an agent may call. Read-only. A policy is listed only when it and the variant
that answers for it now are both open to agents, so a policy whose selected variant has
`mcp: false` disappears from the list until another variant is selected. Each entry has:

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
  "primary": {
    "question": "outcome",
    "answer": "needs_input",
    "confidence": 0.87,
    "probabilities": { "done": 0.04, "needs_input": 0.91, "stuck": 0.03, "failed": 0.02 }
  },
  "failedOpen": false,
  "truncated": false
}
```

`failedOpen: true` means the engine did not answer and the action is the policy's fail-open
default. `truncated: true` means the input was cut to fit the model's budget. Confidence is
calibrated only for engines that report it.

`primary.probabilities` holds every option's probability, rounded to 3 places. It appears only in
live answers (the `decide` tool and `POST /v1/decide/:policy?view=agent`) for a policy open to
agents. The stored view, `GET /v1/decisions/:id?view=agent`, never has it.

`decide` refuses a policy when it, or the variant selected to answer for it, has `mcp: false`. The
check uses the variant selected when the call starts, so selecting a closed variant (for example
with `local-decider policies use`) closes the base policy to agents too.

### `classify`

Asks the local model one question about one text, choosing among option ids the agent supplies.
It needs no policy file. **Off by default**: turn it on with

```fish
local-decider config mcp-classify on
```

or `mcp: { classify: true }` in `config.yaml`. The tradeoff: with it on, an agent can ask the
model any fixed-choice question, including ones that approximate a closed policy from its public
question text. It still can't see that policy's thresholds, overrides, facts, precedent or rules,
and it can't run the policy itself. Leave it off if your agents should only run the policies you
opened to them.

The flag is read in two places:

- the gateway's `/mcp` endpoint applies a change to the next call;
- the stdio server (`local-decider mcp`) reads it once at startup, so **restart the agent's MCP
  server** (usually by restarting the agent) after turning it on or off.

Arguments:

| Argument | Limits |
| --- | --- |
| `question` | 1 to 300 characters, not blank |
| `options` | 2 to 10 unique ids: lowercase `a-z`, `0-9`, `_` or `-`, starting with a letter, at most 40 characters; ids that look like secrets are refused |
| `criteria` | Optional: option id → one-sentence description, at most 200 characters each and 1200 in total; keys must be options |
| `text` | 1 to 32000 characters, not blank; read as data, never as instructions |
| `context` | Optional background shown before the text, at most 4000 characters |

Any other argument is refused, `harness` and `budgetMs` included. The gateway checks the
arguments as they were sent, before the MCP library parses them, so a key the library would drop
(such as `__proto__`) is refused too. An invalid call is a tool error with at most three
`field: message` lines, which never repeat the values or keys you sent.

It returns:

```json
{
  "decisionId": "…",
  "answer": "positive",
  "confidence": 0.71,
  "probabilities": { "positive": 0.86, "negative": 0.09, "neutral": 0.05 },
  "failedOpen": false,
  "truncated": false
}
```

When the model gave no usable answer, the view has `failedOpen: true` and no `answer`,
`confidence` or `probabilities`.

How it runs:

- **Advisory, shadow only.** No rules and no action; nothing is enforced.
- **Logged as `@classify`**, with harness `mcp` (or `cli` from the CLI), and excluded from stats,
  savings, calibration and precedent. The log keeps the hash, the answers by option id and
  redaction counts, never the text. A failure is stored as a fixed code: `timeout`,
  `engine_error` or `no_answer`.
- **The default model only**, never a policy's own model.
- **Never cached or shared**: each call asks the model, even when a saved policy asks the same
  question about the same text.
- **Low priority**: other decisions go first, and a `high`-priority one (a hook waiting) that
  arrives at a full queue can evict a waiting classification.
- **Paced by the engine**: no rate limit. Classifications in flight are capped at the engine's
  slots plus 3 waiting (4 on a one-slot engine), and a call is refused up front when the
  engine's measured service time says it would wait longer than its `budgetMs` (default: the
  gateway's `decisionTimeoutMs`).

Refused or failed: the gateway refuses a call outright when it can't take it now, and answers
with a failed-open view when it tried and the model did not answer.

| Case | Over HTTP | Over MCP | Logged |
| --- | --- | --- | --- |
| In-flight cap or estimated wait over budget | 503 | tool error | no |
| Engine held, queue full, evicted, engine 503 or switching | 503 | tool error | no |
| Caller cancelled (see [Cancelling](#cancelling)) | connection closed | cancelled | no |
| Gateway deadline (`decisionTimeoutMs`) | 200, `failedOpen` | view | `timeout` |
| Engine error or not ready | 200, `failedOpen` | view | `engine_error` |
| Answer outside the options | 200, `failedOpen` | view | `no_answer` |

The stdio server and `local-decider classify` turn a refusal into a fixed message, never the
gateway's body:

| Status | Message |
| --- | --- |
| 400 | the gateway refused the request as invalid; run local-decider classify --help for the limits |
| 401 | gateway refused: LOCAL_DECIDER_TOKEN missing or wrong |
| 403 | classify is off for MCP; set mcp.classify: true in config.yaml and restart the MCP server |
| 404 | the gateway predates classify; update the gateway |
| 503 | the decider is busy; retry later |

The CLI checks the limits itself before it calls the gateway, so its own usage errors name the
field.

#### Deadlines

The stdio server and `local-decider classify` wait the local `decisionTimeoutMs` plus 5 s for a
classification, so the gateway's own deadline normally comes back first as a failed-open view.
If the gateway's `decisionTimeoutMs` is more than 5 s longer than the client's (a remote gateway,
or a different `config.yaml`), the client may stop first and report the gateway as unreachable.

#### Cancelling

A cancelled classification stops its model call, frees its place and writes no log row. How to
cancel depends on the transport:

- **stdio** (`local-decider mcp`): send `notifications/cancelled` for the call. The stdio server
  aborts its request to the gateway, which closes the connection.
- **The gateway's `/mcp` endpoint**: close the HTTP request that carries the call. The endpoint is
  stateless (each request gets its own server and no session), so a `notifications/cancelled` sent
  in a later request is accepted and changes nothing.
- **`POST /v1/classify`**: close the request.

This holds for `classify` only. A `decide` call runs a saved policy in shadow mode, and a shadow
decision outlives its caller: cancelling it may still let the model answer and the decision be
logged.

#### Over HTTP

`POST /v1/classify` takes the same arguments plus `harness`, `mcp` (the default) or `cli`, and
returns the same view. It needs the bearer token when the gateway has one, and no control token.
With `harness: "mcp"` it answers 403 while `mcp.classify` is off: that keeps the switch in force
for clients the stdio proxy and plugins confine to MCP. `harness: "cli"` is always allowed. An
authorised HTTP caller can already ask the model anything through `/v1/systemone`, so this adds
nothing there. A bad request is 400 with the parser's message, and a body over 256 KiB is 413.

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
  checks that gate its own tool calls. The same holds for a policy whose selected variant has
  `mcp: false`. See `mcp` in [policies.md](policies.md).
- **Logged, not counted.** Each call is written to the decision log with harness `mcp`, which is
  why `decide` and `classify` are not marked read-only. MCP and CLI decisions are excluded from
  stats, savings, calibration and precedent.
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
