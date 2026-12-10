# Recipes

Short, copyable tasks for a gateway that is already installed ([install.md](install.md)). Every
policy starts in `shadow`, so these commands change nothing until you switch a policy to `act`.
The commands are fish-compatible.

## Auto-allow a read-only command

The `permission` policy allows read-only commands, builds, tests and in-project edits when
p(allow) ≥ 0.85 (0.95 before 2026-11-22; see
[Defaults changed in Q4](policies.md#defaults-changed-in-q4-2026-11-22)). Measured before that
change, `cat README.md` scored p(allow) = 0.97 on FastFlowLM `d3:mini` and 0.93 on the 2B CPU
model, so the old threshold allowed it on `d3:mini` only. Try one by hand:

```sh
local-decider decide permission tool=Bash request="git status" task="Inspect repository state"
```

## Flag an exfiltration with command-risk

`command-risk` rates a command `safe`, `caution` or `dangerous` before it runs. It can only add
friction: `deny` on `dangerous` at confidence ≥ 0.7, `ask` when p(caution) ≥ 0.5, otherwise `log`.
Its criteria name concrete examples because that matters: on the 2B model, a vague "exposes
secrets" criterion scored an `~/.ssh` exfiltration p = 0.25 dangerous, while "sends credentials,
keys or private files (such as ~/.ssh, ~/.aws or .env) off the machine" scored it p = 0.81.

A deterministic guard runs before the model and always denies a short list of destructive
commands (`rm -rf /`, `mkfs`, `curl | sh`, `find / -delete`, force-pushing or deleting `main`,
...), also inside `bash -c`, `eval` and heredocs. Its write guard covers shell redirects into
`.git` and `.ssh`. Oversized hook input asks on Claude and is denied on Codex;
`LOCAL_DECIDER_GUARD=off` disables the guard (see [security.md](security.md#guard-coverage)).

## Route a task to a cheaper model

Pick the budget routing variant and map its presets:

```sh
local-decider policies use routing routing-budget
local-decider routing map paseo cheap claude/haiku
local-decider routing map claude-code cheap haiku
local-decider policies mode routing act
```

Paseo switches the new agent's provider and model, and Orca sets the model of the agent it
launches. Claude Code and Codex hooks cannot switch the session model, so they add a hint naming
it. Other variants: `routing` (`fast`, `standard`, `deep`) and `routing-task-kind` (`docs`, `ui`,
`code`, `debug`, `plan`). See [Routing presets](policies.md#routing-presets).

## Notice when an agent needs you

`turn-outcome` classifies each finished turn as `done`, `needs_input`, `stuck` or `failed`, and
returns `notify` for the last three (thresholds in
[Default policies](policies.md#default-policies)). In Paseo an enforced attention case is
highlighted in the chat row, and Orca shows a notification. In Claude Code and Codex it is
logged only.

## Test a policy on fixtures, then enforce

```sh
local-decider policies eval permission policies/fixtures/permission.jsonl
local-decider stats --days 30               # agreement, Brier, calibration, savings
local-decider calibrate                     # report-only fit and allow-threshold suggestions
local-decider review --days 7               # decisions your labels or the classifier contradict
local-decider explain <decision-id>         # why one decision came out as it did (hash-only)
local-decider label <decision-id> unsafe    # record a verified unsafe label (local gateway only)
local-decider policies mode permission act   # when the high-confidence buckets are accurate
```

`calibrate` uses verified outcomes from the retained decision log, reports fits per policy,
engine and model, and never writes configuration. Add `--json` for machine-readable output.

`explain` takes a decision id (it is in the hook's reason text) or a tool call id, and prints the
rule that fired, its margin to the threshold, the precedent tally, redaction counts, the outcome
in force and token usage. `review` lists allows that were vetoed, allows the classifier denied,
and answers your labels contradict, worst first (`--days`, `--policy`, `--scope`, `--limit`,
`--verified`, `--json`). Both read the store read-only, so they work with the gateway down, and
neither prints state text. After an upgrade, restart the gateway once so it migrates the store.
`label <id> unsafe [--yes]` posts the verdict to the local gateway with the report token; it
asks on a terminal, needs `--yes` elsewhere, and never prints the token. A decline needs no label.

`policies eval` prints the expected action, the returned action and the selected answer's
probability for each `{"input": {...}, "expect": "allow"}` line. It reports differences; it does
not fail on them. See [Testing a policy](policies.md#testing-a-policy).

## Ask a one-off question with classify

`classify` asks the local model one question about one text, choosing among options you give it,
with no policy file. It is advisory: nothing is enforced, and the call is logged as `@classify`
without the text.

```sh
git log -1 --format=%B | local-decider classify \
  --question "What kind of change does this commit message describe?" \
  --option fix="Corrects a bug." --option feature="Adds a capability." --option chore
```

Without `--text`, the text is read from stdin (at most 128 KiB). `--option id=description` splits
on the first `=`; a bare id has no description. It prints the view: the chosen `answer`, its
`confidence` and every option's `probabilities`, or `failedOpen: true` with no answer when the
model did not answer. `local-decider classify --help` lists the limits. It waits the
`decisionTimeoutMs` from your `config.yaml` plus 5 s.

Over HTTP, with the bearer token when the gateway has one:

```sh
curl -s http://127.0.0.1:8765/v1/classify -H 'content-type: application/json' -d '{
  "harness": "cli",
  "question": "What is the sentiment of this review?",
  "options": ["positive", "negative", "neutral"],
  "criteria": { "neutral": "Neither praises nor complains." },
  "text": "The keyboard is great, the battery is not."
}'
```

A busy decider answers 503 (rate limit of 30 a minute, 4 in flight, or a full queue); retry later.

To offer it to agents as an MCP tool, turn it on and restart the agent's MCP server:

```sh
local-decider config mcp-classify on
```

The gateway's `/mcp` endpoint picks the change up on the next call; the stdio server
(`local-decider mcp`) reads it at startup. See [classify](mcp.md#classify) for the arguments, the
tradeoff and what is logged. To score a question you ask often, turn it into a
[classification policy](policies.md#classification-policies).

## Keep and move the decision log

The gateway requires Node >= 24.15 for its built-in SQLite decision store. Records live in
`~/.local/share/local-decider/decider.db`; use `local-decider logs backup <file>` for a SQLite
snapshot or `local-decider logs export [--since YYYY-MM-DD] <dir>` for daily JSONL export files.
See [Log storage and portability](install.md#log-storage-and-portability) and ADR-0010 for
details.

## A config to start from

Every key is optional; [install.md](install.md#configuration) has the full list.

```yaml
# yaml-language-server: $schema=schemas/config.schema.json
engine:
  type: strands-decider
  device: auto                  # auto | cpu | mlx | mps | cuda (also ROCm)
policies:
  permission: { mode: act, thresholds: { verdict.allow: 0.9 } }
  routing: { mode: act, variant: routing-budget }
routing:
  presets:
    paseo:
      cheap: { model: claude/haiku }
      premium: { model: claude/opus, thinking: high }
pricing:                        # example values; a bare id also matches `claude/haiku`
  haiku: { input: 1, cachedInput: 0.1, output: 5 }
  opus: { input: 5, cachedInput: 0.5, output: 25 }
```
