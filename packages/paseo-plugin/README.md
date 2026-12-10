# @ziptie-soft/paseo-plugin-local-decider

A [Paseo](https://paseo.sh) plugin that uses a small **local decision model** for routine,
fixed-choice calls: did an agent's turn finish, get stuck, need you, or fail; can a tool
permission request be allowed; which model fits a new agent. Everything runs on your machine,
and every policy starts in **shadow mode**: decisions are shown and logged, and nothing changes
until you switch a policy to `act`.

> Unofficial. Not affiliated with Paseo, Strands Agents, AWS, AMD or FastFlowLM.

## Requirements

- Paseo `>=0.15.3 <1.0.0`, with plugins enabled on the daemon (**Settings → Plugins → Enable
  plugins**).
- The **local-decider gateway** on the daemon machine. The plugin is a thin client and never runs
  a model itself. Install the gateway first:
  [docs/install.md](https://github.com/ziptie-soft/local-decider/blob/master/docs/install.md), or
  hand an agent
  [docs/install-paseo.ai.md](https://github.com/ziptie-soft/local-decider/blob/master/docs/install-paseo.ai.md).
  Once installed, the plugin starts the gateway when it is not running; see Auto-start in
  [OVERVIEW.md](OVERVIEW.md).

## Install

Plugins are trusted, unsandboxed code, so read the source before you install.

```sh
paseo plugin install npm:@ziptie-soft/paseo-plugin-local-decider
# or straight from GitHub, optionally pinned to a branch, tag or commit
paseo plugin install github:ziptie-soft/local-decider:packages/paseo-plugin --ref master
# or from a local checkout: the plugin directory, not the repository root
paseo plugin install (pwd)/local-decider/packages/paseo-plugin
```

The plugin imports only modules Paseo provides, so no install step or build is needed.

Run `paseo plugin ls` and check that `local-decider` shows `running`. Upgrade with
`paseo plugin update local-decider`; after pulling a local checkout, use
`paseo plugin reload local-decider`.

Then open **Settings → Local decider**. The **Models** section has three blocks:
**Recommended for this machine** (the model family you use, on its fastest runtime),
**Benchmark** (a table of decision times for each installed model on each processor; decisions
are passed to you while it runs, your setup comes back afterwards, and results are from this
machine only) and
**All engines and models** (collapsed). Also choose each policy's mode and control
the gateway service. What each setting does, and how the recommendation is chosen:
[OVERVIEW.md](OVERVIEW.md). The engines come from the gateway; see
[docs/engines.md](https://github.com/ziptie-soft/local-decider/blob/master/docs/engines.md).

## Permissions and agent modes

The permission policy only sees requests that the agent's provider shows to Paseo as a prompt:

- **Always Ask (`default`) or Accept File Edits:** every tool prompt goes to the local model
  first. When it is confident, the request is allowed without asking you. Otherwise it stays
  pending for you. This is where the plugin saves time.
- **Auto mode:** the provider's hosted classifier reviews each action first, and the plugin only
  sees what it passes on. You save nothing over auto mode alone.
- **Bypass:** nothing is asked, so there is nothing to decide.

The plugin never denies a request. Parent agents can answer a child's pending request, and those
answers can become exact-match precedent: see
[supervised child agents](https://github.com/ziptie-soft/local-decider/blob/master/docs/supervised-subagents.md).

## Agent tools

Off by default; turn on **Agent tools (decide, explain, classify)** under Advanced. Agents opened
afterwards get four tools through Paseo's own `paseo` MCP server, which Claude sees as
`mcp__paseo__local_decider_decide`, `mcp__paseo__local_decider_explain`,
`mcp__paseo__local_decider_policies` and `mcp__paseo__local_decider_classify`:

- `decide` asks a policy a question. The answer is advisory, never enforced, and recorded as a
  shadow decision (harness `mcp`, excluded from stats, calibration and precedent). With a current
  gateway the result line also lists the deciding question's options by probability.
- `explain` reads why a decision came out as it did (loopback gateway and control token only).
- `policies` lists the policies agents may use.
- `classify` asks one question about one text, choosing among option ids the agent supplies, with
  no policy file. The chosen label is the result, with its confidence and every option's
  probability; it is advisory and never enforced. It also needs the gateway's own switch, off by
  default: run `local-decider config mcp-classify on`. Until then the tool answers
  `classify is off for agents; turn it on with: local-decider config mcp-classify on`. See
  [classify](https://github.com/ziptie-soft/local-decider/blob/master/docs/mcp.md#classify) for
  its limits.

Calls are rate limited per agent and overall; `decide` and `classify` share one limit and at most
two of them run at once. The plugin's own policy-writer agent never gets them.

Claude asks before the first call unless a rule allows it. With the setting on, the plugin allows
exactly these four names itself; or add to `permissions.allow`:
`mcp__paseo__local_decider_decide`, `mcp__paseo__local_decider_explain`,
`mcp__paseo__local_decider_policies`, `mcp__paseo__local_decider_classify`.

Caveats:

- Tools attach when an agent opens. After enabling the setting or reloading the plugin, earlier
  sessions get them only when reopened.
- They vanish when Paseo's tool injection is off (`daemon.mcp.injectIntoAgents: false`), when a
  provider has `paseoTools.enabled: false`, or when a tool is in `disabledTools`.
- Codex agents cannot use them yet: daemons 0.16.2 and 0.17.3 reject the MCP protocol version
  `2026-07-28` that current Codex speaks. The plugin skips Codex approvals for the `paseo` server.
  The gateway's own `/mcp` accepts that version (it clamps it to the newest one its SDK knows),
  so the gateway MCP server works for Codex; only these Paseo-served tools are affected.
- The old `injectMcp` setting is migrated to this one.

## Daily review

Off by default; turn on **Daily review** under Advanced. The plugin then fetches the gateway's
review of the last 24 h (`GET /v1/review`, the same data as `local-decider review --days 1`) 30 s
after you turn it on and once a day after that, and shows the disagreement counts in the status
popover and the newest five on the Details page. The `local-decider explain <id>` command shown
with each row explains it.

- Read-only: it runs no agent and no model, and posts nothing into any conversation.
- Hashes and ids only, like the gateway's result; the plugin keeps counts and five rows.
- Off means no timer. A gateway that is down is retried hourly and never logged or shown as an
  error. The review lives in the plugin's memory, so it starts again after a reload.
- It needs a loopback gateway: the control token is never sent anywhere else.

## Privacy and what it runs

- Transcripts and tool requests go only to the gateway URL in settings (default
  `http://127.0.0.1:8765`). The gateway redacts secrets before the model sees them and logs
  hashes, never text.
- A bearer token (`LOCAL_DECIDER_TOKEN` in the daemon's environment, never stored in settings)
  is sent to loopback or to the HTTPS origin pinned by `LOCAL_DECIDER_TOKEN_ORIGIN` in that
  environment. The daemon reads the gateway's control and report token files from its config
  directory and re-reads them after a 401; agents never receive those tokens.
- Agent tools run inside the plugin: no gateway URL or token is written into any agent's config.
- The only processes the plugin starts are the gateway service commands behind the Start, Stop
  and Restart buttons. See [OVERVIEW.md](OVERVIEW.md#what-this-plugin-runs).

## Licence

Apache-2.0.
