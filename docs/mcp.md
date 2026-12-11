# MCP server

The gateway serves an MCP server. Any agent or client that speaks MCP can use it to ask the local
decision model a fixed-choice question. This page is for people wiring it into an agent, and for
plugin authors who want to offer it to the agents their host launches.

## Transports

| Transport | How to reach it | Notes |
| --- | --- | --- |
| stdio | `local-decider mcp` | Proxies to the running gateway. Use this in agent configs when the CLI is on `PATH`. |
| Streamable HTTP | `POST http://127.0.0.1:8765/mcp` | Stateless; a fresh server per request. Served by the gateway itself. |
| stdio, isolated | `local-decider mcp --isolated` | Runs its own in-process gateway with one local model; no listener. See [Isolated mode](#isolated-mode). |

Both shared transports expose the same two tools, plus [`classify`](#classify) when you turn it
on. An isolated session adds [`models`](#models) and [`select_model`](#select_model).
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

### `models`

Only in an [isolated session](#isolated-mode). Read-only, no arguments. It returns the session's
active model and the catalogue models it may switch to, recommended first:

```json
{
  "active": {
    "engine": "llama-vulkan",
    "model": "d3-lite-q8_0",
    "device": null,
    "state": "stopped"
  },
  "models": [
    {
      "engine": "llama-vulkan",
      "model": "d3-mini-q4_k_m",
      "label": "D3 Mini Q4_K_M",
      "memoryGb": 5,
      "recommended": true
    }
  ]
}
```

`state` is the engine's state: `stopped`, `starting`, `ready` or `failed`. A model loads on the
first decision, so a fresh session reads `stopped`. A model is listed when its engine is
`strands-decider` or `llama-vulkan` and available on this platform, it is installed (see
[Which models](#which-models)), and it fits the session's [memory budget](#memory). `memoryGb`
is the larger of its RAM and GPU memory need. The list is not hardware-probed: a listed CUDA or
Vulkan model can still fail to load on a machine without that device. A failure gives the tool error
`could not list the models`.

### `select_model`

Only in an isolated session. Switches the session's model. Arguments:

- `engine`: `strands-decider` or `llama-vulkan`;
- `model`: a model id from `models`;
- `device`: `strands-decider` only, one of `auto`, `cpu`, `mlx`, `mps`, `cuda`; default `auto`.

It returns the new selection:

```json
{ "selected": { "engine": "llama-vulkan", "model": "d3-mini-q4_k_m", "device": null }, "state": "selected" }
```

- **When it takes effect.** The old model stops and the new one loads on the next decision.
  Decisions already running finish on the old model; decisions that arrive during the switch may
  fail open.
- **Rate.** One switch at a time, and at most one successful switch every 5 seconds.
- **Scope.** Only this session changes. The shared gateway, its `config.yaml` and other sessions
  are untouched, and nothing is saved: the next session starts from its flags again.

A refused switch is a tool error and leaves the model as it was. The error text is one of a fixed
set, never engine output or a path:

| Error | Why |
| --- | --- |
| `unknown engine`, `<engine> is not available in isolated mode` | The engine is not `strands-decider` or `llama-vulkan` |
| `unknown model`, `unknown <engine> model` | The id is malformed or not in that engine's catalogue |
| `device not supported` | A device with `llama-vulkan`, or a device the model cannot use |
| `this model cannot run on mlx` | `mlx` with a transformers (v2) Strands model |
| `<engine> is not available` | The engine is not supported or not installed on this machine |
| `<engine> is attached to a server; isolated mode runs its own` | The engine's config names a server `url` |
| `memory need unknown` | The catalogue has no size for the model |
| `needs ~N GB; isolated mode allows ~M GB` | The model does not fit the [memory budget](#memory) |
| `not downloaded or not verified` | The model is not installed, or a Strands model has no pinned revision |
| `a model switch is already running` | Another `select_model` call has not finished |
| `switched less than 5 s ago; retry later` | The cooldown |
| `shutting down` | The session is stopping |
| `could not switch the model` | Anything else |

Before the session has finished starting, `models` and `select_model` wait for it; if it fails to
start, every tool answers `the isolated session did not start`.

## Isolated mode

`local-decider mcp --isolated` gives one agent session a different decision model without
writing any config or touching the shared gateway. It runs a gateway core inside the MCP process,
with no TCP port, socket, tokens, pidfile or launch lock, and stops it when the client goes
away. It does not need a running gateway. Linux and macOS only.

```text
local-decider mcp --isolated [--classify] [--engine E --model M [--device D]]
```

| Flag | Meaning |
| --- | --- |
| `--model M` | Start with catalogue model `M`. Without `--engine`, the engine is the one that has `M` in its catalogue |
| `--engine E` | `strands-decider` or `llama-vulkan`; needs `--model` |
| `--device D` | `strands-decider` only: `auto` (default), `cpu`, `mlx`, `mps` or `cuda`; needs `--model` |
| `--classify` | Offer [`classify`](#classify) in this session even when `mcp.classify` is off |

Without `--model`, the session starts with the shared gateway's default model, when that is a
manual `strands-decider` or `llama-vulkan` selection. Otherwise (automatic selection, another
engine) it exits with `the shared default model cannot run in isolated mode; pass --engine and
--model`. Usage errors exit 2 and other startup failures 1, with one line on stderr; stdout
carries only MCP frames. A starting model that is refused exits 1 with the `select_model` error
text, such as `unknown llama-vulkan model` for an id the catalogue lacks or `not downloaded or
not verified`; if the client has already closed stdin by then, the session stops cleanly with 0.

The session offers `policies`, `decide`, `models` and `select_model`, plus `classify` when
`mcp.classify` or `--classify` is on. Every policy answers with the session's one model: per-policy
models from `config.yaml` are dropped. Decisions are advisory as on the shared server, and hooks
never reach the session.

### Which models

- **Engines:** `strands-decider` and `llama-vulkan` only. `llama-vulkan` runs on Linux x86_64
  only. FastFlowLM, `openai-compatible`, `lmstudio`, `systemone-remote` and engines attached to a
  server `url` are refused.
- **Catalogue models only**, installed through the shared gateway first (`local-decider engine
  install`, or `engine use` on the shared gateway). A GGUF must match its pinned SHA-256 record. A
  Strands model needs a pinned revision and a non-empty Hugging Face snapshot at it. Strands
  snapshots are checked for presence, not hash-verified: an incomplete snapshot fails the load,
  and decisions fail open. Only the model's own snapshot is pinned: the upstream loader can still
  resolve a dependency (such as a base model) through the cache's default revision, and if the
  pinned snapshot disappears between admission and launch, the server loads the model by its repo
  ID from whatever the cache holds.
- **One model at a time**, loaded on the first decision and unloaded after the shared
  `idleUnloadMinutes`, at most 5 idle minutes. The engine options from `config.yaml`
  (the `engine` block and `engines.<id>`, such as the llama binary or Vulkan device) carry over,
  for whichever engine the session switches to, without a server `url` or `tokenEnv`.

### Memory

Admission uses an estimate from the catalogue: a session may load a model needing at most
`min(40% of RAM, 80% of RAM minus the shared gateway's models)`. The shared gateway's models are
counted from its config, not from what is loaded: its default model and every per-policy model at
their catalogue size, 40% of RAM for automatic selection, a model of unknown size or a local
engine attached to a server, and nothing for remote engines. A model of unknown size is refused.
Other isolated sessions are not counted.

### What it writes

Nothing outside a private state directory, created with mode 0700 as
`$XDG_RUNTIME_DIR/local-decider/isolated-XXXXXX` when `XDG_RUNTIME_DIR` is an absolute path, else
`~/.local/share/local-decider/isolated/isolated-XXXXXX` (under `LOCAL_DECIDER_HOME` when set). A
parent `local-decider` or `isolated` directory that is a symlink, is not yours, or is group- or
world-writable is not used. If neither can be created, the session exits 1 with `isolated mode
needs a private state directory; none could be created`. The session's config, decision log and
engine logs live there, so its decisions never reach the shared decision log or `local-decider
stats`. The directory is removed on a clean stop (see [Stopping](#stopping)).

Shared settings, policies, venvs, engines and models (`~/.local/share/local-decider/models/gguf`)
are read only; the session installs and downloads nothing. A legacy `state.json` is not migrated.

### Environment

At startup the MCP process reduces its own environment, which its engine inherits:

- only the engine allow-list (path, locale, Python, Hugging Face, accelerator and linker
  variables) and `MISE_DATA_DIR` are kept;
- `LOCAL_DECIDER_TOKEN`, `LM_API_TOKEN`, every `tokenEnv` named in `config.yaml`, `HF_TOKEN`,
  `HUGGING_FACE_HUB_TOKEN` and the proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`,
  `NO_PROXY` and their lowercase forms) are removed, as is any kept name containing `TOKEN`,
  `KEY`, `SECRET`, `PASSWORD` or `CREDENTIAL` (such as `NVIDIA_API_KEY`), and llama-server's
  `LLAMA_ARG_*` settings;
- `HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1` are set, so Strands loads only what is already
  in the Hugging Face cache (`HF_HOME` and `HF_HUB_CACHE` are kept) and never downloads.

### Stopping

The session stops when the client closes stdin, ends the connection or exits, and on SIGINT,
SIGTERM or SIGHUP. Running calls are aborted and the engine is stopped within 1.5 s; any engine
process group still running then is killed with SIGKILL, the decision log is flushed and the state
directory removed.

### Adding it to an agent

Claude Code, a session-only Strands model on CPU:

```fish
claude mcp add local-decider-cpu -- local-decider mcp --isolated --engine strands-decider --model StrandsAgents/strands-decider-2B-hobson-v21 --device cpu
```

Codex, in `~/.codex/config.toml`, a small GGUF on the GPU:

```toml
[mcp_servers.local-decider-lite]
command = "local-decider"
args = ["mcp", "--isolated", "--engine", "llama-vulkan", "--model", "d3-lite-q8_0"]
```

Any client with a JSON MCP config:

```json
{ "mcpServers": { "local-decider-lite": { "command": "local-decider", "args": ["mcp", "--isolated", "--model", "d3-lite-q8_0"] } } }
```

The agent can then call `models` and `select_model` to change its own session's model.

### Why the shared server has no model tools

`models` and `select_model` exist only in isolated stdio sessions, never on `local-decider mcp`
without `--isolated`, `POST /mcp` or a plugin's server. The shared gateway's model gates hook
decisions for every harness, so an agent must not be able to change it, or swap the model that
judges its own tool calls. An isolated session's model answers only that session's advisory
`decide` and `classify` calls. It is chosen from local, verified catalogue models, its
switches never write `config.yaml`, and benchmarks, config reloads and selection changes are
refused inside it.

### Limits

- Each session loads its own copy of its model; two sessions with the same model use twice the
  memory.
- No memory accounting across sessions: several isolated sessions can together overflow the
  machine.
- No hardware probe at admission: a model whose GPU is missing fails to load, and decisions fail
  open.
- A hard kill (SIGKILL, OOM, a crash) of the MCP process leaves its engine running and its state
  directory in place. Kill the engine by hand and delete the stale `isolated-*` directory.
- The engine port is chosen and released before the engine binds it, so another local process
  could take it in between. Isolated answers are advisory, so this can mislead a session but never
  gate a tool call.
- No FastFlowLM, remote, attached or per-policy models.
- Not on Windows: it exits 2 with `isolated mode is not supported on Windows`.

### Another HTTP gateway

`gateway run --isolated` does not exist. For a second gateway with its own model over HTTP, run
one with its own data and config directories and port:

```sh
mkdir -p ~/ld-second/config
cp ~/.config/local-decider/config.yaml ~/ld-second/config/
LOCAL_DECIDER_HOME=~/ld-second/data LOCAL_DECIDER_CONFIG_DIR=~/ld-second/config \
  local-decider gateway run --port 8766
```

Point clients at it with `LOCAL_DECIDER_URL=http://127.0.0.1:8766`, or the MCP endpoint
`http://127.0.0.1:8766/mcp`. It has its own venvs, engines and GGUF files, so install its engine
and model there; Strands weights come from the shared Hugging Face cache. Its memory is not
counted against the first gateway's.

### Several models at once

The shared gateway already runs several models: its default model plus up to 3 per-policy models
([models.md](models.md#6-switching-the-model-for-one-decision)), within 80% of RAM. Beyond that,
more models means more isolated sessions, one model each, with no shared memory accounting
between them.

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
