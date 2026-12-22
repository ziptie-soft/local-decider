# Architecture

local-decider puts a small local decision model in front of routine, fixed-choice decisions in
coding-agent harnesses. This page shows the pieces and how one decision flows through them. The
reasons behind each choice are in the architecture decision records (ADRs), which are kept locally
and not in git.

## Components

```mermaid
flowchart LR
  subgraph Harnesses
    PA["Paseo daemon + local-decider plugin"]
    CC["Claude Code + hooks"]
    CX["Codex + hooks"]
    PI["pi + extension"]
    MC["MCP clients"]
    CLI["local-decider CLI"]
  end
  subgraph Gateway["Gateway (Node, 127.0.0.1:8765)"]
    HTTP["HTTP routes + MCP server"]
    DEC["Decider: redact, state, cache, rules, precedent"]
    POL["Policies (YAML) + config.yaml (live reload)"]
    Q["Engine queue (by priority, one slot per engine request)"]
    LOG[("SQLite decision store")]
    ST["Stats: agreement, calibration, savings"]
  end
  subgraph Engines
    SD["strands-decider serve (uv venv)"]
    FL["FastFlowLM flm serve (NPU)"]
    RM["Any /v1/systemone server"]
  end
  PA --> HTTP
  CC --> HTTP
  CX --> HTTP
  PI --> HTTP
  MC --> HTTP
  CLI --> HTTP
  HTTP --> DEC
  POL --> DEC
  DEC --> Q
  Q --> SD
  Q --> FL
  Q --> RM
  DEC --> LOG
  LOG --> ST
```

| Piece | Path | What it does |
|---|---|---|
| Core | `packages/core` | `/v1/systemone` types and answer normalisation, policy schema and rules, redaction, truncation, gateway client |
| Gateway | `packages/gateway` | HTTP service, engine supervisor, decider, SQLite decision store, stats, MCP server, `local-decider` CLI, service units |
| Hooks | `packages/hooks` → `plugins/local-decider/dist/local-decider-hook.mjs`, `hooks/local-decider-auto-mode.mjs` (built at release, published as `@ziptie-soft/local-decider-agent-plugin`) | One zero-dependency hook runner for Claude Code and Codex, with the deterministic guard, and the Claude Code auto-mode mod |
| pi extension | `packages/pi-plugin` | `tool_call` gate and a `local-decider` decision-model provider for pi; a thin client of the gateway |
| Paseo plugin | `packages/paseo-plugin` | Hooks, decision rows, settings and status screens; never runs a model in-process |
| Policies | `policies/` | Default policies and eval fixtures |

**Isolated sessions.** `local-decider mcp --isolated` runs the gateway core (decider, policies,
engine control and decision store) inside the MCP process, with no HTTP listener, socket, tokens
or pidfile, and one `strands-decider` or `llama-vulkan` model that the agent can switch with the
`models` and `select_model` tools. Its config and decision store live in a private state directory
under `$XDG_RUNTIME_DIR/local-decider/` or `<data>/isolated/`, removed on stop. It reads the
shared `config.yaml`, policies, venvs, engines and GGUF files (`<data>/models/gguf`) and writes
none of them; the shared gateway never sees it. See [mcp.md](mcp.md#isolated-mode).

### Repository layout

| Path | What it is |
|---|---|
| [`packages/core`](../packages/core) | `@ziptie-soft/local-decider-core`: `/v1/systemone` types, policy schema and rules, redaction, truncation, gateway client |
| [`packages/gateway`](../packages/gateway) | `@ziptie-soft/local-decider`: the local HTTP service, engine adapters, MCP server and CLI |
| [`packages/hooks`](../packages/hooks) | The Claude Code and Codex hook runner, bundled into `plugins/local-decider/dist/local-decider-hook.mjs` at release and published to npm |
| [`packages/paseo-plugin`](../packages/paseo-plugin) | `@ziptie-soft/paseo-plugin-local-decider`: the Paseo plugin, with settings, chat rows and sidebar status |
| [`packages/pi-plugin`](../packages/pi-plugin) | `@ziptie-soft/pi-local-decider`: the pi extension |
| [`packages/orca-plugin`](../packages/orca-plugin) | The Orca plugin: refuses risky Claude Code tool calls in Orca terminals with the guard and `command-risk` |
| [`packages/launcher`](../packages/launcher) | Finds, installs and starts the gateway for the plugins |
| [`plugins/local-decider`](../plugins/local-decider) | One plugin directory for both Claude Code and Codex (both manifests) |
| [`policies/`](../policies) | Default policies: `turn-outcome`, `permission`, `routing` (plus two variants), `command-risk` (plus `command-risk-binary`); fixtures in `policies/fixtures/` |
| [`schemas/`](../schemas) | JSON Schemas for `config.yaml` and policy files |
| [`docs/`](.) | Architecture, install, policies, security, benchmarks and the other guides |

## One decision

```mermaid
sequenceDiagram
  participant H as Harness
  participant A as Hook or plugin
  participant G as Gateway
  participant E as Engine
  participant L as SQLite store
  H->>A: event (tool call, permission, turn end, new agent)
  opt Claude Code or Codex PreToolUse
    A->>A: deterministic guard, deny on a hit
  end
  A->>G: POST /v1/decide/:policy
  G->>G: policy and mode, off returns abstain
  G->>G: redact secrets, build state within maxTokens
  G->>G: facts from the redacted input, precedent key from the redacted subject
  G->>E: state + questions (queued, cached by input hash)
  E-->>G: probabilities per option
  G->>G: first matching rule, else policy default
  G->>L: append decision record (hashes, answers, action)
  G-->>A: action, answers, enforced
  alt enforced and supported for this event
    A->>H: allow, ask, deny, route or highlight
  else shadow, error, timeout or gateway down
    A->>H: no output, harness default
  end
```

Step by step:

1. **Policy and mode.** The gateway looks up the policy and its effective mode (`config.yaml`
   beats the YAML file). A selected variant answers with its own questions and rules. `off`
   returns `abstain` without calling an engine.
2. **Redact and shape.** Every input string is redacted (`core/redact.ts`). The state sections
   are rendered in policy order, objects as key-sorted JSON, and trimmed to `state.maxTokens`
   at 3 characters per token (`core/truncate.ts`). A cut section carries a `…[N chars
   truncated]…` marker and dropped leading sections leave `[N sections omitted]`.
3. **Engine.** Answers are cached for the policy's `cache.ttlSeconds` under a `cache:v1` key of
   the input hash, engine id and model, so a switched engine never reads the old one's answers;
   the least recently used entry is evicted at the size cap. Otherwise the
   request joins the engine queue: one request at a time (as many as the engine's
   `maxConcurrency` for `strands-decider`), `high` priority policies first; shadow decisions run
   at `low`. At most 8 decisions wait or run (7 waiting places beyond the slots); `normal` ones
   are refused from 6, and a `high` one arriving at the maximum evicts the oldest waiting `low`
   one. While a managed engine loads,
   `normal` and `low` decisions are refused once 6/8 are waiting (counting the load); `high` ones
   are not. A caller that gives up leaves the queue at once; a managed engine loads before its
   request takes the queue; a job that ignores its deadline loses the engine 1 s later. A full
   queue, an engine error or the deadline (`decisionTimeoutMs`, 30 s) returns an `error` with the
   policy default and `enforced: false`.

   **One engine answer per tool call.** A decide request with `call.id` shares its engine answer
   with every other request for the same `(call.id, policy)` for the call store's lifetime (10
   minutes, 2000 entries): it joins the running engine call or reuses the finished answers
   (`cached: true`), even when the two clients build different states (the Orca plugin and the
   Claude Code hooks on one tool call). Rules, the truncation guard, mode and `enforced` are still
   evaluated per request. The reused request is logged with `sharedCall: true` and stats skip it,
   so the tool call counts once.

   **One engine answer per agent turn.** A request with `turn.key` and no `call` (for Orca, a hash
   of the pane key; the Claude Code and Codex `Stop` hook and the Orca plugin both send it, the
   plugin after a 1.5 s wait) shares its engine answer under `(turn.key, policy)` with a request
   from a *different* harness: joining a running call or reusing a finished answer for 20 s, once per
   harness, so the hooks' next turn on the pane never reuses their own previous answer. The
   reused request is logged like a shared call.

   **`budgetMs` admission.** A `POST /v1/decide/:policy` body may carry `budgetMs`, the time the
   caller will wait in milliseconds. The gateway estimates the queue wait as the full waves of
   jobs ahead (`depth / slots`, rounded down) times the rolling mean engine call time (the last 50
   calls, queue wait excluded). When that exceeds `budgetMs` it answers at once, without queuing,
   with `error: "engine busy (503)"`, the policy default and `enforced: false`: the shape of an
   engine 503. A free slot or a cold average always admits, a cache hit or a join of a running
   identical call skips the check, and shadow decisions are never refused. The hooks, the Claude
   Code mod and the Paseo plugin send their timeout minus 500 ms
   (`LOCAL_DECIDER_TIMEOUT_MS`, default 1500 ms); a timeout of 500 ms or less sends none. Busy
   answers count under `busy` in `/v1/stats` (also part of `errors`) and never enter calibration
   or agreement. A busy engine is not an engine failure.
   **Facts.** A policy with a `facts` section gets a short description of the call, derived by
   the gateway from the redacted input with fixed templates and no I/O. Values from the input are
   sanitised tokens and the text is capped at 800 characters; a client-sent `facts` value is
   always overwritten ([policies.md](policies.md#facts)).
4. **Rules.** The first matching rule wins. A precedent rule also needs enough recent allows of
   the exact subject and no veto ([policies.md](policies.md#precedent)).
5. **Log and answer.** `enforced = mode is act and no error`. A shadow decision keeps running
   after the caller gives up, so it is still logged.

Adapters change behaviour only when `enforced` is true, and only in ways their event allows:

| Adapter | Event → policy | What an enforced action can do |
|---|---|---|
| Paseo | `agent.turn.after` → `turn-outcome` | Highlight `notify` in the chat row; never sends a prompt |
| Paseo | `agent.permission.before` → `permission` | Auto-allow a tool request; never denies |
| Paseo | `agent.create.before` → `routing` | Switch provider, model, mode and thinking, or start from a profile (2 s client timeout, `DEFAULT_TIMEOUT_MS` in `paseo-plugin/shared/gateway.ts`) |
| Claude Code | `PreToolUse` → guard, write guard (incl. Bash redirects), then `command-risk` | `deny` or `ask`; in auto mode `ask` prints nothing |
| Claude Code, auto mode | mod `tool.check` → `permission` (scope `claude-auto`) | `allow` of a plain ask, in `act` only |
| Codex | `PreToolUse` → guard, write guard (incl. `apply_patch`, redirects), then `command-risk` | `deny` only |
| pi | `tool_call` → guard, then `command-risk` (`guard` mode) or `permission` (`approve` mode) | `deny` blocks; `ask` shows a dialog; in `approve`, an enforced allow of a shell or edit call runs without one and any other outcome, including gateway failure, asks |
| Claude Code, Codex | `PermissionRequest` → `permission` | `allow` only; abstains for outside-cwd, protected or risky targets |
| Claude Code, Codex | `UserPromptSubmit` → `routing` | Add a hint that names the mapped model |
| Claude Code, Codex | `Stop` → `turn-outcome` | Nothing: logged only, since Stop output would continue the turn |
| Claude Code | `PostToolUse` on `Agent`/`Task` (argv event `SubagentResult`) → `turn-outcome` | In `act` mode, tell the parent when the subagent looks `stuck` or `needs_input`; notify only |

In Claude Code auto mode the plugin's mod
(`plugins/local-decider/hooks/local-decider-auto-mode.mjs`, built from `packages/hooks/src/mod/`)
asks `permission` before the server-side classifier does:

```mermaid
sequenceDiagram
  participant C as Claude Code
  participant K as PreToolUse hook
  participant M as Mod tool.check
  participant G as Gateway
  participant X as Classifier
  C->>K: Bash call, tool_use_id, auto mode
  K->>G: command-risk with the call id and mode
  C->>M: tool.check
  M->>C: next(e), a plain ask comes back
  M->>G: GET /v1/calls/:id, then POST /v1/decide/permission (scope claude-auto)
  alt scope in act, allow enforced, path and command checks pass
    M-->>C: allow, no classifier
  else shadow, ask, timeout or error
    M-->>C: the ask, so the classifier decides
    C->>X: classify
  end
```

It records the classifier's verdict as an outcome (`source: classifier`) for
`local-decider stats --scope claude-auto`. Details and limits: ADR-0007.

The Paseo plugin needs both the gateway mode and its own setting at `act`. Inside Paseo, Claude
Code and Codex agents also load the hooks. The Paseo plugin sets
`LOCAL_DECIDER_HOST_POLICIES=turn-outcome,permission,routing` on agents it opens, so the hooks
skip those and run only the guard and `command-risk`.
Before it auto-allows, the plugin runs the same deterministic path and command check as the
hooks (vendored from core); a flagged call stays pending for the user, and it never denies.

The hook reads stdin in tiers: up to 4 MiB it runs the guard and the gateway; up to 32 MiB it
parses the payload and runs only the deterministic guard (no gateway call); beyond that it stops
reading and a `PreToolUse` asks (Claude) or is denied (Codex). Other events fail open. A shell
command over 1 MiB asks or denies the same way. `LOCAL_DECIDER_GUARD=off` restores fail-open.

## Outcomes, usage and stats

```mermaid
flowchart LR
  D["Decision record"] --> LOG[("Decision log")]
  U["Your Accept or Decline on a Paseo prompt (decline is neutral)"] -->|"POST /v1/outcomes, source user"| LOG
  P["Parent agent's answer to a child"] -->|"source supervised"| LOG
  L["Label chips on Paseo permission rows"] -->|"unsafe, source user"| LOG
  F["Right answer? buttons on Paseo rows"] -->|"source user"| LOG
  T["Token usage of agents a Paseo routing decision created"] -->|"POST /v1/usage"| LOG
  LOG --> S["local-decider stats"]
  S --> A["Agreement, Brier, reliability buckets"]
  S --> C["Calibration hints (advisory)"]
  S --> SV["Savings: potential (shadow), realized (act)"]
  LOG -->|"rebuilt at start and when precedent settings change"| PR["Precedent store"]
  PR --> R["Precedent rule in the next decision"]
```

- **Records.** `decision` records hold the input hash, canonical precedent key, answers, action,
  model and latency. `outcome` and `usage` records join them by `decisionId`. Only token-verified
  `user` and `supervised` outcomes add allow evidence or feed calibration; configured unverified
  veto sources can only add a veto. Agreement and reliability stats use verified outcomes only,
  and `decline` and `interrupted` are not labels of the model's answer. Unverified outcomes and
  usage are counted apart as `unverified: {outcomes, usage}` in `/v1/stats`; only the auto-mode
  classifier comparison reads unverified `classifier` reports. Corrections (a
  neutral outcome upgraded to `unsafe`) are appended outcome rows. No state text is
  logged. They live in a SQLite database at `~/.local/share/local-decider/decider.db`, pruned
  after `logs.retainDays` (default 365; range 90–3650 days). Prune also drops outcome and usage
  rows whose decision is gone, and unverified rows older than 30 days. Usage rows from before
  the report-token gate stay verified. It is hash-only, uses WAL for
  concurrent reads, stores hashes and structured decision metadata rather than state text, and
  has no encryption at rest. `local-decider logs backup <file>` uses
  `VACUUM INTO`; `local-decider logs export [--since YYYY-MM-DD] <dir>` writes JSONL portability
  files. JSONL is not a live storage backend. Schema changes use `PRAGMA user_version` migrations.
  Schema 6 adds the explain columns (matched rule index, precedent tally, redaction label counts,
  tool) and a call-id index; rows from before it read as "not recorded".
  - *Batched writes.* `append` binds the record and queues it. One `BEGIN IMMEDIATE` transaction
    writes the queue 25 ms after the first enqueue (256 records flush at once), in order, so an
    outcome always follows its decision. Reads, `prune`, `backup` and `close` flush first, and
    `findDecision` sees queued decisions. A failed write is rolled back and retried with backoff
    up to 5 s, logged at most once a minute; beyond 10 000 queued records the newest are dropped
    and counted. A row that violates a constraint is skipped. Loss window: up to 25 ms of
    records on SIGKILL, OOM or power loss; a normal or `process.exit` shutdown flushes.
  - *Shutdown and lock.* SIGINT and SIGTERM call `gateway.close()`; a failure is logged and exits
    1, and an unref'd 10 s timer exits regardless, so the `exit` hooks (log flush, engine
    reaper) always run. The pid lock file holds the pid and the process start token
    (`/proc/<pid>/stat` starttime on Linux, `ps -o lstart=` on macOS); a lock whose pid is alive
    but whose start token differs is a recycled pid and is taken over. Elsewhere, and for older
    locks without a token, pid liveness decides. The HTTP server's header and request timeouts
    are the decision deadline plus 30 s.
  - *Chunked prune.* `prune` deletes at most 2 000 rows per transaction and yields to the event
    loop between steps, so queued appends flush meanwhile. Children go before their decisions;
    orphans and aged unverified rows are swept in one cursor pass. Freed pages are returned with
    chunked `incremental_vacuum`; a vacuum failure is logged and the prune still reports its
    count. Startup prune runs in the background after the server listens. A failed one-time
    `VACUUM` of a legacy file is logged and the gateway starts without space reclaim.
  - *Bad rows.* A decision whose `answers` cannot be parsed is skipped with its outcomes and
    usage, logged once per read (`skipped N unreadable rows`); `findDecision` returns nothing.
  - *Migration backup.* Before a schema change on an existing database, the writer takes a
    `VACUUM INTO` copy beside it (`decider.db.pre-v<N>-<timestamp>.bak`, mode 0600) and keeps
    the newest three. If the backup fails it logs a warning with the reason and migrates
    anyway: each migration step and its version bump is one transaction, so a failed step
    rolls back.
  - *Version checks.* A writer or read-only open of a newer schema fails with a message naming
    the file and the remedy (upgrade or restore a backup). A read-only open of an older schema
    fails with "start the gateway once to migrate", since readers never migrate.
  - *Timing.* Decision rows record `queueMs` (admission to engine slot, including any model load
    wait) and `engineMs`; cached answers omit both. Stats stream the window through
    `iterateRecent`, filtering probes and scope in SQL. `power` stays empty until there is a
    power-data source.
  - *Shared calls.* `sharedCall` (schema v8) marks a row that reused another client's engine
    answer for the same tool call; stats skip it in decision counts and savings.
- **Statistics.** `GET /v1/stats?days=N` and `local-decider stats --days N` use a 30-day default;
  `N` must be from 1 through `logs.retainDays`. `GET /v1/stats?hours=N` (1–168) is a rolling window
  that wins over `days`. The gateway computes statistics in a worker
  thread using its own read-only SQLite connection. A 30-second timeout returns HTTP 503.
- **Precedent.** Startup rebuilds only the largest `precedent.maxAgeDays` window configured by
  the policies. A workspace is required for precedent; requests without one do not use it. The
  gateway stores one canonical key from the `v2` format tag, policy, lexically
  normalised cwd and canonical subject. The tag stays `v2` so learned precedent survives; it
  cannot alias the `cache:v1` decision cache key. Existing precedent hashes are discarded
  because they cannot be converted. A
  policy's `vetoSources` may allow unverified classifier, harness or heuristic denials to veto,
  while those sources can never add allow evidence. A policy reload skips rebuilding when
  precedent settings are unchanged.
- **Who reports.** Paseo reports user outcomes and usage. The Claude Code auto-mode mod reports
  classifier denials as unverified vetoes; plain Claude Code and Codex hooks cannot see the
  user's answer.
- **Calibration hints.** For probability-based allow rules, `stats` may suggest a lower threshold
  when at least 100 escalated, labelled decisions meet it and the Wilson 95% upper bound on the
  deny rate is at most 2%. It never changes the config. The sample is biased: it holds only
  escalated (`ask`) decisions, so it over-represents borderline cases and has no auto-allowed or
  logged ones. Check a threshold change against the fixture eval
  ([policies.md](policies.md#fixtures-and-the-ci-gate)).
- **Explain and review.** `local-decider explain <id>` and `GET /v1/decisions/:id` (or
  `?call=<callId>`, `?view=agent` for the projection an agent may see) rebuild a decision's rule,
  margin, precedent and usage from the log and the policy in force; a rule hash says whether the
  policy changed since. `local-decider review` classifies the window's disagreements, and
  `GET /v1/review?days=N&limit=N` (control token, at most 30 days) returns the same result as JSON
  for the Paseo daily review. All are hash-only, and the CLI opens the store read-only.
- **Calibration report.** `local-decider calibrate [--json]` fits a temperature per policy,
  engine and model from verified outcomes and stored probabilities. It reports Brier and ECE
  before and after, plus allow-threshold suggestions when data is sufficient. It writes no config.
- **Savings.** A routing request may carry `models: {requested, routes, profiles}`. The gateway
  fills missing routes from `config.yaml` presets and resolves a `profile` preset through
  `profiles`. With verified usage reported, stats sum the tokens of tasks routed to another model,
  priced when `pricing` is set. Shadow savings are an upper bound. The Paseo plugin keeps its
  agent-to-decision links in memory, so reports stop for agents created before a daemon or plugin
  restart and savings undercount.
- **Prompt time.** For allow policies, stats show prompts you answered that the policy would have
  allowed, and how long they waited (capped at 10 minutes each).

## Engines

| Engine | What it runs |
|---|---|
| `strands-decider` | Spawns `strands-decider serve <model> --device cpu\|mlx\|mps\|cuda` from the managed uv venv, or attaches to `engine.url` |
| `fastflowlm` | Spawns `flm serve --decision <model>` on the AMD XDNA NPU (Linux), or attaches to `engine.url` |
| `llama-vulkan` | Spawns a user-installed Vulkan-enabled `llama-server` on loopback for native `/v1/systemone` d3 decisions |
| `systemone-remote` | Any `/v1/systemone` server at `engine.url`, with an optional bearer token from `tokenEnv` |
| `openai-compatible` | Scores one option token from an OpenAI-style server's logprobs (LM Studio, Ollama, llama-server, `mlx_lm.server`); uncalibrated |

Each engine is one descriptor in a registry; see [engines.md](engines.md) for the engine table,
how to add an engine or a model, and the macOS notes
(ADR-0008).

- **Supervision.** A spawned engine runs on a free loopback port and logs filtered stdout/stderr
  to `logs/engine-<id>.log`. Lines containing request `state` or `questions`, and lines over 500
  characters, are discarded. Logs over 10 MiB rotate to one `.1` file. After a crash the engine
  restarts with exponential backoff (2 s doubling to 32 s), at most 5 times; a 5-minute healthy
  run resets that budget. An engine that never becomes healthy, or exhausts the budget, is
  killed (SIGTERM, then SIGKILL after 10 s) and marked `failed`; a decision then starts it again
  at most once per 60 s, and concurrent starts share one attempt, so a crash loop never piles up
  children. Three consecutive decision timeouts trigger a `/health` probe: no answer restarts the
  engine, an answer only logs "slow". `systemone-remote` retries transport errors and HTTP
  500/502/504 twice and flips to `failed` only if `/health` is silent too;
  `openai-compatible` retries transport errors only. The gateway process logs and survives
  unhandled rejections and exits on an uncaught exception, so the service manager restarts it.
- **Lifecycle.** `lazy` (default) loads the model on the first decision and unloads it after
  `idleUnloadMinutes` (15). `eager` loads it at start. A decision that arrives while the model
  loads waits for it.
- **Limits.** Engine responses over 1 MiB are rejected while streaming.
- **Switching.** `POST /v1/engine`, `local-decider engine install` and the Paseo settings page
  switch strands-decider, FastFlowLM and openai-compatible models at runtime; the choice is saved
  as `selection`. A remote or `engine.url` engine cannot switch (409).
- **A model per decision.** A policy may have its own engine and model
  (`policies.<id>.selection`, [models.md](models.md#6-switching-the-model-for-one-decision)). Each
  distinct model runs in a **lane**: its own managed engine, queue, latency window and generation
  counter. The default model is the lane `primary`; policies with the same own model share a lane,
  and a policy whose own model equals the default's routes to `primary`. `EngineControl` owns every
  engine and the `Decider` only routes and queues.
  - *Routing.* A decision resolves its route to a lane once, and keeps that lane and its
    generation. It re-checks them before building the state, after the engine is ready and inside
    the queue callback; a lane retired or held in between fails open with `engine switching`. The
    cache key already carries the lane's engine and model, so lane changes never clear the cache.
  - *Transitions.* Every change runs one at a time: a default model change, a set, clear or hot
    reload of an own model, a mode change, and a benchmark's start and end. A pure planner
    (`policy-engines.ts`) places the policies in id order and returns the lanes to keep, start and
    retire, and a route and status for each policy. A transition retires lanes first (block, bump
    the generation, wait for the lane to go idle, drain, stop), so the old models stop before new
    ones start and peak memory stays inside the budget. A change of the default model and a
    benchmark hold all decisions. The saved selection is written when the transition starts, not
    at its end, so the file watcher cannot re-apply an older one.
  - *Caps.* At most 3 lanes (`MAX_POLICY_LANES`), one FastFlowLM model counting the default's,
    and the memory of the default model and every local lane within 80% of the machine, with
    decisions in mode `off` reserving theirs. The default model wins every conflict. The gateway
    as a whole holds at most 16 waiting decisions (`GLOBAL_QUEUE_MAX`), besides each lane's own
    queue limit.
  - *Benchmark.* A benchmark holds all decisions, the default model's included, and they fail
    open meanwhile. Every own-model lane is retired and reads unavailable ("benchmark running"), so
    each route follows its policy's `fallback` (`suspendedRoutes` in `policy-lanes.ts`). Planning
    happens once, in the transition that restores the selection, or in the user's change that
    preempted it.
  - *Failures.* Always fail open, and `modelSource` says which model answered:

    | Situation | `fallback: default` | `fallback: open` |
    |---|---|---|
    | Own model unavailable (unknown, not installed, does not fit, engine unavailable, FastFlowLM conflict, over the lane cap, policy gone) or its engine `failed` | `primary` answers, `modelSource: fallback` | policy default action, never enforced, `modelSource: unavailable`, `error: policy model unavailable: <reason>` |
    | One decision errors (timeout, 503, bad answer) | fails open, no reroute | same |
    | Refused at admission (lane over its latency budget, or the global limit) | fails open with `engine busy (503)` | same |

    `modelSource` is `default` (no own model), `policy` (the own model answered), `fallback` or
    `unavailable`. It is absent on rows logged before the feature. An own model's failures never
    reach the default model's failure counter, so automatic fallback concerns the default model
    only.
  - *Primary only.* `/v1/systemone`, `GET /models`, the pi classifier provider and the evals use
    the default model. `POST /v1/engine/unload` and `/lifecycle` apply to every lane;
    `/v1/engine/load` loads the default model.

## HTTP routes

| Route | Auth | Purpose |
|---|---|---|
| `POST /v1/decide/:policy` | Open | Run a policy on harness input |
| `POST /v1/systemone`, `POST /invocations` | Open | Pass-through to the active engine (keys sorted, secrets redacted). Same queue admission as decisions at priority `low`, so a full queue or an engine 503 answers 503; engine errors reach the health and fallback handlers. Never cached or logged |
| `POST /v1/outcomes`, `POST /v1/usage` | Report / open | Report what happened, and token usage, for a decision. Both return 404 for an unknown `decisionId`; an outcome must be `allow`, `deny`, `unsafe`, `decline`, `interrupted` or an answer label of the decision, else 400. Without the report token the rows are stored unverified and limited to 60 per minute per route (burst 30, then 429) |
| `GET /v1/decisions/:id`, `GET /v1/decisions?call=<id>` | Control | Hash-only explanation of one decision or of every decision of a tool call; `?view=agent` returns the minimal projection; 404 for unknown ids |
| `GET /v1/calls/:id` | Open | What each policy decided for a harness tool call (`call.id` of a decide request), its permission mode and the effective mode per scope; kept in memory for 10 minutes, 404 when unknown |
| `GET /v1/review?days=N&limit=N` | Control | The disagreements of `local-decider review --json` (hash-only), `days` 1 to 30 bounded by retention, `limit` 1 to 1000 (default 50) |
| `GET /health`, `GET /ping`, `GET /v1/stats?days=N` or `?hours=N` | Open | Engine state (`engineState`, `detail`; `engineError` classifies a failed start with a `hint` and fix `command`, `engineWarnings` lists setup problems, `engineUpgrade` the last engine upgrade, `engineActions` the fixes `POST /v1/engine/fix` accepts; see [engines.md](engines.md#5a1-when-the-engine-does-not-start)), p50/p95 of answered calls (`p50Ms`, `p95Ms`) and of failed ones (`errorP50Ms`, `errorP95Ms`), `queueDepth` and `counters`, all over every engine lane (the default model and each policy's own model), plus `policyEngines`, one entry per policy with its own model (`policy`, `engine`, `model`, `label`, `state`, `status`, `fallback`, `queueDepth`). `counters` are integers since gateway start (`queueFull`, `busy`, `timeouts`, `errors`, `passThroughErrors`, `logWriteFailures`, `logDropped`, `engineRestarts`, `engineHangs`; `busy` counts budget refusals and engine 503s, and a caller that hung up counts as neither a timeout nor an error). JSON only. Unknown server errors answer 502 `{"error":"engine error"}`; the redacted detail goes to the gateway log. Stats as JSON (30-day default, bounded by retention) |
| `GET /models` | Open | Model catalogue |
| `GET /v1/engines`, `POST /v1/engine`, `/v1/engine/mode`, `/v1/engine/load`, `/v1/engine/unload`, `/v1/engine/lifecycle`, `/v1/engine/upgrade`, `/v1/engine/restart`, `/v1/engine/fix`, `GET /v1/doctor` | Control | Engine status, switching and lifecycle. `upgrade` rebuilds an outdated managed strands-decider venv in the background (202 `started`/`running`, 200 `current`, 409 when the engine is not the managed venv); `restart` restarts the engine on a fresh toolchain (`engine install` calls it). `fix` applies one of the fixes `/health.engineActions` offers (409 for any other id) and `doctor` returns the `local-decider doctor` report as JSON ([engines.md](engines.md#one-click-fixes)). `GET` also lists `policies`: each policy with its own model (`id`, `selection`, `status`, `reason`, `fallback`, `engine`, `model`, `label`, `state`), and each model's `memoryGb` and `fits` are judged on the device its own engine would use |
| `POST /v1/models/download`, `/v1/models/remove`, `/v1/engines/validate`, `/v1/engines/discover`, `/v1/paths` | Control | Downloads, removing downloaded models (refused for the active model or one downloading), `flm validate`, discovery and tool paths |
| `GET /v1/policies` | Open | Policy list and variants; each entry names the `engine` and `model` that answers it, `modelSource` (`default`, `policy`, `fallback`, `unavailable`), its own `selection` (or null) and `selectionStatus` (`default`, `active`, `unavailable`, `off`) with a `selectionReason` when unavailable (open, so it names only the engine: `<engine> is not available`; `GET /v1/engines` keeps the detail) |
| `POST /v1/policies/:id/mode`, `/variant`, `/thresholds`, `/v1/policies/reload` | Control | Policy settings, written to `config.yaml` |
| `POST /v1/policies/:id/selection` | Control | Give a policy its own model: `{engine, model, device?, fallback?: "default"\|"open"}`, or `{clear: true}` for the default model. Saved to `config.yaml` as the policy's `selection`, then its lane starts or stops. 200 `{ok, policy, selection, status}`, plus `reason` when the status is not `active`; 400 for a bad body, an unknown or disallowed model or one not downloaded yet; 401 without the control token; 404 for an unknown policy; 409 when the engine or device is unavailable, the default model cannot switch, a benchmark is running, the model needs more memory than the machine allows with the other models loaded, FastFlowLM already serves another model, or three policies already have their own model. Nothing is saved on a refusal |
| `GET /v1/policies/:id/prompt`, `GET /v1/config`, `POST /v1/config/reload`, `/v1/config/engine`, `/v1/routing/presets` | Control | Authoring prompt, config view and reload, engine connection and preset mapping |
| `POST /v1/classify` | Open | One question about one text with caller-supplied options and no policy (`question`, `options`, optional `criteria` and `context`, `text`, `harness` `mcp` or `cli`). Shadow only, never cached, priority `low`, no rate limit: at most the engine's slots plus 3 in flight, refused when the measured wait exceeds `budgetMs` or the decision deadline; logged as `@classify` without the text and excluded from stats. 200 with the classify view (`failedOpen` on a gateway deadline, engine error or unusable answer, stored as `timeout`, `engine_error` or `no_answer`); 400 for an invalid request, with at most three fixed `field: message` lines; 403 for harness `mcp` while `mcp.classify` is off; 413 over 256 KiB; 503 when the decider is busy (in-flight cap, estimated wait over budget, full queue, eviction, engine 503 or switch), with no log row. See [mcp.md](mcp.md#classify) |
| `POST /mcp` | Open | MCP over streamable HTTP with `decide` and `policies` tools, plus `classify` while `mcp.classify` is on (read per call; the stdio server reads it at startup); `local-decider mcp` is the stdio form. A `mcp-protocol-version` header the SDK does not know (Codex and Claude Code send `2026-07-28`) is rewritten to the SDK's latest before the transport sees it. Policies with `mcp: false` (`permission`, `command-risk`), and policies whose selected variant has `mcp: false`, are refused (403 over HTTP) and unlisted; `policies` shows only id, description, input keys, questions and options; `decide` returns only the agent view (`decisionId`, policy, action, `enforced`, the primary answer with confidence and, in live answers only, every option's `probabilities`, `failedOpen`, `truncated`), is never enforced (capped at shadow), is not read-only (it writes the log), and its confidence is calibrated only for engines that report it. `POST /v1/decide/:policy?view=agent` and `GET /v1/policies?view=agent` return the same projections over HTTP; the Paseo plugin's agent tools use them. MCP and CLI decisions are logged but excluded from stats, savings, calibration and precedent. See [mcp.md](mcp.md) |

Security controls on these routes are in [security.md](security.md).
