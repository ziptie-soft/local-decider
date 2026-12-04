# local-decider for Orca

An [Orca](https://onorca.dev) plugin that checks every Claude Code tool call made in an Orca
terminal and refuses the risky ones. Checks happen before the call runs, using a deterministic guard
and the local-decider `command-risk` policy, which a small decision model answers on your own
machine. It also refuses risky shell commands that Orca or another plugin types into a terminal,
routes each agent Orca launches to a model tier (`routing`), notifies you when an agent's turn
needs your attention (`turn-outcome`), and offers the local-decider MCP server to Orca's agents.

> **Unofficial.** This plugin is not affiliated with, endorsed by, or sponsored by Stably (Orca),
> Anthropic or the other projects named in [NOTICE](NOTICE).

## What it does

The plugin hooks Orca's `agent.tool.before` event. For a Claude Code call to `Bash`, `Edit`,
`Write`, `MultiEdit`, `NotebookEdit` or any `mcp__*` tool, it acts in this order:

1. **Guard.** It checks a shell command against local-decider's deterministic rules: force-push to
   `main`, piping a download into a shell, `rm -rf` on system folders, and the like. A hit refuses
   the call, and Claude Code sees the reason.
2. **Model.** Otherwise it asks the gateway for a `command-risk` decision. An enforced `deny`
   refuses the call.
3. **Pass.** Everything else goes on to Claude Code's own permission prompt, unchanged.

The plugin can only refuse a call, never approve one: Orca still asks the person as usual. Every
failure passes the call: a gateway that is down, slow, too old or misconfigured; a thrown error;
or a call that would go past Orca's 2 s hook limit. After a failed call the plugin leaves the
gateway alone for 30 s, so agents never wait on it.

Only Claude Code waits for Orca's hook. Orca reports calls from other agents only after they run,
so the plugin skips them. Agents on SSH or WSL hosts are not hooked by Orca yet.

`command-risk` ships in `shadow` mode, so until you switch it to `act` the model's verdicts are
only logged, and only the guard refuses calls. Use the **Enforce command-risk (act)** and
**Record command-risk only (shadow)** commands to switch it (see below).

**Keep When unsure on `pass` with `act`.** The reference model can rate harmless commands such as
`ls -la` as `ask`. With `act` plus **When unsure** = `deny`, those commands would be refused. With
`pass`, they fall to Claude Code's own prompt.

## Terminal sends

The plugin also hooks Orca's `terminal.send` event, which fires when Orca, its CLI
(`orca terminal send`) or a plugin is about to type text into a terminal. A person typing is never
hooked. When the text is submitted (`enter`) or holds a line break, as driving input, the plugin
checks it against the same deterministic guard and refuses a hit, so a script or another agent
cannot push a risky shell command into a terminal. The guard only checks: the model is not asked.
Text that goes to a terminal an agent runs in, and orchestration or launch text, is a prompt for an
agent and is skipped; the other hooks cover it. The plugin learns which terminals run an agent from
`agent.status.changed` and, before skipping one, confirms with `agents.list` that its agent is
still there: once the agent has exited, the terminal is a shell again and its text is checked.
That lookup waits 300 ms at most and keeps the skip on any failure. **Mode** `off` turns this off
too, and any failure passes the send.

## Routing

The plugin also hooks Orca's `agent.launch.before` event. When Orca is about to start Claude Code
or Codex with a prompt, the plugin asks the gateway's `routing` policy which preset fits the
prompt, and sets the agent's model and reasoning effort to that preset's target. Map the presets
for the `orca` harness in `~/.config/local-decider/config.yaml`:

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

A model is written `<agent>/<model>`. `models` lists up to 8 further `<agent>/<model>` entries, so
one preset can route both agents: a launch takes the first of `model`, then `models`, whose agent
is the one being started (`claude/…` for Claude Code, `codex/…` for Codex). A preset with no entry
for the launching agent is skipped, because routing never switches the CLI (`deep` above routes
Claude Code only). `thinking` is shared by both agents and becomes `--effort` for Claude Code and
`model_reasoning_effort` for Codex. A preset's `mode` and `profile` are ignored, so a route never
changes the agent's permissions.

A route is applied only when:

- the gateway's `routing` policy is in `act` (`local-decider policies mode routing act`);
- the gateway answers within 1.8 s, inside Orca's 2 s hook limit;
- the launch command is the plain quoted form Orca writes. Anything else launches unchanged.

In `shadow` the decision is only logged, and the launch does not wait for it. Each outcome
(`route:fast → claude/haiku, effort low`, `skipped: …`, `(shadow, not applied)`) shows as
**Last route** in the panel and in `orca plugin logs`. The **Routing** setting turns it off.
Launches without a prompt, and agents other than Claude Code and Codex, are never routed.

Whether or not a launch is routed, the plugin adds `LIG_DISABLE=1` to the environment of every
agent Orca launches (unless Mode is `off` or the launch already sets it), so the `lig` PTY wrapper
stays out of the way; see [Troubleshooting](#troubleshooting).

## End of turn

The plugin also listens to Orca's `agent.status.changed` event. When an agent's status goes from
`working` to `done` or `waiting` in a terminal, the plugin reads the last 200 lines of that
terminal (`terminal.read`) and asks the gateway's `turn-outcome` policy whether the turn is
`done`, `needs_input`, `stuck` or `failed`. When the decision is enforced and its action is
`notify`, Orca shows a notification, such as `local-decider: <agent title> needs input`. The
notification holds only the answer and a fixed line (or the decision's reason, if the gateway sends
one), never terminal text.

`turn-outcome` ships in `shadow`: decisions are only recorded, and no notification appears. To get
notifications, switch it to `act` with `local-decider policies mode turn-outcome act`. That mode is
gateway-wide, so it applies to every client of the gateway (Paseo, Claude Code, Codex).

A turn the person stopped (the agent's outcome is `cancellation`, `superseded` or `interruption`)
is skipped, a repeated `done` does nothing, and a terminal gets at most one decision every 30 s. The
terminal text is sent only to the gateway, which redacts secrets before it reaches the engine. The
**End of turn** setting turns this off; so does **Mode** `off`. Any failure, such as a terminal
that cannot be read, drops the turn without a notification.

For a step-by-step setup, including the gateway and an engine, see
[docs/install-orca.ai.md](https://github.com/ziptie-soft/local-decider/blob/master/docs/install-orca.ai.md).

## Requirements

- Orca 1.4.276 or newer.
- The local-decider gateway on the same machine, with an engine. The `orca` harness needs a
  gateway released after 3.4.0. See the [install guide](https://github.com/ziptie-soft/local-decider/blob/master/docs/install.md). With an
  older gateway, only the guard works and the status bar shows `ld: rejected`.

## Install

Install the newest release:

```sh
orca plugin install ziptie-soft/local-decider
```

Orca installs Git plugins from a repository root, so each release is also committed at the root
of this repository's `orca-plugin` branch and tagged `vX.Y.Z` there; the command above picks the
newest of those tags. To pin a release, add it: `ziptie-soft/local-decider@v1.2.0`. To follow the
newest release branch instead, use `ziptie-soft/local-decider@orca-plugin`. To try unreleased
changes, install `master`, whose root `orca-plugin.json` points into `packages/orca-plugin`:

```sh
orca plugin install ziptie-soft/local-decider@master
```

Orca's community catalog lists each `vX.Y.Z` release as `ziptie-soft.local-decider`, so it shows
in Settings → Plugins and installs with `orca plugin install ziptie-soft.local-decider`.

Each release is also published to npm as `@ziptie-soft/orca-local-decider`. To install from npm,
unpack it and install the folder:

```sh
npm pack @ziptie-soft/orca-local-decider
tar -xzf ziptie-soft-orca-local-decider-*.tgz
orca plugin install ./package
```

The plugin runs code, so a CLI install stops with `approval_required` and prints the same
command with `--approve <fingerprint>`. Run that command once you have checked the access
below. The Orca app asks in a dialog
instead.

Orca shows what the plugin needs before enabling it:

- It runs its own code in a worker (`trusted-worker`).
- `workspace:read` maps a workspace to its folder, to tell the policy which project a call belongs
  to.
- `agent:read` follows which terminals agents run in (the `agent.status.changed` event).
- `terminal:read` reads the last lines of an agent's terminal when its turn ends, to tell whether it
  needs you (see End of turn). The text goes only to the local gateway.
- `notifications:show` shows an Orca notification when a turn needs your attention.
- `settings:own` reads the settings below.
- `secrets:own` keeps the gateway bearer token you enter in the panel in Orca's secret store (see Panel).
- A **local-decider** panel in the right sidebar (see Panel).
- An MCP server, `local-decider`, offered to the agents Orca launches (see MCP server).

An update that adds access or contributions, such as the panel and the two mode commands, asks for
approval again before Orca enables it. The CLI reports `approval_stale` and exits with code 3; the
app shows the dialog. The release that adds the Gateway token card adds `secrets:own`, so it asks
once: approve it in the app's dialog, or run the `--approve <fingerprint>` command the CLI prints.

## MCP server

The plugin offers the gateway's MCP server to the agents Orca launches. Orca lists it as
`local-decider` under **From plugins** in Settings → MCP servers and starts it with
`local-decider mcp`, a stdio server that proxies to the running gateway. Agents get two tools:

- `decide` asks the local decision model a fixed-choice question through a policy. The answer is
  advisory and never enforced.
- `policies` lists the policies an agent can call, with the input keys and questions of each.

The server needs `local-decider` on the agent's `PATH` and a running gateway. To turn it off, switch
the `local-decider` entry off in Orca's Settings → MCP servers. The plugin's own checks are
unaffected. [docs/mcp.md](https://github.com/ziptie-soft/local-decider/blob/master/docs/mcp.md) describes the tools, their inputs and results.

## Settings

The plugin's settings are on its page in Orca's plugin settings:

| Setting | Default | Meaning |
|---|---|---|
| Mode | `guard` | `guard` refuses what the built-in guard flags and asks the gateway's `command-risk` decision; whether that decision can refuse is the gateway's mode. `off` turns the plugin off. |
| When unsure | `pass` | What to do when a call can't be checked (a shell command too large or nested too deeply) or when the gateway's `command-risk`, in `act` mode, would ask. `pass` leaves it to Claude Code's prompt; `deny` refuses it. |
| Status bar item | `problems` | `problems` shows the item only when the gateway is offline, down, degraded or refusing the plugin; `always` shows an icon while all is well; `off` never shows it. The panel and the commands work in every mode. |
| Gateway URL | empty | Empty uses the local gateway: its socket under `~/.local/share/local-decider/run/`, else `http://127.0.0.1:8765`. A bearer token for it comes from the panel's Gateway token card. |
| Decision timeout (ms) | `1500` | How long one decision may take, from 200 to 1700 ms. |
| Start the gateway | on | Start an installed gateway when the plugin loads and the gateway is not running. Off if the gateway runs as a service you manage. |
| Install the gateway | off | When no gateway is installed, install the version the plugin pins from registry.npmjs.org, only once that release is 72 hours old, with install scripts off. Off shows the npm command to run instead. Read [security.md](https://github.com/ziptie-soft/local-decider/blob/master/docs/security.md#automatic-install) first. |
| Load the model when Orca starts | off | Load the gateway's model at start-up so the first decision is not cold. Needs a local gateway and its control token. |
| Routing | `on` | `on` asks the gateway's `routing` policy for the model of each agent Orca launches (see Routing); `off` never changes a launch. |
| End of turn | `on` | `on` asks the gateway's `turn-outcome` policy how each agent turn ended (see End of turn); `off` never reads a terminal. |

Orca does not pass environment variables such as `LOCAL_DECIDER_TOKEN` or
`LOCAL_DECIDER_AUTOINSTALL` to plugins, so the plugin uses its own settings and panel instead:

- A gateway bearer token goes in the panel's **Gateway token** card. Orca keeps it in its secret
  store. The plugin sends it only to https or loopback URLs and never logs it or puts it in a
  setting. It must be 16 to 4096 characters with no spaces: that limit is the plugin's own rule.
- **Install the gateway** replaces `LOCAL_DECIDER_AUTOINSTALL=1`, and **Start the gateway**
  replaces `LOCAL_DECIDER_AUTOSTART=0`.
- The control token is read from `~/.config/local-decider/control-token`. A custom
  `XDG_CONFIG_HOME` or `LOCAL_DECIDER_CONFIG_DIR` does not reach the plugin.

## Panel

The **local-decider** panel sits in the right sidebar (the lightning-bolt icon). It talks to the
gateway only through the plugin's worker. It never reads a token back: a token typed into Gateway
token goes straight to Orca's secret store. Its sections:

- **Header:** the gateway's health and a Refresh button.
- **Offline:** a Start button and the last launch message, when the gateway is not running.
- **Gateway:** URL and transport, version, engine and model, latency, the last decision, the last
  route and the last start, with **Load model** and **Unload model** buttons.
- **Gateway token:** where the bearer token comes from (saved in Orca, or none), whether Orca can
  store one here, a field to save a new one, and **Remove token**. Without an OS key store (on
  Linux, a Secret Service such as GNOME Keyring or KWallet) Save is disabled.
- **Command risk:** the gateway's mode (off, shadow or act) with an Apply button.
- **Last 7 days:** decisions, enforced, actions, errors and latency, loaded on demand.
- **This plugin:** the plugin's own settings, read-only, and an **Agent hooks** row while a launched
  Claude Code agent has sent no status (see Troubleshooting). Change the settings in Settings →
  Plugins → local-decider.
- **More settings:** the CLI commands for engine choice, benchmarks, the binary variant and stats.

Changing the mode or loading the model needs a local gateway and its control token. Without them
the buttons are disabled and say why. **The mode switch is gateway-wide: it changes command-risk
for every client of this gateway, including Claude Code hooks, Codex, pi and Paseo.**

## Status and commands

The status bar item follows the **Status bar item** setting. By default (`problems`) it stays
hidden while all is well (the gateway answers, or has not been checked yet) and appears only on a
problem: `ld: offline`, `ld: down` or `ld: degraded` when the gateway doesn't answer well,
`ld: rejected` when it answers but refuses the plugin's calls (an old gateway, or a wrong token:
check the Gateway token card).
With `always` it shows an icon alone while all is well, green while the gateway only records
(`shadow`) and accent-coloured while it enforces (`act`); hover it to see that the guard is on and
the gateway's `command-risk` mode. With `off`, or while the plugin's Mode is `off`, it never
shows. Changes take effect at once.
Clicking it runs **local-decider: Show status**, which lists the mode, the gateway (with its
`command-risk` mode, engine and model) and the last decision; the command works from the command
palette even when the item is hidden.
**local-decider: Start the gateway** starts an installed gateway. Messages go to
`orca plugin logs`.

**local-decider: Enforce command-risk (act)** and **local-decider: Record command-risk only
(shadow)** switch the gateway's `command-risk` mode. The switch is gateway-wide: it applies to
every client of that gateway, not just Orca, and the gateway keeps it across restarts. It needs a
local gateway and the control token the gateway keeps in its config directory
(`~/.config/local-decider/control-token`); the plugin sends the token only over the Unix socket or
to a loopback host, and never logs it. Against a remote gateway, switch the mode there.

The plugin switches the base `command-risk` mode. That mode also governs an active
`command-risk-binary` variant, which only supplies the questions, rules and thresholds.

## With the Claude Code plugin

Install both this plugin and the local-decider Claude Code and Codex plugin
(`plugins/local-decider`). They cover different things:

- This plugin adds launch routing, the `terminal.send` guard, end-of-turn checks, the panel and
  the MCP server.
- The Claude Code and Codex plugin checks tool calls inside the agent (its `PreToolUse` hook), so
  it also covers agents typed into an Orca terminal and agents behind a PTY wrapper.

Both ask the gateway about the same tool call and send the same call id, so the gateway decides
it once: the second request reuses the first one's engine answer and there is no second model run.
Each request still applies its own mode and rules. The decision log marks the reused request
`sharedCall`, and stats count the tool call once.

The end-of-turn check is decided once too when both ask: they send a turn key made from the Orca
pane (`ORCA_PANE_KEY`), so the second request reuses the first one's engine answer. This plugin
waits about 1.5 s after a turn ends so its notification uses the hooks' transcript-based answer.
Codex tool calls are decided by the Codex plugin only, because Orca waits for Claude Code's tool
hook alone.

## Troubleshooting

**The plugin never sees an agent's tool calls**, and Orca's agent status for that pane stays empty.
Orca accepts hooks only from the pane's own agent process. A PTY wrapper started from your shell's
start-up files (a session recorder, a terminal proxy, an auto-started multiplexer such as `lig`)
puts its own PTY between the pane and the agent, so Orca drops that agent's hooks, this plugin's
included.

What the plugin does by itself:

- For every agent Orca launches, it adds `LIG_DISABLE=1` to the launch environment, which is the
  `lig` wrapper's own off switch. Other wrappers are not touched, and a value the launch already
  sets is kept.
- When a launched Claude Code agent sends no status within 60 s, it logs once per terminal
  `local-decider: no agent status from terminal <id> after 60 s; a PTY wrapper in the shell
  start-up may hide its hooks` (see `orca plugin logs`) and shows **Agent hooks: not seen from N
  launched agents** in the panel's **This plugin** section, until a status arrives from that
  terminal.

What is left to you:

- Install the Claude Code and Codex plugin (`plugins/local-decider`) first, for agents you start
  by typing `claude` or `codex` in an Orca terminal. Its hooks run inside the agent, so a wrapper
  cannot hide them and tool calls stay checked. Orca's agent status, the end-of-turn checks and
  the Orca-side guard still need the wrapper skipped (below).
- Agents you start by typing `claude` in an Orca terminal do not go through the launch hook, so
  the plugin cannot set `LIG_DISABLE` for them.
- Wrappers other than `lig`.

The plugin cannot do this itself: it cannot change a shell that is already running, and editing a
person's shell files is out of bounds for a plugin. Skip the wrapper inside Orca panes, which set
`ORCA_PANE_KEY`. In fish:

```fish
if status is-interactive; and test -z "$ORCA_PANE_KEY"
    # start the wrapper here
end
```

For `lig`, one line placed before the line that starts it (for example in
`~/.config/fish/conf.d/00-lig.fish`):

```fish
set -q ORCA_PANE_KEY; and set -gx LIG_DISABLE 1
```

## Development

The worker runs from `src/worker.ts`, which Orca transpiles when it loads. There is no build step
and nothing to install: shared code from `packages/core` and `packages/launcher` is copied
verbatim into `src/core/` and `src/launcher/`, and `test/package-deps.test.ts` keeps the copies
identical.

```sh
pnpm --filter @ziptie-soft/orca-local-decider test
pnpm --filter @ziptie-soft/orca-local-decider typecheck
orca plugin validate packages/orca-plugin
orca plugin dev load packages/orca-plugin
orca plugin dev hook packages/orca-plugin agent.tool.before --data '{"agent":"claude","workspaceId":null,"tool":"Bash","input":{"command":"git push --force origin main"}}'
```

`orca plugin check packages/orca-plugin` renders the panel once per scenario in
`src/panel/panel.check.ts` (stand-in data, no gateway). The listing screenshots in `images/` are
rendered by `scripts/orca-screenshots.sh` from panel captures in `docs/assets/screenshots/`; cut
those from `orca plugin shot <key> --window` and keep only the panel column.
