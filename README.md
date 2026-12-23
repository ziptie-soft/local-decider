# local-decider for Orca

![local-decider for Orca](images/cover.png)

An [Orca](https://onorca.dev) plugin that stops risky agent actions before they run. A small
decision model on your own machine checks each Claude Code tool call. A built-in rule set refuses
the obvious dangers, such as `git push --force origin main` or `curl … | sh`, outright. Nothing
leaves your machine.

It can only **refuse**, never approve: anything it lets through still gets Claude Code's own
permission prompt. If the gateway is down or slow, calls pass as if the plugin were not there.

> **Unofficial.** This plugin is not affiliated with, endorsed by, or sponsored by Stably (Orca),
> Anthropic or the other projects named in [NOTICE](NOTICE).

## How it works

```text
Claude Code wants to run a tool in an Orca terminal
  └─ Orca asks the plugin first (agent.tool.before)
       1. Guard    deterministic rules  ── hit ──────────────────> refused, the agent sees why
       2. Model    local command-risk   ── deny (in act mode) ───> refused
       3. Pass     everything else      ─────────────────────────> Claude Code's usual prompt
```

| Feature | What you get | Starts in |
|---|---|---|
| [Tool calls](#tool-calls) | Risky Claude Code tool calls are refused before they run | guard on, model in `shadow` |
| [Terminal sends](#terminal-sends) | Risky shell commands that a script or plugin types into a terminal are refused | on |
| [Routing](#routing) | Each agent Orca launches starts on the model tier its prompt needs | `shadow` |
| [End of turn](#end-of-turn) | A notification when an agent is stuck, failed or waits for you | `shadow` |
| [Panel](#panel-status-bar-and-commands) | Gateway health, the model, and a one-click shadow ↔ act switch | |
| [MCP server](#mcp-server) | Agents can ask the local model fixed-choice questions | on |

`shadow` means the model's answers are only recorded, so you can see what it would do before you
let it act.

<details>
<summary>Screenshots: the panel in Orca's right sidebar</summary>

The gateway's health, engine, model and latency, with Load and Unload buttons.

![Gateway card](images/screenshot-gateway.png)

Switch command-risk between off, shadow and act.

![Command risk card](images/screenshot-command-risk.png)

The plugin's own settings, with routing and end-of-turn.

![This plugin card](images/screenshot-routing.png)

</details>

## Quick start

1. **Install the gateway and an engine** on the same machine
   ([install guide](https://github.com/ziptie-soft/local-decider/blob/master/docs/install.md)):

   ```sh
   npm install --global @ziptie-soft/local-decider
   ```

2. **Install the plugin**, from Settings → Plugins in Orca, or from a terminal:

   ```sh
   orca plugin install ziptie-soft/local-decider
   ```

   The plugin runs code, so Orca asks you to approve its access first (see
   [Access](#access-orca-asks-for)). The CLI prints the same command with
   `--approve <fingerprint>` to run once you have checked it.

3. **Open the panel** (the lightning-bolt icon in the right sidebar). The header should read
   **Gateway ok**. If the gateway is not running, the panel offers **Start the gateway**.

4. **Watch, then enforce.** Work as usual for a while: the guard refuses the obvious dangers and
   the model's verdicts are recorded. When you trust them, pick **Act** under **Command risk** and
   press **Apply**.

Requirements: Orca 1.4.276 or newer, and local-decider gateway 3.5.0 or newer. With an older
gateway only the guard works, and the status bar shows `ld: outdated`. For a step-by-step
setup, see
[docs/install-orca.ai.md](https://github.com/ziptie-soft/local-decider/blob/master/docs/install-orca.ai.md).

## Features

### Tool calls

For a Claude Code call to `Bash`, `Edit`, `Write`, `MultiEdit`, `NotebookEdit` or any `mcp__*`
tool, the plugin runs the [guard, model, pass](#how-it-works) steps above. In `act`, an enforced
`deny` refuses the call.

<details>
<summary>Details: which agents, failures, and the "When unsure" setting</summary>

- **Guard.** Shell commands are checked against local-decider's deterministic rules: force-push
  to `main`, piping a download into a shell, `rm -rf` on system folders, and the like. A hit
  refuses the call, and Claude Code sees the reason.
- **Model.** Otherwise the plugin asks the gateway for a `command-risk` decision.
- **Pass.** Everything else goes on to Claude Code's own permission prompt, unchanged.

Every failure passes the call: a gateway that is down, slow, too old or misconfigured, a thrown
error, or a call that would go past Orca's 2 s hook limit. After a failed call the plugin leaves
the gateway alone for 30 s, so agents never wait on it.

Only Claude Code waits for Orca's hook. Orca reports calls from other agents only after they run,
so the plugin skips them. Orca does not hook agents on SSH or WSL hosts yet.

`command-risk` ships in `shadow`, so until you switch it to `act` the model's verdicts are only
logged, and only the guard refuses calls.

**Keep When unsure on `pass` with `act`.** The reference model can rate harmless commands such as
`ls -la` as `ask`. With `act` plus **When unsure** = `deny`, those commands would be refused.
With `pass`, they fall through to the agent's own permission prompt.

</details>

### Terminal sends

When Orca, its CLI (`orca terminal send`) or another plugin types a command into a terminal, the
guard checks it first and refuses a risky one. Text that you type yourself is never checked.

<details>
<summary>Details</summary>

The plugin hooks Orca's `terminal.send` event. When the text is submitted (`enter`) or holds a
line break, as driving input, the plugin checks it against the deterministic guard and refuses a
hit, so a script or another agent cannot push a risky shell command into a terminal. Only the
guard checks: the model is not asked.

Text that goes to a terminal running an agent, and orchestration or launch text, is a prompt for
an agent, so the plugin skips it; the other hooks cover it. The plugin learns which terminals run
an agent from `agent.status.changed`. Before skipping one, it confirms with `agents.list` that its
agent is still there: once the agent has exited, the terminal is a shell again and its text is
checked. That lookup waits 300 ms at most and keeps the skip on any failure. **Mode** `off` turns
this off too, and any failure passes the send.

</details>

### Routing

When Orca starts Claude Code or Codex with a prompt, the gateway's `routing` policy picks a preset,
such as `fast`, `standard` or `deep`. The agent then starts on that preset's model and reasoning
effort. A route never changes the agent's permissions.

<details>
<summary>Details: mapping presets to models</summary>

Map the presets for the `orca` harness in `~/.config/local-decider/config.yaml`:

```yaml
routing:
  presets:
    orca:
      fast: { model: claude/haiku, models: [codex/gpt-6.1-mini], thinking: low }
      standard: { model: claude/sonnet, models: [codex/gpt-6.1] }
      deep: { model: claude/opus, thinking: high }
```

or with the CLI (repeat `--also` for more models):

```sh
local-decider routing map orca fast claude/haiku --also codex/gpt-6.1-mini --thinking low
```

A model is written `<agent>/<model>`. `models` lists up to 8 more `<agent>/<model>` entries, so
one preset can route both agents. A launch takes the first entry of `model`, then of `models`,
whose agent is the one being started (`claude/…` for Claude Code, `codex/…` for Codex). A preset
with no entry for the launching agent is skipped, because routing never switches the CLI (`deep`
above routes Claude Code only). `thinking` is shared by both agents and becomes `--effort` for
Claude Code and `model_reasoning_effort` for Codex. A preset's `mode` and `profile` are ignored.

A route is applied only when:

- the gateway's `routing` policy is in `act` (`local-decider policies mode routing act`);
- the gateway answers within 1.8 s, inside Orca's 2 s hook limit;
- the launch command is the plain quoted form Orca writes. Anything else launches unchanged.

In `shadow` the decision is only logged, and the launch does not wait for it. Each outcome, such
as `route:fast → claude/haiku, effort low`, `skipped: …` or `(shadow, not applied)`, shows as
**Last route** in the panel and in `orca plugin logs`. The **Routing** setting turns routing off.
Launches without a prompt, and agents other than Claude Code and Codex, are never routed.

Whether or not a launch is routed, the plugin adds `LIG_DISABLE=1` to the environment of every
agent Orca launches, unless Mode is `off` or the launch already sets it. This keeps the `lig` PTY
wrapper out of the way; see [Troubleshooting](#troubleshooting).

</details>

### End of turn

When an agent finishes a turn, the plugin asks the gateway's `turn-outcome` policy whether the
turn is `done`, `needs_input`, `stuck` or `failed`. In `act`, Orca shows a notification such as
`local-decider: <agent title> needs input`.

<details>
<summary>Details</summary>

The plugin listens to Orca's `agent.status.changed` event. When an agent's status goes from
`working` to `done` or `waiting` in a terminal, it reads the last 200 lines of that terminal
(`terminal.read`) and sends them to the gateway, which redacts secrets before they reach the
engine. The notification holds only the answer and a fixed line (or the decision's reason, if the
gateway sends one), never terminal text.

`turn-outcome` ships in `shadow`: decisions are only recorded, and no notification appears. To
get notifications, run `local-decider policies mode turn-outcome act`. That mode is gateway-wide,
so it applies to every client of the gateway (Paseo, Claude Code, Codex).

A turn that you stopped is skipped (the agent's outcome is `cancellation`, `superseded` or
`interruption`). A repeated `done` does nothing, and a terminal gets at most one decision every
30 s. The **End of turn** setting turns this off, and so does **Mode** `off`. Any failure, such as
a terminal that cannot be read, drops the turn without a notification.

</details>

### MCP server

The plugin offers the gateway's MCP server to the agents Orca launches. Agents get two tools:
`decide` asks the local model a fixed-choice question through a policy (the answer is advisory),
and `policies` lists the policies an agent can call. A third, `classify`, asks the model one
question about one text with options the agent supplies, without a policy. It is off by default:
run `local-decider config mcp-classify on` to offer it, and agents get it on their next call.

<details>
<summary>Details</summary>

Orca lists the server as `local-decider` under **From plugins** in Settings → MCP servers and
connects agents to the gateway's own HTTP MCP endpoint, `http://127.0.0.1:8765/mcp`. It needs a
running gateway on that default address, and nothing on `PATH`. A gateway on another port, on
another host or with a bearer token doesn't match the entry: switch it off and add your own in
Settings → MCP servers, such as `http://127.0.0.1:<port>/mcp`, or `local-decider mcp` when the
CLI is on `PATH`. Never put a token in an agent's MCP config. To turn the server off, switch the
`local-decider` entry off in Orca's Settings → MCP servers; the plugin's own checks are
unaffected. [docs/mcp.md](https://github.com/ziptie-soft/local-decider/blob/master/docs/mcp.md)
describes the tools, their inputs and their results.

</details>

## Panel, status bar and commands

The **local-decider** panel sits in Orca's right sidebar (the lightning-bolt icon). The header
(gateway health and a Refresh button), the Offline card (a Start button and the last launch
message) and any notice stay above four tabs:

- **Overview:** the **Gateway** card (URL and transport, version, engine and model, latency, the
  last decision, the last route and the last start, with **Load model** and **Unload model**), the
  **Command risk** card (its mode with an Apply button, and the decision counts for the last 24
  hours, "since yesterday" with a gateway older than 3.6.0) and **Last 7 days**, loaded on demand,
  with command risk, routing and end of turn side by side.
- **Decisions:** one card each for **Command risk** (rules and model), **Routing** (mode, routing
  policy, model and the preset models for Orca) and **End of turn** (mode and model).
- **Models:** the default model, picked from a dropdown of Automatic and the downloaded models
  (and when to unload it), the models on this gateway with Download and Remove, and the benchmark
  with its results.
- **Plugin:** **This plugin**, the settings below, editable here; the **Gateway token** card, only
  for a gateway that needs a bearer token (see [Settings](#settings)); and **More settings**, the
  CLI commands for what the panel leaves out.

The settings are editable in the Plugin tab as well as in Settings → Plugins → local-decider.

What stays on the CLI: the LM Studio or other OpenAI-compatible connection (`engine configure`),
the prompt that writes your own routing policy (`policies prompt routing`), reloading policy files,
the review of disagreements (`review`), the `permission` mode (Orca can't approve a tool call),
thresholds, tool paths and pricing (`config path`), and restarting or stopping the gateway.

**The CLI commands that the panel shows work as printed.** It resolves `local-decider` for you and
shows `'<node>' '<script>'` or `node '<path>'` when it is not on `PATH`. When it finds none, it
shows the install command. See [Put the CLI on PATH](#put-the-cli-on-path).

**The mode switch is gateway-wide:** it changes command-risk for every client of this gateway,
including the Claude Code hooks, Codex, pi and Paseo. Changing a mode or a model, loading or
downloading a model and running a benchmark need a local gateway and its
control token; without them the controls are disabled and say why.

The **status bar item** is hidden while all is well and appears on a problem: `ld: offline`,
`ld: down`, `ld: degraded`, `ld: outdated` (a gateway older than 3.5.0) or `ld: rejected` (a
gateway that refuses the plugin's calls, such as a wrong token). Its tooltip
shows the 24-hour decision counts. Clicking it runs **local-decider: Show status**. Clicking it
shows a desktop notification with the health, model, command-risk mode and 24-hour counts. The
plugin cannot open its panel from the status bar yet (Orca has no API for it) and does not use
`sidebar.right.toggle`, which would need `workspace:write`.

<details>
<summary>Details: status bar modes, commands and the token</summary>

With the **Status bar item** setting at `always`, the item shows an icon alone while all is well.
The icon is green while the gateway only records (`shadow`) and accent-coloured while it enforces
(`act`); hover it to see that the guard is on and the gateway's `command-risk` mode. With `off`, or
while the plugin's Mode is `off`, it never shows. Changes take effect at once.

Commands, also in the command palette:

- **local-decider: Show status** lists the gateway health and version, the model and its state,
  latency (p50 and p95), the `command-risk` mode with a one-line summary, the 24-hour decision
  counts, and where the settings live. While the gateway is down or offline it also shows the
  last start message.
- **local-decider: Start the gateway** starts an installed gateway. Messages go to
  `orca plugin logs`.
- **local-decider: Enforce command-risk (act)** and **local-decider: Record command-risk only
  (shadow)** switch the gateway's `command-risk` mode. The switch is gateway-wide, and the gateway
  keeps it across restarts. It needs a local gateway and the control token the gateway keeps in
  `~/.config/local-decider/control-token`. The plugin sends that token only over the Unix socket
  or to a loopback host, and never logs it. Against a remote gateway, switch the mode there.

The plugin switches the base `command-risk` mode, which also governs an active
`command-risk-binary` variant (that variant only supplies the questions, rules and thresholds).

The panel talks to the gateway only through the plugin's worker, and never reads a token back: a
token typed into **Gateway token** goes straight to Orca's secret store. Without an OS key store
(on Linux, a Secret Service such as GNOME Keyring or KWallet), Save is disabled.

</details>

## Settings

The settings are on the plugin's page in Orca's Settings → Plugins:

| Setting | Default | Meaning |
|---|---|---|
| Mode | `guard` | `guard` refuses what the built-in guard flags and asks the gateway's `command-risk` decision; whether that decision can refuse is the gateway's mode. `off` turns the plugin off. |
| When unsure | `pass` | What to do when a call can't be checked (a shell command too large or nested too deeply) or when the gateway's `command-risk`, in `act` mode, would ask. `pass` lets it through to the agent's own permission prompt (a terminal send is typed as is); `deny` refuses it. |
| Status bar item | `problems` | `problems` shows the item only when the gateway is offline, down, degraded, too old or refusing the plugin; `always` shows an icon while all is well; `off` never shows it. The panel and the commands work in every mode. |
| Gateway URL | empty | Empty uses the local gateway: its socket under `~/.local/share/local-decider/run/`, else `http://127.0.0.1:8765`. A bearer token for it comes from the panel's Gateway token card. |
| Decision timeout (ms) | `1500` | How long one decision may take, from 200 to 1700 ms. |
| Start the gateway | on | Start an installed gateway when the plugin loads and the gateway is not running. Turn it off if the gateway runs as a service you manage. |
| Install the gateway | off | When no gateway is installed, install the version the plugin pins from registry.npmjs.org, only once that release is 72 hours old, with install scripts off. Off shows the npm command to run instead. Read [security.md](https://github.com/ziptie-soft/local-decider/blob/master/docs/security.md#automatic-install) first. If the pinned release is younger than 72 hours, the panel offers **Install now anyway**, at your own risk. |
| Load the model when Orca starts | off | Load the gateway's model at start-up so the first decision is not cold. Needs a local gateway and its control token. |
| Routing | `on` | `on` asks the gateway's `routing` policy for the model of each agent Orca launches (see [Routing](#routing)); `off` never changes a launch. |
| End of turn | `on` | `on` asks the gateway's `turn-outcome` policy how each agent turn ended (see [End of turn](#end-of-turn)); `off` never reads a terminal. |

Orca does not pass environment variables such as `LOCAL_DECIDER_TOKEN` or
`LOCAL_DECIDER_AUTOINSTALL` to plugins, so the plugin uses its own settings and panel instead:

- A gateway bearer token goes in the panel's **Gateway token** card. Orca keeps it in its secret
  store. The plugin sends it only to https or loopback URLs and never logs it or puts it in a
  setting. It must be 16 to 4096 characters with no spaces; that limit is the plugin's own rule.
- **Install the gateway** replaces `LOCAL_DECIDER_AUTOINSTALL=1`, and **Start the gateway**
  replaces `LOCAL_DECIDER_AUTOSTART=0`.
- The control token is read from `~/.config/local-decider/control-token`. A custom
  `XDG_CONFIG_HOME` or `LOCAL_DECIDER_CONFIG_DIR` does not reach the plugin.

## Put the CLI on PATH

Several commands in this README and in the panel's More settings use `local-decider`. If your
shell says `command not found`, use one of these:

- **npm global bin:** `npm install --global @ziptie-soft/local-decider`, with the output of
  `npm prefix --global` plus `/bin` on `PATH`.
- **mise shim:** with the gateway installed through mise
  (`mise use -g npm:@ziptie-soft/local-decider`), put `~/.local/share/mise/shims` on `PATH`.
- **Symlink from a checkout:** after `pnpm -r build`, run
  `ln -s <checkout>/packages/gateway/dist/cli.js ~/.local/bin/local-decider`, with `~/.local/bin`
  on `PATH`.
- **No install:** run `npx --yes @ziptie-soft/local-decider@<version> <command>`, or
  `node <absolute path>/cli.js <command>`.

## Install options

<details>
<summary>Pinned releases, master, the community catalog and npm</summary>

`orca plugin install ziptie-soft/local-decider` installs the newest release. Orca installs Git
plugins from a repository root, so each release is also committed at the root of this
repository's `orca-plugin` branch and tagged `vX.Y.Z` there; the command picks the newest of those
tags.

- Pin a release: `orca plugin install ziptie-soft/local-decider@v1.2.0`.
- Follow the newest release branch: `orca plugin install ziptie-soft/local-decider@orca-plugin`.
- Try unreleased changes: `orca plugin install ziptie-soft/local-decider@master`. The root
  `orca-plugin.json` on `master` points into `packages/orca-plugin`.

Orca's community catalog lists each `vX.Y.Z` release as `ziptie-soft.local-decider`, so it shows
in Settings → Plugins and installs with `orca plugin install ziptie-soft.local-decider`.

Each release is also published to npm as `@ziptie-soft/orca-local-decider`. To install from npm,
unpack it and install the folder:

```sh
npm pack @ziptie-soft/orca-local-decider
tar -xzf ziptie-soft-orca-local-decider-*.tgz
orca plugin install ./package
```

</details>

### Access Orca asks for

- It runs its own code in a worker (`trusted-worker`).
- `workspace:read` maps a workspace to its folder, to tell the policy which project a call belongs
  to.
- `agent:read` follows which terminals agents run in (the `agent.status.changed` event).
- `terminal:read` reads the last lines of an agent's terminal when its turn ends, to tell whether
  it needs you. The text goes only to the local gateway.
- `notifications:show` shows an Orca notification when a turn needs your attention.
- `settings:own` reads the plugin's settings.
- `secrets:own` keeps the gateway bearer token you enter in the panel in Orca's secret store.
- It adds a **local-decider** panel to the right sidebar, and an MCP server, `local-decider`, for
  the agents Orca launches.

An update that adds access or contributions asks for approval again before Orca enables it. The
CLI reports `approval_stale` and exits with code 3; the app shows a dialog.

## With the Claude Code plugin

Install both this plugin and the local-decider Claude Code and Codex plugin
(`plugins/local-decider`). They cover different things:

- This plugin adds launch routing, the `terminal.send` guard, end-of-turn checks, the panel and
  the MCP server.
- The Claude Code and Codex plugin checks tool calls inside the agent (its `PreToolUse` hook), so
  it also covers agents typed into an Orca terminal and agents behind a PTY wrapper.

Running both costs no second model run: the gateway decides each tool call once.

<details>
<summary>Details: how the two share a decision</summary>

Both ask the gateway about the same tool call and send the same call id, so the gateway decides
it once: the second request reuses the first one's engine answer. Each request still applies its
own mode and rules. The decision log marks the reused request `sharedCall`, and stats count the
tool call once.

The end-of-turn check is decided once too when both ask. They send a turn key made from the Orca
pane (`ORCA_PANE_KEY`), so the second request reuses the first one's engine answer. This plugin
waits about 1.5 s after a turn ends so that its notification uses the hooks' transcript-based
answer. Only the Codex plugin decides Codex tool calls, because Orca waits for Claude Code's tool
hook alone.

</details>

## Troubleshooting

**The status bar shows `ld: outdated`**: the running gateway is older than 3.5.0 and refuses
Orca's calls, so only the guard works. **local-decider: Show status** and the panel print the
command that restarts it with the CLI the plugin finds (or the `npm install` of the pinned
version first, when none is found). The plugin never restarts it for you: a restart briefly
affects every client of the gateway. If it still reports an older version after the restart,
update that CLI first. For a remote gateway, update and restart it on its host.

**The plugin never sees an agent's tool calls**, and Orca's agent status for that pane stays
empty. Orca accepts hooks only from the pane's own agent process. A PTY wrapper started from your
shell's start-up files (a session recorder, a terminal proxy, or an auto-started multiplexer such
as `lig`) puts its own PTY between the pane and the agent, so Orca drops that agent's hooks, this
plugin's included.

<details>
<summary>What the plugin does about it, and what is left to you</summary>

What the plugin does by itself:

- For every agent Orca launches, it adds `LIG_DISABLE=1` to the launch environment, which is the
  `lig` wrapper's own off switch. It leaves other wrappers alone and keeps a value the launch
  already sets.
- When a launched Claude Code agent sends no status within 60 s, it logs this once per terminal:
  `local-decider: no agent status from terminal <id> after 60 s; a PTY wrapper in the shell
  start-up may hide its hooks` (see `orca plugin logs`). Until a status arrives from that
  terminal, the panel's **This plugin** section shows **Agent hooks: not seen from N launched
  agents**.

What is left to you:

- Install the Claude Code and Codex plugin (`plugins/local-decider`) first, for agents you start
  by typing `claude` or `codex` in an Orca terminal. Its hooks run inside the agent, so a wrapper
  cannot hide them and tool calls stay checked. Orca's agent status, the end-of-turn checks and
  the Orca-side guard still need the wrapper skipped (below).
- Agents you start by typing `claude` in an Orca terminal do not go through the launch hook, so
  the plugin cannot set `LIG_DISABLE` for them.
- Wrappers other than `lig`.

The plugin cannot do this itself: it cannot change a shell that is already running, and editing
your shell files is out of bounds for a plugin. Skip the wrapper inside Orca panes, which set
`ORCA_PANE_KEY`. In fish:

```fish
if status is-interactive; and test -z "$ORCA_PANE_KEY"
    # start the wrapper here
end
```

For `lig`, place one line before the line that starts it (for example in
`~/.config/fish/conf.d/00-lig.fish`):

```fish
set -q ORCA_PANE_KEY; and set -gx LIG_DISABLE 1
```

</details>

## Development

The worker runs from `src/worker.ts`, which Orca transpiles when it loads it. There is no build
step and nothing to install: shared code from `packages/core` and `packages/launcher` is copied
verbatim into `src/core/` and `src/launcher/`, and `test/package-deps.test.ts` keeps the copies
identical.

```sh
pnpm --filter @ziptie-soft/orca-local-decider test
pnpm --filter @ziptie-soft/orca-local-decider typecheck
orca plugin validate packages/orca-plugin
orca plugin check packages/orca-plugin
orca plugin dev load packages/orca-plugin
orca plugin dev hook packages/orca-plugin agent.tool.before --data '{"agent":"claude","workspaceId":null,"tool":"Bash","input":{"command":"git push --force origin main"}}'
```

`orca plugin check` renders the panel once per scenario in `src/panel/panel.check.ts`, with
stand-in data and no gateway. `scripts/orca-screenshots.sh` renders the screenshots in `images/`
from the panel captures in `docs/assets/screenshots/`. Cut those captures from
`orca plugin shot <key> --window`, and keep only the panel column.
