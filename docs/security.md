# Threat model and known limits

local-decider reads text an agent or an attacker may control, and can auto-allow actions. This
page says what it trusts, what it protects, and what it does not.

## Trust boundaries

```mermaid
flowchart LR
  subgraph Untrusted["Untrusted data"]
    PR["Prompts, transcripts, tool inputs, commands, file contents"]
    WEB["Web pages in your browser"]
    LP["Other local processes"]
  end
  subgraph Machine["Your machine, your user"]
    AD["Hooks and Paseo plugin"]
    GW["Gateway on 127.0.0.1"]
    EN["Engine on a loopback port"]
    CFG["config.yaml, policies, env file"]
    LOG[("Shadow log: hashes, answers, actions")]
  end
  PR -->|"rendered into state only"| AD
  AD -->|"JSON over loopback"| GW
  WEB -.->|"blocked: Host, Origin, content-type checks"| GW
  LP -->|"can post decisions and outcomes; control routes need the control token"| GW
  CFG -->|trusted| GW
  GW -->|"redacted state"| EN
  GW --> LOG
```

- **Untrusted:** everything an agent or tool produces, and so everything adapters send to the
  gateway.
- **Trusted:** your `config.yaml`, policy files and env file, and the pinned engine environment.

### Agent-facing surfaces

Two boundaries matter for agents:

- **HTTP.** Anything that can reach the gateway with its bearer token (or any local process, on a
  loopback gateway without one) can already ask the model anything through `/v1/systemone`. So
  `POST /v1/decide/:policy`, `/v1/classify` with harness `cli` and the rest of the inference routes
  give such a caller nothing new.
- **MCP.** An agent that reaches the gateway only through MCP (the stdio server, `POST /mcp` or a
  plugin's injected server) sees only what the tools offer: the policies whose base and selected
  variant are both `mcp: true`, and `classify` only when you turned on `mcp.classify`. Hook-enforced
  policies are closed, so an agent cannot probe the checks that gate its own tool calls. `classify`
  lets an agent ask the model a fixed-choice question of its own; it can approximate a closed
  policy's question that way, but not its thresholds, overrides, facts, precedent or rules. See
  [mcp.md](mcp.md#classify).

On both, the text is redacted before the engine sees it, best effort as described below.
`classify` refuses an option id that looks like a secret, and a question or criterion that is still
too long once redacted. A classify failure is logged as a fixed code (`timeout`, `engine_error`
or `no_answer`), never engine error text; the caller gets only `failedOpen: true`, with no code
and no error text. Invalid requests get fixed messages that do not repeat the values sent.
`classify` bypasses the decision cache, so one call cannot read or seed another's answer.

### Isolated MCP sessions

`local-decider mcp --isolated` runs its own in-process gateway with one local model and adds the
`models` and `select_model` tools ([mcp.md](mcp.md#isolated-mode)):

- **Never on the shared gateway.** The model tools exist only in isolated stdio sessions, never
  over HTTP, `POST /mcp`, the stdio proxy or a plugin's server. The shared gateway's model, which
  gates hook decisions, cannot be changed by an agent.
- **Local, verified catalogue models only.** `strands-decider` or `llama-vulkan`, installed,
  within a memory estimate. GGUF files match their pinned SHA-256; Strands snapshots are checked
  for presence at a pinned revision, not hashed. Benchmarks, config reloads and selection changes
  are refused inside the session, and switches never write `config.yaml`.
- **Fixed errors.** A refused switch returns one of a fixed set of texts; any other failure reads
  `could not switch the model`, never engine output or a path.
- **Reduced environment.** The process keeps only the engine allow-list and `MISE_DATA_DIR`,
  drops the gateway tokens, every `tokenEnv`, `HF_TOKEN`, `HUGGING_FACE_HUB_TOKEN` and all proxy
  variables, and sets `HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1`, so a switch cannot trigger
  a download with your token.
- **Private state.** Its config, log and engine logs live in a fresh 0700 directory under
  `$XDG_RUNTIME_DIR/local-decider/` or `<data dir>/isolated/`, removed on a clean stop only if it
  is still the directory it created. No port, socket, token or pidfile.

Isolation assumes the agent cannot write local-decider's data directory or `XDG_RUNTIME_DIR`.

## What it protects

| Control | Detail |
|---|---|
| Loopback only by default | The gateway binds `127.0.0.1`. Any other address needs `LOCAL_DECIDER_TOKEN` (at least 16 characters); requests must then send it as a bearer token. |
| Token handling | The bearer token is read from the environment, never stored in settings or logged. The Paseo daemon sends it to loopback or to its pinned HTTPS origin. The CLI, core client and Paseo daemon refuse redirects. |
| Control token | At first start the gateway creates `<config dir>/control-token` from 32 random bytes, in mode 0600, and atomically publishes it with a hard link, falling back to exclusive file creation when hard links are unavailable. It must be exactly 43 base64url characters. Startup refuses malformed files and files readable by group or other users. The CLI and Paseo daemon read it; agents and the Claude Code mod do not. The `x-local-decider-control` header guards control and config routes. |
| Browser defences | Without a token, the Host header and any Origin must be loopback, and every POST must be `application/json`. This blocks cross-site requests and DNS rebinding. |
| Untrusted input is data | Input is only rendered into the model's state. It is never executed or used as a path, URL, engine argument or a policy id outside the loaded set. Engine argv comes from validated config. |
| Redaction | Keys, tokens, JWTs, private keys, URL credentials, `password=`/`--token`/`mysql -p` style arguments and the values of secret-named fields (`password`, `authorization`, `cookie`, `*_token`, …) are redacted before the engine sees the state (`core/redact.ts`). Redaction is best effort: it may over-redact the rest of a line or string when the surrounding quote is not adjacent to the key, and it misses shapeless secrets, `.netrc`, spaced `mysql -p x` and comma tails in `password: a,b`. |
| No text in logs | The shadow log stores an input hash, answers and actions, never state text. Engine stdout/stderr lines containing `"state"` or `"questions"`, and lines over 500 characters, are dropped before logging. |
| Bounded log storage | Engine logs rotate at 10 MiB with one previous file retained. Decision logs are pruned according to `logs.retainDays` (90–3650 days, default 365). SQLite files use mode 0600 inside the mode 0700 data directory. |
| Bounded work | Request bodies are capped at 256 KiB, engine responses at 1 MiB, the queue at 8 waiting decisions, and each decision has a deadline. Unparsable request targets get 400. |
| Fail open | Adapters act only on `enforced` decisions. Any error, timeout or unreachable gateway means the harness default. Policies ship in `shadow`. |
| Limited actions | Auto-allow needs p(allow) ≥ 0.85 (floor 0.8 for non-precedent overrides). `command-risk` can only ask or deny. Permission hooks never deny from the model. |
| Deterministic guard | Before any model, the hooks deny a short list of destructive shell commands, including inside `bash -lc` scripts, Codex argv arrays and `sudo` prefixes. A model cannot override it. The write guard denies writes into `.git` and `.ssh` (Claude edit tools, Codex `apply_patch`, shell patches); `.github/workflows` asks on Claude and is denied on Codex. It does not follow symlinks. Oversized input is handled in tiers (see below). `PermissionRequest` never auto-allows a target outside the working directory or in a protected place. The Paseo plugin applies the same path and command check before its own auto-allow; it only skips the allow, never denies. |
| Auto mode scope | The `claude-auto` scope caps the `permission` policy at `shadow` unless you raise it. The mod allows only in auto mode, only a plain ask, and only after a deterministic path and command check. |
| Remote tool paths | In remote mode (`LOCAL_DECIDER_TOKEN` set), paths, engine connections, discovery and routing presets stay frozen, so a bearer cannot make the host run binaries or reach new URLs. Loopback writes need the control token. |

### Guard coverage

The command guard unwraps `bash -c`, `su -c`, `eval` and heredocs fed to a shell up to four levels
deep (a deeper nest asks as `nested-shell`). It reads backslash-newline, escaped quotes, `$'..'`
and `$IFS`, and ignores heredoc bodies and quoted text for the raw-text rules (fork bomb, a shell
running a downloaded `$(curl ..)`). Beyond `rm`, `mkfs`, `dd`, `chmod`, `shutdown` and a forced
push to `main` it denies:

- `find` with `-delete` or `-exec rm` from a root, home or system directory, unless a narrowing
  predicate such as `-name` or `-mtime` is present (`find .git -delete` always denies);
- `git push --delete main` and `git push origin :main`;
- `curl | sh`, `curl | python` (also `perl`, `ruby`, `node`) and `base64 -d | sh`.

It sees through the `timeout`, `xargs`, `busybox`, `setsid` and `stdbuf` prefixes.

The write guard also reads shell redirects (`>`, `>>`, `>|`, `&>`, `N>`) and `tee` operands. It
works on the splitter's words, so a quoted `">"` followed by a protected path is a known false
positive.

Input size has three tiers:

- Up to 4 MiB: the guard, then the gateway.
- 4 to 32 MiB: the payload is parsed and only the deterministic guard runs. There is no gateway
  call, and every other event fails open.
- Over 32 MiB: the hook stops reading (it never buffers more than 32 MiB plus one chunk). A
  `PreToolUse` gets `oversize-input`, which asks on Claude and denies on Codex; every other event
  fails open.

A shell command over 1 MiB gets `oversize-command` in any tier, with the same ask or deny. In auto
mode both ask rules print nothing and the classifier decides. Each oversize tier writes one line
to stderr. `LOCAL_DECIDER_GUARD=off` turns the guard and these oversize checks off and restores
full fail-open; it is for debugging, not for agents.

## Outcomes

At startup the gateway creates `<config dir>/report-token` if needed, using 32 random bytes and
file mode 0600. An empty or whitespace-only file is replaced atomically (temp file and rename,
mode 0600); a non-empty file that is not a valid token is refused. The Paseo plugin server reads
it from the same config directory and sends it only
with outcome and usage reports, and only to loopback gateways. The Claude Code and Codex hooks do
not read or send this token. Reports
without a matching token are still logged as `source: unverified` and `verified: false`, but
count only in the separate `unverified` stats counts; only verified outcomes feed agreement,
reliability, precedent or calibration hints, and only verified usage feeds savings. Both routes
reject unknown decision ids (404) and unknown outcome values (400). Unverified posts are
limited to 60 per minute per route (burst 30; 429), and unverified rows are pruned after 30
days at most.

The Claude Code hooks post such unverified reports for approvals only: a permission prompt the
user answered (not in auto mode, not one the plugin allowed) whose tool call then ran. They are
counted in the separate `unverified` stats and feed no agreement, precedent or prompt-time
figure; hooks get no token because any agent running as the user could read it (a per-harness
verified channel is future work). Between the prompt and the tool call the hook keeps a pending file
under `<data dir>/hooks/pending/` (directory 0700, file 0600). It holds only the decision id; its
name holds truncated SHA-256 hashes of the session id and subject, never the tool input. A new
prompt for the same session and subject replaces the older pending file, the tool call claims the
newest one, and pending files expire unposted after 10 minutes, so an earlier denied prompt is not
reported as approved.

Claude Code does not tell a hook who answered a prompt. An approval by another `PermissionRequest`
hook is recorded as a user approval; such outcomes are unverified.

Labels can only add vetoes; no outcome or label path creates allow evidence on an auto-allowed
decision. The Paseo daemon labels only rows it drew itself: the label RPC names a row, and the
decision, agent and answer time come from daemon state, within 24 hours.

The report token does not stop an agent running as the same user without a sandbox from reading
the file and forging a verified report. Any local token helps only when filesystem isolation keeps
the other process from reading the config directory. Claude Code and Codex sandboxes can provide
that isolation when configured to deny reads outside the workspace.

## Token scoping

The Paseo bearer goes only to loopback or to the HTTPS origin named by
`LOCAL_DECIDER_TOKEN_ORIGIN` in the daemon environment. The pin must match the gateway origin;
default ports are not normalised (`https://gw.example` differs from `https://gw.example:443`), and
a trailing-dot host differs from the same host without the dot. These cases withhold the token.
The report and control tokens go to loopback only. Requests from the CLI, core client and Paseo
daemon use `redirect: 'error'`. Agent MCP configuration carries no tokens, and MCP injection is
skipped when the gateway is remote or needs a bearer token.

## What open routes disclose

`/health` and `/ping` return engine state, model and `detail`. Detail can contain the engine URL's
scheme, host, port and path, but not its userinfo or query; it can also contain upstream error
text. `engineError` and `engineWarnings` add the classified failure, its fix and the config and
log paths, with the home directory shown as `~`; the engine's output tail stays in its log file and
`local-decider doctor`. Inference routes return engine error messages. Fixed public diagnostics
are follow-up F7.

## Decision log storage

Decisions are stored in SQLite as hashes, answers, actions, outcome labels and numeric usage
data. It stores no state, subject or prompt text. The
database is `~/.local/share/local-decider/decider.db`, mode 0600, in a mode 0700 data directory.
SQLite does not encrypt data at rest; access is controlled by the operating system file
permissions. WAL mode permits read-only handles while the gateway writes. The gateway holds a pid
lock at `<run>/db.lock`, enforcing one writer per data directory. The lock records the pid and
the process start token (Linux `/proc/<pid>/stat`, macOS `ps` run without a shell on a validated
integer pid), so a recycled pid does not keep a dead gateway's lock alive; the file is read
through a single descriptor. Statistics run in a worker
thread with its own read-only SQLite connection, keeping the synchronous database read off the
gateway event loop. JSONL exports and SQLite backups contain the same sensitive metadata and
should be protected accordingly. Before a schema migration the gateway writes a backup beside
the database (`decider.db.pre-v<N>-<timestamp>.bak`) with the same metadata, mode 0600, and
keeps the newest three.

## Engine endpoints

The `openai-compatible` and `systemone-remote` engines send the redacted state to the URL you
configure, so pick one you trust: a non-loopback host sees decision state. The bearer token named
by `tokenEnv` is sent only over `https` or to a loopback address, and is masked in error text.
Engine HTTP clients refuse redirects, so a configured URL cannot bounce the state or token
elsewhere. The gateway does not run anything for these engines: it starts no LM Studio, Ollama or
llama-server process, and model ids from `/models` are used as data only. The text, context and
question of a `classify` call go to the default engine like any decision state, so with a remote
default engine they leave your machine (redacted).

Only the name of the token's environment variable is stored in `config.yaml`. Neither the Paseo
form nor `local-decider engine configure` accepts the token value itself. Setup steps are in
[install.md](install.md#openai-compatible-servers).

## Automatic install

Auto-install is opt-in: `LOCAL_DECIDER_AUTOINSTALL=1` for the Claude Code and Codex hooks and the
pi extension, the **Install the gateway** setting for the Orca plugin. The Paseo plugin has no
auto-install and ignores the variable. It installs only the exact version the
plugin pins, only from registry.npmjs.org, only after the release is 72 hours old, with install
scripts disabled and dev and optional dependencies omitted.

Residual risk: the gateway's own transitive dependencies are resolved by npm from version ranges
and are not hash-pinned, so a compromised dependency release older than 72 hours would be
installed. The `--before` cutoff limits this to releases that existed 72 hours before the install.
A zero-dependency bundled gateway release is a planned follow-up. Installing by hand with
`npm install -g` carries the same dependency risk.

Override, at your own risk: when the pinned release is younger than 72 hours, the Orca panel offers
**Install now anyway**. Only that click does it; no setting or environment variable does. The
install is otherwise the same, but its `--before` cutoff is the release's publish time plus 10
minutes, so dependencies are still limited to versions that existed when the gateway was released.
The residual risk is that a bad release the 72-hour wait would have let the registry pull first is
installed anyway.

## What it does not protect against

- **Prompt injection.** The model reads attacker-controllable text. It cannot run tools, but it
  can be steered toward a label. The controls above limit what a wrong label can do; they do not
  make the label right.
- **Redaction gaps.** Redaction is pattern matching. Unusual secret formats reach the local
  engine (still never the log).
- **Forged outcome reports.** An agent running as you without a sandbox can read the
  `report-token` and forge verified outcomes (see [Outcomes](#outcomes)). So can a compromised
  Paseo plugin process.
- **Loopback port takeover.** While the gateway is down, any process that binds its configured
  loopback port can receive requests and the local tokens sent to that port.
- **Bad supervision.** A `supervised` outcome inherits the parent agent's judgement. Inconsistent
  parent answers teach inconsistent precedent.
- **Model drift.** Calibration is per model. Thresholds tuned on one model do not transfer;
  re-check `local-decider stats` after switching.
- **A compromised user account.** Anything running as you can edit `config.yaml` and the
  policies.

## Known limits

- **Listener trust.** Default local clients talk to the gateway over a Unix socket in the 0700 run
  directory (`~/.local/share/local-decider/run/gateway.sock`), so another local user cannot pose
  as the gateway. A client given an explicit TCP URL (`LOCAL_DECIDER_URL` or a plugin URL setting)
  trusts whatever listens on that port; the TCP listener is unauthenticated for reads, and a local
  process that binds the port first could answer in its place. Windows has no socket and always
  uses TCP.
- **Symlinked data directory.** A symlinked data directory (for example a dotfiles-managed
  `~/.local/share/local-decider`) is reported as `unsafe-path`, and clients do not auto-start the
  gateway there. Start it by hand or point `LOCAL_DECIDER_HOME` at a real directory.
- **Socket path length.** The socket is disabled when its path would exceed 100 bytes (a deep
  `LOCAL_DECIDER_HOME`); clients then use TCP.
- **CPU latency.** On CPU the 2B model takes seconds per decision, longer than the hooks' 1.5 s
  budget. There it suits shadow logging, turn outcomes and routing hints.
- **Claude Code auto mode** ignores a hook `allow`
  ([anthropics/claude-code#94740](https://github.com/anthropics/claude-code/issues/94740)). The
  plugin's `tool.check` mod can allow there once you set the `permission` policy and its
  `claude-auto` scope to `act` (ADR-0007); it never allows
  before that. In act mode:
  - a mod allow skips the classifier, even a `hard_deny` rule of the classifier;
  - the mod keeps outside-cwd and protected paths, `git push`, publishing, network tools and
    `rm -r` out of its allows, and never touches asks from rules, hooks or settings;
  - Claude Code tells the model "the hook was skipped" on every honoured allow;
  - in Paseo and other host sessions the allow is silently ignored and the classifier decides.
- **Service node path.** The systemd unit and launchd plist pin the absolute path of the node
  that ran `gateway start`. After removing that node version, run `gateway start` again.
- **Paseo 0.15.3** passes no first prompt to `agent.create.before`, so routing sees only the
  agent title.
- **Claude Code mod redirects.** Its `$.http.fetch` API cannot refuse redirects, so the mod cannot
  apply the redirect protection used by the other clients.
- **Isolated MCP hard kill.** If an `mcp --isolated` process is killed with SIGKILL, by the OOM
  killer or a crash, its engine keeps running and its `isolated-*` state directory stays until you
  kill and delete them by hand. Its engine port is released before the engine binds it, so a
  local process could take it in between; the session's answers are advisory, so this cannot
  gate a tool call.
- **Remote MCP injection.** Injection is skipped for remote or token-mode gateways until follow-up
  F1 adds a daemon-side tool channel.
