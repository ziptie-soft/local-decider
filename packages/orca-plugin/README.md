# local-decider for Orca

An [Orca](https://onorca.dev) plugin that checks every Claude Code tool call made in an Orca
terminal and refuses the risky ones. Checks happen before the call runs, using a deterministic guard
and the local-decider `command-risk` policy, which a small decision model answers on your own
machine.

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
only logged, and only the guard refuses calls.

## Requirements

- Orca 1.4.248 or newer.
- The local-decider gateway on the same machine, with an engine. The `orca` harness needs a
  gateway released after 3.4.0. See the [install guide](../../docs/install.md). With an
  older gateway, only the guard works and the status bar shows `ld: rejected`.

## Install

Before the first release, or to try unreleased changes, install from `master`:

```sh
orca plugin install https://github.com/ziptie-soft/local-decider/tree/master/packages/orca-plugin
```

After a release, install the newest release:

```sh
orca plugin install ziptie-soft/local-decider
```

Or add this repository's catalog, which Orca then installs and updates from:

```sh
orca plugin catalog add ziptie-soft/local-decider
orca plugin install ziptie-soft.local-decider
```

Once the plugin is listed in Orca's community catalog, `orca plugin install
ziptie-soft.local-decider` works without `catalog add`.

The plugin runs code, so a CLI install stops with `approval_required` and prints the same
command with `--approve <fingerprint>`. Run that command once you have checked the access
below. `catalog add` asks for its own approval the same way. The Orca app asks in a dialog
instead.

Orca shows what the plugin needs before enabling it:

- It runs its own code in a worker (`trusted-worker`).
- `workspace:read` maps a workspace to its folder, to tell the policy which project a call belongs
  to.
- `settings:own` reads the settings below.

## Settings

The plugin's settings are on its page in Orca's plugin settings:

| Setting | Default | Meaning |
|---|---|---|
| Mode | `guard` | `guard` checks calls; `off` turns the plugin off. |
| When unsure | `pass` | What to do when the guard or the model would ask. `pass` leaves the call to Claude Code's prompt; `deny` refuses it. |
| Gateway URL | empty | Empty uses the local gateway: its socket under `~/.local/share/local-decider/run/`, else `http://127.0.0.1:8765`. |
| Decision timeout (ms) | `1500` | How long one decision may take, from 200 to 1700 ms. |
| Start the gateway | on | Start an installed gateway when the plugin loads and the gateway is not running. |

The bearer token, if your gateway needs one, comes from `LOCAL_DECIDER_TOKEN` in Orca's
environment. It is sent only to https or loopback URLs, never logged and never stored in settings.
The plugin installs a gateway only when `LOCAL_DECIDER_AUTOINSTALL=1` is set; read the risk in
[security.md](../../docs/security.md) first.

## Status and commands

The status bar shows `ld: guard` while the gateway answers. It shows `ld: offline`, `ld: down` or
`ld: degraded` when the gateway doesn't, `ld: rejected` when it answers but refuses the plugin's
calls (an old gateway, or a wrong token), and `ld: off` when the plugin is off. Clicking it runs
**local-decider: Show status**, which lists the mode, the gateway and the last decision.
**local-decider: Start the gateway** starts an installed gateway. Messages go to
`orca plugin logs`.

## With the Claude Code plugin

If Claude Code also loads the local-decider Claude Code plugin (`plugins/local-decider`), its
`PreToolUse` hook checks the same calls, so each call is decided twice. Pick one: this plugin
covers Claude Code only in Orca terminals, the Claude Code plugin covers it everywhere.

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

Publishing to the Orca plugin directory is described in
[docs/publish-orca.md](../../docs/publish-orca.md).
