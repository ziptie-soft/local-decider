# local-decider

[![CI](https://github.com/ziptie-soft/local-decider/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/ziptie-soft/local-decider/actions/workflows/ci.yml)
[![CodeQL](https://github.com/ziptie-soft/local-decider/actions/workflows/codeql.yml/badge.svg?branch=master)](https://github.com/ziptie-soft/local-decider/actions/workflows/codeql.yml)
[![OSV](https://github.com/ziptie-soft/local-decider/actions/workflows/osv.yml/badge.svg?branch=master)](https://github.com/ziptie-soft/local-decider/actions/workflows/osv.yml)
[![Release](https://github.com/ziptie-soft/local-decider/actions/workflows/release.yml/badge.svg?branch=master)](https://github.com/ziptie-soft/local-decider/actions/workflows/release.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/ziptie-soft/local-decider/badge)](https://scorecard.dev/viewer/?uri=github.com/ziptie-soft/local-decider)
[![npm](https://img.shields.io/npm/v/@ziptie-soft/local-decider)](https://www.npmjs.com/package/@ziptie-soft/local-decider)
[![npm downloads](https://img.shields.io/npm/dm/@ziptie-soft/local-decider)](https://www.npmjs.com/package/@ziptie-soft/local-decider)
[![Node](https://img.shields.io/node/v/@ziptie-soft/local-decider)](https://www.npmjs.com/package/@ziptie-soft/local-decider)
[![Snyk](https://snyk.io/test/npm/@ziptie-soft/local-decider/badge.svg)](https://snyk.io/test/npm/@ziptie-soft/local-decider)
[![Socket](https://socket.dev/api/badge/npm/package/@ziptie-soft/local-decider)](https://socket.dev/npm/package/@ziptie-soft/local-decider)
[![License: Apache-2.0](https://img.shields.io/github/license/ziptie-soft/local-decider)](LICENSE)
[![Come Back Alive](docs/assets/badges/donate-come-back-alive.svg)](https://savelife.in.ua/en/donate-en/)
[![Sternenko Fund](docs/assets/badges/donate-sternenko-fund.svg)](https://www.sternenkofund.org/en/donate)
[![Prytula Foundation](docs/assets/badges/donate-prytula-foundation.svg)](https://prytulafoundation.org/en/donation)

![local-decider logo](docs/assets/logo.svg)

**Coding agents stop to ask you about routine things, or spend expensive model tokens deciding
them. local-decider lets a small decision model on your own machine answer the routine ones, and
leaves everything uncertain to you or to the large model.**

It plugs into [Paseo](https://paseo.sh), Claude Code, Codex, [pi](https://github.com/earendil-works/pi),
[Orca](https://onorca.dev) and any MCP client. Every policy starts in `shadow` mode, so you can
measure what it would do before you let it act.

## What it is

A coding-agent harness keeps hitting small, fixed-choice questions. Can this `git status` run
without asking? Did the agent finish, or is it waiting for me? Does this task need the big model?
Is this command risky? A local "System One" decision model
([Strands Decider](https://github.com/strands-labs/strands-decider) or a d3 model) reads the state
once and returns a probability for each option. A YAML **policy** turns the answer into an action
(`allow`, `ask`, `deny`, `notify`, `route:<preset>`, ...), and only high-confidence answers act.
Thin harness clients call the local **gateway** over HTTP. If it is down, slow or erroring, they
do nothing and the harness behaves as if they were not installed.

```mermaid
flowchart LR
  subgraph HS["Harness"]
    h["Paseo<br/>Claude Code<br/>Codex · pi<br/>Orca<br/>MCP clients"]
  end

  subgraph CS["Thin client"]
    direction TB
    c["Plugin, hook<br/>or extension"]
    g["Deterministic<br/>guard"]
  end

  subgraph GS["Gateway · 127.0.0.1:8765"]
    direction TB
    r["Redact and<br/>shape state"]
    p["Policy rules<br/>shadow or act"]
    s[("Decision store<br/>hashes only")]
  end

  subgraph ES["Engine · your machine"]
    e["strands-decider<br/>FastFlowLM<br/>llama.cpp<br/>or remote"]
  end

  h -->|event| c
  c --> g
  g -->|"POST /v1/decide"| r
  r -->|state| e
  e -->|probabilities| p
  p --> s
  p -->|action| c
  c -->|"allow · ask · deny<br/>notify · route"| h
  c -.->|"gateway down or slow:<br/>harness default"| h

  classDef harness fill:#8fb8ef,stroke:#3d6bb3,color:#1f2328
  classDef client fill:#8fd1a8,stroke:#2f8a57,color:#1f2328
  classDef guard fill:#ef9a8f,stroke:#b5473a,color:#1f2328
  classDef gateway fill:#f2c86b,stroke:#b07d12,color:#1f2328
  classDef engine fill:#c3a6ea,stroke:#7a4fc0,color:#1f2328
  class h harness
  class c client
  class g guard
  class r,p,s gateway
  class e engine
  style HS fill:none,stroke:#8b949e,stroke-dasharray:4 3
  style CS fill:none,stroke:#8b949e,stroke-dasharray:4 3
  style GS fill:none,stroke:#8b949e,stroke-dasharray:4 3
  style ES fill:none,stroke:#8b949e,stroke-dasharray:4 3
```

The full pipeline, the HTTP routes and the repository layout are in
[docs/architecture.md](docs/architecture.md).

## Showcase

A decision row in a Paseo chat after a turn ends: answer, confidence, action, model, latency and
feedback buttons.

![Turn-outcome decision row](docs/assets/screenshots/chat-decision.png)

| Paseo: status and decisions | Paseo: a decision's model picker | Orca: the sidebar panel |
|---|---|---|
| ![Status and Decisions settings](docs/assets/screenshots/settings-decisions.png) | ![Model picker of a decision](docs/assets/screenshots/settings-model-picker.png) | ![Orca panel: gateway](packages/orca-plugin/images/screenshot-gateway.png) |

<details>
<summary>More screenshots: quick status, models, display, statistics and Orca</summary>

Quick status from the Paseo sidebar: the default model's state, latency and each decision's mode.

![Quick-status popover](docs/assets/screenshots/quick-status.png)

The Models section: the recommended setup for this machine, the default model and the benchmark.

![Models settings](docs/assets/screenshots/settings-models.png)

How decisions show in the Paseo chat, and the sidebar item.

![Chat and sidebar settings](docs/assets/screenshots/settings-display.png)

Gateway service controls and shadow statistics in Paseo.

![Gateway service and shadow statistics](docs/assets/screenshots/status.png)

The Orca panel's command-risk card: switch between off, shadow and act.

![Orca panel: command risk](packages/orca-plugin/images/screenshot-command-risk.png)

The Orca panel's own settings card, with routing and end of turn.

![Orca panel: this plugin](packages/orca-plugin/images/screenshot-routing.png)

</details>

## Features

| Feature | What it does | Docs |
|---|---|---|
| Permission auto-allow | `permission` allows routine tool prompts (reads, builds, tests, in-project edits) at p(allow) ≥ 0.85; the model never denies a prompt | [policies](docs/policies.md#default-policies) |
| Command risk | `command-risk` (or the yes/no `command-risk-binary`) rates a command before it runs and can only add friction: ask or deny | [policies](docs/policies.md#default-policies) |
| Deterministic guard | Refuses a fixed list of destructive commands (`rm -rf /`, `curl \| sh`, force-push to `main`, ...) before any model call | [security](docs/security.md#guard-coverage) |
| Routing | `routing` picks a preset for a new task: `fast`/`standard`/`deep`, or the `routing-budget` and `routing-task-kind` variants; you map presets to models | [routing presets](docs/policies.md#routing-presets) |
| Turn outcome | `turn-outcome` classifies a finished turn as done, needs input, stuck or failed, and flags the last three | [policies](docs/policies.md#default-policies) |
| Policies as data | Questions, thresholds and actions live in YAML; add your own, test them on fixtures, or have an assistant write one | [policies](docs/policies.md) |
| Shadow mode and stats | Logs what each policy would have done; `stats` reports agreement, Brier score, calibration and estimated savings | [install](docs/install.md#verify-it-works) |
| Calibrate, review, explain, label | Report-only threshold suggestions, the decisions your answers contradict, why one decision came out as it did, and unsafe labels | [recipes](docs/usage.md#test-a-policy-on-fixtures-then-enforce) |
| Precedent learning | After three verified allows of the exact same request in the same project, and no veto, the allow threshold drops to 0.6 | [precedent](docs/policies.md#precedent) |
| Supervised subagents | In Paseo a parent agent answers its child's escalated request, and that answer counts as precedent | [supervised subagents](docs/supervised-subagents.md) |
| MCP server | `local-decider mcp` (stdio) or `/mcp` (HTTP) gives agents advisory `decide` and `policies` tools, plus opt-in `classify` | [mcp](docs/mcp.md) |
| Models and benchmarks | A model catalogue with a recommendation per machine, a model per decision, and `local-decider bench` | [models](docs/models.md), [benchmarks](docs/benchmarks.md) |
| Engines | strands-decider (CPU, CUDA, ROCm, MLX, MPS), FastFlowLM (AMD Ryzen AI NPU), llama.cpp Vulkan, OpenAI-compatible servers (uncalibrated), a remote `/v1/systemone` server | [engines](docs/engines.md) |
| Redaction and decision store | Secrets are redacted before the engine sees the state; a local SQLite store keeps hashes, never prompts or code | [security](docs/security.md), [log storage](docs/install.md#log-storage-and-portability) |
| Gateway auto-start | Clients start an installed loopback gateway on demand; opt-in auto-install of the pinned version | [install](docs/install.md#automatic-start-and-install) |
| pi decision models | pi scripts and extensions can call the gateway's model as a pi classifier model | [pi extension](packages/pi-plugin/README.md#decision-models) |
| Fine-tuning | Planned: training on your verified answers. Only the report-only `calibrate` exists today | [fine-tuning](docs/fine-tuning.md) |

### Support by harness

| Feature | Paseo | Claude Code | Codex | pi | Orca | MCP clients |
|---|---|---|---|---|---|---|
| Deterministic guard | partial¹ | ✅ | ✅ | ✅ | ✅² | — |
| Command risk | partial¹ | ✅ | partial³ | ✅ | ✅⁴ | — |
| Permission auto-allow | ✅⁵ | ✅⁶ | ✅ | ✅⁷ | — | — |
| Routing | ✅⁸ | partial⁹ | partial⁹ | — | ✅ | advisory |
| Turn outcome | ✅ | partial¹⁰ | partial¹⁰ | — | ✅ | advisory |
| Precedent learning | ✅ | partial¹¹ | partial¹¹ | — | — | — |
| Supervised subagents | ✅ | — | — | — | — | — |
| MCP tools for agents | partial¹² | ✅ | ✅ | — | ✅ | ✅ |
| Settings and status | ✅ | ✅¹³ | ✅¹³ | ✅¹⁴ | ✅ | — |
| Gateway auto-start | ✅ | ✅ | ✅ | ✅ | ✅ | — |

1. Paseo has no tool-call hook of its own. The Claude Code and Codex plugin runs the guard and
   `command-risk` inside the agents Paseo launches.
2. Also guards shell commands that Orca, its CLI or another plugin types into a terminal.
3. Codex `PreToolUse` is deny-only, so an `ask` is dropped.
4. Claude Code agents only: Orca reports other agents' tool calls after they run. It refuses,
   never approves.
5. In Always Ask and Accept File Edits modes. In auto mode the provider's classifier sees each
   action first.
6. Claude Code auto mode ignores a hook `allow`; there only the opt-in auto-mode mod
   (`claude-auto` scope) can allow.
7. In the opt-in `approve` mode. The default `guard` mode runs `command-risk` only.
8. Switches the new agent's provider, model, mode or profile. Paseo 0.15.3 passes no first prompt,
   so routing sees only the agent title.
9. Hooks cannot switch the session model, so routing adds a hint naming it.
10. Logged only.
11. Permission decisions use precedent, but the hooks cannot see your answer, so they add no
    verified allows. Claude Code reports your approvals as unverified outcomes.
12. Opt-in agent tools (`decide`, `explain`, `policies`) through Paseo's MCP server; not for Codex
    agents yet.
13. Through the plugin's `local-decider-settings` and `local-decider-routing-policy` skills.
14. The `/local-decider` command and a status line.

## What it can't do

Read [docs/security.md](docs/security.md) before you turn on `act`.

- **Small models make mistakes.** Calibration differs per model; re-check `stats` after switching.
- **It needs local hardware.** The default 2B model downloads about 4.8 GB; FastFlowLM `d3:mini`
  about 3.4 GB and needs about 9 GB of RAM ([models](docs/models.md)).
- **CPU is slow for live checks.** The 2B model takes 1.2–2.5 s per short decision on CPU, past the
  hooks' 1.5 s budget; d3-lite on an NPU or GPU is 10–17× faster.
- **Prompts are untrusted input.** A crafted prompt can steer the model toward a label, so allows
  need high confidence and the guard runs first.
- **Redaction is best-effort** pattern matching. Unusual secret formats can reach the local engine
  (never the log).
- **Only Paseo reports your answers as verified.** Plain Claude Code and Codex hooks cannot see
  them, so precedent grows from Paseo.
- **Claude Code auto mode ignores a hook `allow`**
  ([anthropics/claude-code#94740](https://github.com/anthropics/claude-code/issues/94740)), so
  there the hooks can only ask or deny unless you enable the mod.
- **Codex `PreToolUse` is deny-only**, and Codex runs plugin hooks only after `/hooks` trusts them,
  again after every update.
- **Paseo auto mode** sends each action to the provider's classifier first; the plugin saves
  prompts in Always Ask or Accept File Edits mode.
- **Orca can only refuse**, and only Claude Code tool calls. It does not hook agents on SSH or WSL
  hosts yet.
- **Shadow savings are an upper bound.** A cheaper model may need more turns or fail.
- **Outcome labels are not authenticated.** Any local process can post one to the loopback
  gateway; without the report token it is stored unverified.

## Quick start

Requirements:

- Node >= 24.15 for the gateway (Node 20+ is enough for the Claude Code and Codex hooks).
- [uv](https://docs.astral.sh/uv/) for the strands-decider engine.
- Linux or macOS. Optional: an AMD Ryzen AI NPU (FastFlowLM, Linux), a Vulkan GPU (llama.cpp,
  Linux), Apple Silicon (MLX), or an NVIDIA or AMD GPU (CUDA, ROCm).

Install the gateway and an engine (fish-compatible):

```sh
npm install --global @ziptie-soft/local-decider
local-decider engine install      # picks the engine for this machine; cpu on Linux, mlx on Apple Silicon
local-decider gateway start       # systemd user unit (Linux) or launchd agent (macOS)
local-decider decide turn-outcome lastMessage="All tests pass; the PR is open."
```

`local-decider` not found after the npm install? Node version managers keep global packages per
Node version; see [the fix in install.md](docs/install.md#1-gateway). For FastFlowLM on an AMD
NPU (`--engine fastflowlm --model d3:mini`) or llama.cpp on a Vulkan GPU
(`--engine llama-vulkan --model d3-mini-q4_k_m`), install that runtime yourself first; see
[Engine prerequisites](docs/install.md#engine-prerequisites-with-mise).

Then add your harness:

| Harness | Install | Guide |
|---|---|---|
| Paseo | Enable plugins on the daemon, then `paseo plugin install npm:@ziptie-soft/paseo-plugin-local-decider` | [install-paseo.ai.md](docs/install-paseo.ai.md), [plugin](packages/paseo-plugin/README.md) |
| Claude Code | `claude plugin marketplace add ziptie-soft/local-decider`, then `claude plugin install local-decider@ziptie-soft` | [install-claude.ai.md](docs/install-claude.ai.md), [plugin](plugins/local-decider/README.md) |
| Codex | `codex plugin marketplace add ziptie-soft/local-decider`, then `codex plugin add local-decider@ziptie-soft`, then trust the hooks in `/hooks` | [install-codex.ai.md](docs/install-codex.ai.md), [plugin](plugins/local-decider/README.md) |
| pi | `pi install npm:@ziptie-soft/pi-local-decider` | [install-pi.ai.md](docs/install-pi.ai.md), [extension](packages/pi-plugin/README.md) |
| Orca | `orca plugin install ziptie-soft/local-decider`, and approve its access | [install-orca.ai.md](docs/install-orca.ai.md), [plugin](packages/orca-plugin/README.md) |
| Any MCP client | Add the stdio server `local-decider mcp`, or `http://127.0.0.1:8765/mcp` | [mcp.md](docs/mcp.md) |

The `*.ai.md` guides are written for an AI agent to follow; hand one to yours. The engine has its
own: [setup-engines.ai.md](docs/setup-engines.ai.md). [docs/install.md](docs/install.md) has every
option.

Inside Paseo, Claude Code and Codex agents load their plugin too, and the Orca plugin works next
to the Claude Code plugin. The gateway decides each event once.

## Advanced configuration

Every setting lives in `~/.config/local-decider/config.yaml`, and all keys are optional.
`local-decider config path` prints the location and `local-decider config check` validates it.
When the engine will not start, `local-decider doctor` names the cause and the command that fixes it.
The gateway applies edits as they happen; only `host`, `port`, `engine` and `decisionTimeoutMs`
need a restart. Paseo's settings page and the `local-decider policies` and `local-decider routing`
commands write to the same file, so every harness shares it.

| Key | What it does | Default |
|---|---|---|
| `engine` | `type` (`strands-decider`, `fastflowlm`, `llama-vulkan`, `systemone-remote`, ...), `model`, `device`, `url`; `autoUpgrade` rebuilds an outdated managed strands-decider venv at start ([engines.md](docs/engines.md#keeping-the-managed-engine-current)) | strands-decider 2B, `device: auto`, `autoUpgrade: false` |
| `selection` | The engine and model picked in settings, or `{ mode: auto }`; beats `engine` | unset |
| `policies.<id>.mode` | `off`, `shadow` (log only) or `act` (clients may enforce) | `shadow` |
| `policies.<id>.thresholds` | Rule thresholds by `<question>.<answer>`, e.g. `verdict.allow: 0.9` | the policy file's values |
| `policies.<id>.variant` | Another policy with `variantOf: <id>` answers instead | unset |
| `routing.presets.<harness>` | Preset name → model (and mode, thinking level, Paseo profile) | none |
| `pricing` | USD per million tokens, for savings in dollars; never fetched | unset: savings in tokens |
| `lifecycle` | `lazy` (load on first decision, unload when idle) or `eager` | `lazy`, 15 idle minutes |

Secrets never go in this file: a non-loopback gateway needs `LOCAL_DECIDER_TOKEN` in the
environment ([remote gateway](docs/install.md#remote-gateway)). In Paseo, a policy changes
behaviour only when both the gateway's mode and the plugin's setting are `act`
([settings](packages/paseo-plugin/OVERVIEW.md)). A starter config and step-by-step recipes are in
[docs/usage.md](docs/usage.md); thresholds, variants and presets in
[docs/policies.md](docs/policies.md); per-decision models in [docs/models.md](docs/models.md).

On one test machine a short decision took about 2.4 s on CPU, 0.6 s on a ROCm GPU and 0.14–0.23 s
for d3-lite on an NPU or Vulkan GPU. Run `local-decider bench` on yours; methods and full tables
are in [docs/benchmarks.md](docs/benchmarks.md).

## Documentation

- **Install:** [install and try it](docs/install.md); agent guides for
  [Paseo](docs/install-paseo.ai.md), [Claude Code](docs/install-claude.ai.md),
  [Codex](docs/install-codex.ai.md), [pi](docs/install-pi.ai.md), [Orca](docs/install-orca.ai.md)
  and [engines](docs/setup-engines.ai.md).
- **Use:** [recipes](docs/usage.md), [policies](docs/policies.md),
  [supervised child agents](docs/supervised-subagents.md), [MCP server](docs/mcp.md),
  [models](docs/models.md).
- **Reference:** [architecture](docs/architecture.md), [engines](docs/engines.md),
  [benchmarks](docs/benchmarks.md), [end-to-end demos](docs/demos.md),
  [threat model and known limits](docs/security.md), [fine-tuning plan](docs/fine-tuning.md),
  [roadmap](docs/roadmap.md).
- **Plugins:** [Paseo](packages/paseo-plugin/README.md) and its
  [settings overview](packages/paseo-plugin/OVERVIEW.md),
  [Claude Code and Codex](plugins/local-decider/README.md), [pi](packages/pi-plugin/README.md),
  [Orca](packages/orca-plugin/README.md).

## Contributing

```sh
mise trust; and mise install; and mise run setup
mise run check      # lint, typecheck, Markdown, workflows, complexity, build and test
```

Read [AGENTS.md](AGENTS.md) for conventions. Commits follow
[Conventional Commits](https://www.conventionalcommits.org/) (`<type>(<scope>): <description>`);
GitHub enforces it and release-please derives versions from it.

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). local-decider is unofficial; prior art,
credits and affiliation are in [docs/credits.md](docs/credits.md).
