# Engines

An engine turns a `/v1/systemone` request (state plus questions) into answer probabilities. The
gateway has a registry of engine descriptors; the config schema, `GET /v1/engines`, the CLI and
the Paseo settings page all read it. Decision architecture is in
[architecture.md](architecture.md); the reasoning behind the registry is in
ADR-0008. Per-model facts and recommendations: [models.md](models.md).

The `strands-decider` engine runs [Strands Decider](https://github.com/strands-labs/strands-decider)
(Apache-2.0, see [NOTICE](../NOTICE)). Its
[launch post](https://strandsagents.com/blog/introducing-strands-decider/) describes the model, and an
[Amazon case study](https://strandsagents.com/blog/amazon-saves-millions-replacing-sonnet-with-strands-decider/)
measures the token and cost savings of a decision model over an LLM.

## 1. Engines

| id | Label | Platforms | Devices | Install | Calibrated | Models |
|---|---|---|---|---|---|---|
| `strands-decider` | Strands Decider | all | Apple Silicon: `auto`, `cpu`, `mlx`, `mps`; Linux: `auto`, `cpu`, `cuda` (NVIDIA or ROCm); else `auto`, `cpu` | `local-decider engine install [--flavor cpu\|mlx\|cuda\|rocm]` | yes | Catalogue in `engines/strands/models.ts`, downloaded from Hugging Face |
| `fastflowlm` | FastFlowLM (AMD NPU) | Linux | none | install FastFlowLM yourself (distribution package or upstream installer); `local-decider engine install --engine fastflowlm` validates and pulls a model | yes | Catalogue in `engines/fastflowlm/models.ts`, pulled with `flm pull` |
| `llama-vulkan` | llama.cpp (Vulkan GPU) | Linux x86_64 | none | Install a Vulkan-enabled `llama-server` yourself on `PATH` or set `tools.llamaServer`; `local-decider engine install --engine llama-vulkan` downloads a pinned d3 GGUF | yes | Catalogue in `engines/llama/models.ts`, pinned GGUF downloads |
| `openai-compatible` | OpenAI-compatible | all | none | nothing to install: start your server | **no** | Discovered from the server's `/models` |
| `lmstudio` | LM Studio | macOS, Linux | none | nothing to install: `lms server start`, load a model | **no** | Discovered from the server's `/models`; defaults `api: chat`, `maxTokens: 8`, `promptSuffix: /no_think` |
| `systemone-remote` | SystemOne Remote | all | none | nothing to install | yes | none; not selectable, pinned to `engine.url` |

- **Selectable** engines (`strands-decider`, `fastflowlm`, `llama-vulkan`, `openai-compatible`) can
  be switched at run time with `local-decider engine use`, `POST /v1/engine` or the Paseo
  settings page.
  `systemone-remote` is configured in `engine:` only.
- **Calibrated** means the engine's probabilities were checked against the policy thresholds.
  `openai-compatible` scores one option token from a general-purpose model's logprobs, so its
  numbers are not calibrated: start in `shadow` mode, read `local-decider stats`, and set
  thresholds from your own data. The Paseo settings page shows an "uncalibrated" badge.
- An engine the host does not support (`fastflowlm` off Linux) is hidden in the engine picker
  unless it is already active, and `GET /v1/engines` reports `supported: false` with a reason.
- **Tags** are the short names in the sidebar and popover (`PyTorch`, `NPU`, `LLM`, `Remote`). The
  gateway sends the active one as `engineTag` in `/health`.

`local-decider engine list` prints the engines and models as the gateway sees them.

`strands-decider` accepts `maxConcurrency` (1-64, `serve --max-concurrency`, strands-decider
0.4.0 or newer). The gateway runs as many engine calls at once as that value, so a fleet of
agents is no longer serialised in front of an engine that can batch. Without it, and for every
other engine, the gateway sends one request at a time. Queue places scale with it: 7 waiting
places beyond the slots. Callers that send `budgetMs` fail open at once when the estimated wait
is longer (see [architecture](architecture.md)). A cold managed engine's load time is not
budgeted, so the first request after a load is admitted and may time out (fail-open).

From strands-decider 0.5.0, `serve` merges concurrent requests for a v1 checkpoint (the 2B and
the gemma4 v1 models) into shared forwards on `cuda`, ROCm included; it never does on CPU, MLX or
MPS. That only matters with `maxConcurrency` above 1: on a Radeon 880M, 8 concurrent 2B requests
took 3.5 s instead of 3.8 s. Upstream also profiles batch sizes at every start, which kept the
engine from ready for 206 s instead of 16 s there with no faster answers, so the gateway passes
`--no-batch-tune` when the managed venv has 0.5.0 or newer. `extraArgs` can opt back in
(`--batch-tune`), turn batching off (`--no-batching`) or let a forward wait for more requests
(`--batch-wait-ms=5`).

The llama Vulkan engine uses llama.cpp's native `/v1/systemone` endpoint with calibrated d3
decision GGUFs. It needs a Vulkan-enabled `llama-server` installed separately; the engine-specific
`engines.llama-vulkan.binary` override takes precedence over `tools.llamaServer`, which takes
precedence over `llama-server` on `PATH`. The gateway does not download the
server binary. Vulkan detection uses `vulkaninfo --summary` and excludes software renderers such
as llvmpipe, lavapipe and SwiftShader. Fedora 44's `llama-cpp` package provides a HIP/ROCm build
(`b6153`), not Vulkan, and is too old for vllm-d3. d3 support landed upstream in build `b11572`
([PR #30383](https://github.com/ggml-org/llama.cpp/pull/30383)); the `/v1/systemone` endpoint
first shipped in `b11361` ([release notes](https://github.com/ggml-org/llama.cpp/releases/tag/b11361),
[PR #29818](https://github.com/ggml-org/llama.cpp/pull/29818)). This engine requires `b11572`
or newer, compiled with Vulkan.

A GGUF can need a newer build than that floor: the Nemotron 3.5 Decision models need `b13209`
([PR #33620](https://github.com/ggml-org/llama.cpp/pull/33620)), set as `minimumBuild` on their
pinned entry in `engines/llama/models.ts`. Before every launch of `llama-server`, automatic
restarts included, the gateway reads `llama-server --version` with the engine's filtered
environment (no gateway token or `tokenEnv` secrets). The answer is cached per binary until its
size, mtime, ctime, inode or device changes, so a replaced binary is read again on the next
launch. A build below the configured model's minimum fails the start with
`outdated-engine` (`llama-server b12359 is too old for nemotron-decision-8b-q4_k_m: it needs
llama.cpp ≥ b13209`), which `/health` and `local-decider doctor` show with the upgrade hint. A
version it cannot parse does not block the start. An attached server (`engines.llama-vulkan.url`)
is not checked; when it lacks `/v1/systemone`, the decision error names the model's minimum build.

The gateway starts `llama-server` with `--cors-origins localhost`. From `b12359`
([llama.cpp 1.0.0](https://github.com/ggml-org/llama.cpp/releases/tag/v1.0.0)) that rejects
cross-origin browser requests with 403; older builds only withhold the CORS headers, so the request
still runs. Use `b12359` or newer. `/v1/systemone` answers from `b12110` and `b12359` match within
0.005 on the same GGUF. The 1.0.0 FP8 KV cache (`-ctk/-ctv f8_e4m3`) aborts at startup on the
Vulkan backend, so the engine keeps the default f16 cache.

### CPU: set `engines.llama-vulkan.gpuLayers: 0`

The Vulkan-enabled build (`b11572` or newer) is still the supported one; `gpuLayers: 0` only keeps
the layers off the GPU.

The Vulkan probe does not gate selection. An explicit selection only needs a `llama-server` binary
(or `engines.llama-vulkan.url`), the model on disk and enough memory. `hasVulkanDevice` only
produces a warning in `engine install --engine llama-vulkan`, and `vulkaninfo` feeds the automatic
ranking only. The warning reads `<binary> lists no Vulkan device; a Vulkan build is required`. The
gateway passes `gpuLayers` straight to `llama-server` as `-ngl`, so `0` keeps the layers off the
GPU:

```yaml
engines:
  llama-vulkan:
    gpuLayers: 0
```

Measured on an AMD Ryzen AI 9 365 w/ Radeon 880M with the Vulkan build of `llama-server` `b12110`
and `-ngl 0`, so this was a Vulkan build with no layers offloaded, not a build compiled without
Vulkan. `local-decider bench --engines llama-vulkan:kev-0.8b-q8_0 --sizes 256 --runs 3`: load
1.1 s, 256-token p50 225 ms and p95 308 ms. A llama.cpp build without Vulkan was not tried, and
there is no GPU run to compare against, so no speed-up or slow-down is claimed.

### Configure an OpenAI-compatible server

In Paseo, open the engine settings, enter the API base URL, choose **Find local servers** to
inspect common local endpoints, then **Find models** to query the selected URL. Select a returned
model or type its id, press **Save**, and press **Use** separately to activate the engine. Saving
does not change the active engine. LM Studio is the recommended local server to start with; choose
the dedicated `lmstudio` engine for its chat and logprob defaults.

The CLI provides the same save and activation steps, including when the gateway is stopped:

```sh
local-decider engine configure lmstudio --url http://127.0.0.1:1234/v1 --model qwen3-1.7b
local-decider engine use lmstudio qwen3-1.7b
```

Use `openai-compatible` for other compatible servers. If a server needs authentication, pass
`--token-env NAME` (or set the optional token environment variable in Paseo). Only the environment
variable **name** is stored; never put the token itself in the form or config. Omitting
`--token-env` clears a previously saved name. With no name, `lmstudio` uses LM Studio's own
`LM_API_TOKEN` variable when it is set; leave it unset if the server has authentication off.

LM Studio generates its tokens; there is no default value. When **Require Authentication** is on
(LM Studio 0.4.0 or newer):

1. In LM Studio, open **Developer > Server Settings > Manage Tokens** and create a token. Copy it;
   it is shown once.
2. Set it as `LM_API_TOKEN` in the environment the gateway runs in (shell profile, mise env or a
   secret manager), or under another name and pass that name with `--token-env`.
3. Restart the gateway. A refused probe names these steps in the engine's status.

See [LM Studio: Authentication](https://lmstudio.ai/docs/developer/core/authentication).

The effective default file is `~/.config/local-decider/config.yaml`; `LOCAL_DECIDER_CONFIG_DIR`
can select another config directory. Connection edits are validated and applied by a running
gateway as soon as the file changes, so no restart is needed. When an engine id matches
`engine.type`, the connection belongs in the primary `engine:` block, which takes precedence over
`engines.<id>:`. Otherwise it belongs under `engines.<id>:`. The saved `selection` determines which
engine and model are active; use `local-decider engine use` to change it.

## 2. How an engine plugs in

Each engine is one `defineEngine({...})` descriptor (`packages/gateway/src/engines/descriptor.ts`),
listed in `ENGINES` in `engines/registry.ts`. Nothing else names the id.

| Field | Read by |
|---|---|
| `id`, `configSchema` | The `engine:` discriminated union and the `engines:` per-engine options map in `config.yaml`, and the generated JSON Schema. The schema is a `z.strictObject` with `type: z.literal(id)` and a required `model`. |
| `label`, `description`, `tag(config, host)` | `GET /v1/engines`, the Paseo settings page, `/health` (`engineTag`) |
| `selectable`, `pinned(config)` | Switching: `selection`, `POST /v1/engine`, `engine use`. A pinned engine ignores `selection`. |
| `supports(host)` | `supported` and `unsupportedReason` in `GET /v1/engines`; `engine install` refusing an unsupported host; which tool paths are listed |
| `devices(host)` | The device picker and `--device` |
| `calibrated` | The "uncalibrated" badge |
| `models`, `modelsPresent`, `downloadSteps` | The model list, the installed check and the Download button. An engine with no `downloadSteps` has no Download action. |
| `validation` | `capabilities.validate`, the Validate button and `POST /v1/engines/validate`; `onStart` also runs it when the gateway starts |
| `create(config, ctx)` | Builds the `Engine` object the decider talks to |

The gateway's `/v1/engines` payload carries these fields and the Paseo plugin reads them, so a
new engine appears in the settings page without a plugin change. An older gateway that lacks the
new fields is read with defaults (tag = id, supported, calibrated).

## 3. Adding an engine

1. Create `engines/<id>/index.ts` exporting `defineEngine({...})`. The `configSchema` must be a
   `z.strictObject` with `type: z.literal('<id>')` and defaults for every field except `model`.
2. Add it to `ENGINES` in `engines/registry.ts`.
3. Run `pnpm --filter @ziptie-soft/local-decider schemas` to regenerate the JSON Schemas.
4. Add a row to the table in section 1. A test fails if an `ENGINES` id is missing from it.
5. Add tests next to `test/registry.test.ts` and `test/engines/`.

### Integration test runbook

`mise run test:integration` runs six real-model cases (turn outcome, command risk, permission)
against a live engine. CI does not run it; run it by hand after changing an engine adapter, the
state building or a prompt:

```sh
# terminal 1: start the engine from the managed venv
~/.local/share/local-decider/venvs/strands-decider/bin/strands-decider serve \
  StrandsAgents/strands-decider-2B-qwen3.5-v1-2610 --host 127.0.0.1 --port 8791 --device cpu --no-warmup
# terminal 2: wait until it reports ready, then
LOCAL_DECIDER_IT_ENGINE_URL=http://127.0.0.1:8791 mise run test:integration
```

Without `LOCAL_DECIDER_IT_ENGINE_URL` the cases are skipped. A failure on a borderline
probability usually means the model, not the code; compare with the fixture eval
([policies.md](policies.md#fixtures-and-the-ci-gate)).

Rules: command-line arguments come only from validated config, never from a request. Bind
spawned servers to `127.0.0.1`. Fail open. Runtime data goes under
`~/.local/share/local-decider/`. A managed binary also needs a path entry in `toolchain.ts` so the
settings page can show and override it.

## 4. Adding a model

Append a `ModelDescriptor` to the engine's `models.ts`: `id`, `engine`, `label`, `downloadGb`,
`memoryGb` (host or CPU memory), optional `gpuMemoryGb` (used for `mlx`, `mps` and `cuda`),
`latencyHint`, `recommended`, optional `quality` and `source`. `artifacts` is interpreted by the
engine: for `strands-decider` it lists Hugging Face repos, adapter first. A model that does not fit
within 80% of the machine's memory is listed but cannot be selected. Per-model facts and
recommendations: [models.md](models.md). Add the new model to its table too; a test fails when a
catalogue model is missing.

**Strands v2 checkpoints** (`strands-decider-<size>-gemma4-v2-2611`, `generation: 2` in the
catalogue) use the transformers backend, not MLX: `device: mlx` fails the start with a clear
reason, `auto` never resolves to MLX and the selector offers them on CUDA, MPS and CPU only. Only
E2B v2 is on Hugging Face (2026-11-21), pinned together with the upstream-recorded base revision,
and it is not recommended by default. `serve` queues requests and answers 503 after
`--queue-timeout`; the gateway reports that as `engine busy (503)`, fails open and does not count
it as an engine failure or restart. The same holds for `systemone-remote` and
`openai-compatible`: busy and other HTTP errors never flip them to `failed`.

## 5. macOS and Linux defaults

- **Apple Silicon.** `engine install` picks the `mlx` flavour. With `device: auto` the gateway
  passes `--device mlx` when the managed venv contains `mlx_lm`; otherwise it omits the flag and
  strands-decider picks `cuda`, then `mps`, then `cpu`. Set `device: mps` or `cpu` to force
  either; `mps` works with the `mlx` or `cpu` flavour. Measured warm p50 for the 2B model on an M5
  Pro: MLX 66 ms, MPS 180 ms, CPU 1.1 s.
- **Memory.** On a 48 GB Mac the default budget (80%, 38.4 GB) fits models up to 12B in bf16 but
  not 26B-A4B.
- **Linux.** `auto` lets strands-decider pick `cuda` or `cpu`. `engine install` without `--flavor`
  picks the flavor from the hardware, also for an explicit config: `cuda` for an NVIDIA GPU,
  `rocm` for an AMD GPU, else `cpu`. It prints the flavor, why, and how to override;
  `--flavor` always wins. ROCm torch (`whl/rocm7.2`) reports the GPU as `cuda`, and installing a
  GPU flavor switches a configured `cpu` device to `cuda` on purpose, with a printed notice,
  because asking for a GPU build means using the GPU (`--flavor cpu` forces `cpu`). The
  gateway detects ROCm from `/dev/kfd` and the first `gfx` agent in `rocminfo`; gfx1150
  (Radeon 880M/890M) needs no `HSA_OVERRIDE_GFX_VERSION`. FastFlowLM needs an AMD XDNA2 NPU
  and is not offered elsewhere.
- **Long states on RDNA3.5.** `TORCH_ROCM_AOTRITON_ENABLE_EXPERIMENTAL=1` made states of about
  3k tokens 20–25% faster on a Radeon 880M and changed short ones within noise. It is optional.
  The engine child inherits `TORCH_*` variables from the gateway, so set it on the service, for
  example with `systemctl --user edit local-decider` and
  `[Service]` / `Environment=TORCH_ROCM_AOTRITON_ENABLE_EXPERIMENTAL=1`, then
  `local-decider gateway restart`.
- **launchd.** On macOS `local-decider gateway start` installs a LaunchAgent with `PATH`, `HOME`
  and the data-directory variables set, and reads tokens from `~/.config/local-decider/env` if it
  exists. Restarting uses `launchctl kickstart -k`.

## 5a. Automatic selection and fallback

`selection.mode: auto` lets the gateway choose the engine. Without it, the `selection` you saved
(or `engine.type` and `model`) is what runs, and nothing switches on its own.

```yaml
selection: { mode: auto }
```

**The ladder.** The gateway probes the host (AMD XDNA NPU, NVIDIA, Vulkan, Apple MLX and MPS) and
ranks the candidates, best first: AMD NPU (`fastflowlm`), NVIDIA CUDA or AMD ROCm (both
`strands-decider` on a GPU torch build), **Vulkan GPU (`llama-vulkan`)**, Apple MLX, Apple MPS.
**The CPU is never picked automatically** (code `too-slow`): Strands on the CPU takes about 5.5 s
for a typical request and larger models longer, past every live budget (hooks give up after
1.5 s, routing after 2 s, Paseo permissions after 10 s). It is never a fallback either, and a
default benchmark skips it. You can still choose it by hand (`engine use`, the settings page) for
the background turn-outcome check, and `engine install` still sets it up when nothing else runs.
On a machine with no NPU or GPU, automatic mode picks nothing and live decisions fail open.
Only calibrated engines are eligible, so `openai-compatible` and `lmstudio` are never chosen
automatically. A probe that cannot tell reports `unknown`, which does not count as available. The
ranking appears as `recommendation` in `GET /v1/engines`, apart from the active engine, and
`engine install` uses it to pick what to install and print why. An explicit config skips the
ranking but still probes the hardware for the strands-decider flavor (above).

**Fallback.** In auto mode only, an infrastructure failure of the active engine (it fails to
start or dies, not a low-confidence answer) moves the gateway to the next installed, eligible
candidate:

- The failed engine is stopped before the replacement starts, so only one default-model engine
  is loaded at a time.
- Nothing is downloaded during a decision. A candidate whose model is missing is skipped.
- Decisions fail open while the replacement loads. Decision caches are cleared on every switch.
- The failed candidate cools down for 30 s, doubling per repeated failure up to 15 min. A
  candidate that stayed healthy for 5 min starts again from 30 s. When the cooldown ends the
  gateway retries the higher-ranked engine, so it recovers without flapping.
- A hung engine (alive, but three decisions in a row hit the timeout and `/health` is silent)
  restarts first, through the normal crash budget. Fallback starts only once that budget runs
  out and the engine is `failed`; outside `auto` nothing falls back.
- `systemone-remote` retries a transport error or HTTP 500/502/504 twice (250 ms, 500 ms) and
  flips to `failed` only when `/health` is also silent; `openai-compatible` retries transport
  errors only (never a 5xx) and flips only when they persist.
- `GET /v1/engines` reports `active.selectionMode` (`auto` or `manual`) and, while a fallback is
  in effect, `active.fallback` with the `reason` and `retryAt`.

**A manual selection always wins.** Choosing an engine with `engine use`, `POST /v1/engine` or the
settings page saves a manual `selection` and leaves auto mode. A manual selection never falls
back. Setting `selection: { mode: auto }` in `config.yaml` turns auto mode back on.

`POST /v1/engine/mode` with `{"mode": "auto"}` or `{"mode": "manual"}` flips the mode at run time
and persists it. Going manual keeps the engine, model and device that are running. The settings
page drives it with the "Automatic" option of its Engine select. `active.fallback` also carries the
failed `engine` and `device`, and each ranking candidate has a stable `code` (`available`,
`no-hardware`, `not-confirmed`, `unsupported-platform`, `no-memory`, `uncalibrated`, `too-slow`).

**A decision's own model stays out of all of this.** A policy can have its own engine and model
(`policies.<id>.selection`, [models.md](models.md#6-switching-the-model-for-one-decision)). Automatic
selection, the ranking and the fallback above concern the default model only: an own model is never
chosen automatically, never ranked and never a fallback candidate, and its failures never count
against the default model's crash budget. When the default model changes, whether by you or by a
fallback, it keeps its memory and a decision's own model that no longer fits next to it becomes
unavailable (the config is not changed). What answers meanwhile is that decision's `fallback`
setting.

## 5a1. When the engine does not start

A supervised engine that exits is classified from its exit code and the last lines of its output
(secrets redacted, the home directory shown as `~`). `GET /health` reports the result next to
the older `detail` string:

```json
{
  "status": "down",
  "engineState": "failed",
  "detail": "engine exited (code 2): strands-decider rejected --no-batch-tune, which engine.extraArgs in config.yaml adds; not restarting (a usage error): ...",
  "engineError": {
    "kind": "unknown-option",
    "message": "strands-decider rejected --no-batch-tune, which engine.extraArgs in config.yaml adds",
    "hint": "remove --no-batch-tune from engine.extraArgs in ~/.config/local-decider/config.yaml; or upgrade strands-decider 0.3.1.dev2 -> 0.5.0: local-decider engine install",
    "command": "local-decider engine install",
    "flag": "--no-batch-tune",
    "flagSource": "config",
    "exitCode": 2,
    "restarts": 0,
    "logPath": "~/.local/share/local-decider/logs/engine-strands-decider.log"
  },
  "engineWarnings": [
    { "kind": "outdated-engine", "message": "...", "hint": "...", "command": "local-decider engine install" }
  ]
}
```

| `engineError.kind` | Meaning | Usual fix (`hint`, `command`) |
|---|---|---|
| `unknown-option` | The engine rejected a flag. `flagSource` says whether `engine.extraArgs` (`config`) or the gateway passed it | Remove the flag from `engine.extraArgs`, or `local-decider engine install` |
| `outdated-engine` | The managed venv is older than the version this gateway pins and rejected a gateway flag, or `llama-server` is older than the configured GGUF needs | `local-decider engine install`; for llama.cpp, a newer release |
| `missing-executable`, `missing-module` | No engine binary, or the venv cannot import a package | `local-decider engine install` |
| `device-unavailable` | The device does not exist here (CUDA on macOS, MPS or MLX off macOS) or the installed torch cannot use it | `local-decider engine use strands-decider <model> --device mlx` (macOS, a v1 model and a venv with mlx_lm), `--device mps` (other Macs) or `--device cpu`; on Linux also `engine install --flavor cuda` (or `rocm`) |
| `model-not-found` | The weights are not downloaded or the model id is wrong | `local-decider engine install --model <model>` |
| `port-in-use`, `out-of-memory`, `start-timeout`, `crashed` | Bind conflict, memory, slow start, anything else | See `hint` and the engine log |

The gateway checks the obvious cases before it launches anything: a device the OS lacks, or a
CUDA device on a CPU-only torch, fails the start at once with `device-unavailable` and the fix.
It never suggests CUDA or ROCm on macOS, and never saves them there: `engine use`, the settings
pages and `engine install` refuse a `cuda` device or flavor on macOS, and a gateway that starts on
macOS with a `cuda` device in config.yaml (saved by an older version) moves it to `mlx` (a v1
model with mlx_lm in the venv), `mps` (other Apple Silicon setups) or `cpu` (Intel), and logs it.

Restarts back off as before (2, 4, 8, 16, 32 s, at most five in a row). A usage error (exit 2,
`unknown-option` or `outdated-engine`) is never restarted: the same argv fails the same way, so
the engine goes `failed` at the first exit and decisions retry it only once the install changed.
Other failures a restart cannot fix (`missing-*`, `device-unavailable`, `model-not-found`) stop
the loop after three identical exits: the engine stays `failed` (`/health` `status: down`) with
the classified error instead of flapping. Decisions retry those after the install changed
(`local-decider engine install` also restarts a running gateway's engine) or after a cooldown of
10 minutes that doubles each time the retry fails the same way (up to 6 hours). Flags in
`engine.extraArgs` that the managed strands-decider predates (`--no-batch-tune` before 0.5) are
left out of its argv, with an `unsupported-arg` warning, so they cannot stop it from starting.
Every start, exit (code or signal) and restart is logged, with a timestamp, to the engine log and
to `gateway.log`. An explicit load (the panel's Load, `POST /v1/engine/load`) retries at once,
and a config.yaml edit that changes the engine restarts it.

`engineWarnings` lists setup problems that do not stop the engine:

| Kind | Meaning |
|---|---|
| `outdated-engine` | The managed venv is older than the pinned strands-decider |
| `unsupported-arg` | `engine.extraArgs` (or `engine.maxConcurrency`) needs a newer strands-decider than the venv has; left out until you upgrade |
| `redundant-arg` | `engine.extraArgs` repeats a flag the gateway already passes (`--no-batch-tune` on a GPU, `--no-warmup` on CPU) |
| `device-mismatch` | The configured device cannot run on this OS or torch build |

`local-decider doctor` prints all of this with the fix for each line, even when the gateway is
down (it then checks config.yaml, the venv and the OS by itself), followed by the last lines of
the engine log. `local-decider gateway status` adds the reason and fix under the raw health, and
`local-decider config check` reports the device and flag problems of a valid config. The Orca,
Paseo and pi plugins and the Claude Code session-start hook show the same reason and fix; older
gateways without these fields still show `detail`.

### One-click fixes

Each `engineError` and warning carries the ids of the fixes the gateway can apply itself, and
`/health.engineActions` lists them with a label and description (`{id, label, description}`):

| Id | What it does |
|---|---|
| `upgrade-engine` | Same as `POST /v1/engine/upgrade` (managed venv only) |
| `restart-engine` | Restarts the engine on a fresh toolchain and clears the failure (offered with any `engineError`) |
| `set-device:<mps\|cpu\|...>` | Switches the engine to that device, as `engine use ... --device` does |
| `remove-extra-arg:<flag>` | Removes the flag from `engine.extraArgs` in config.yaml and restarts the engine |

`POST /v1/engine/fix {"action": "<id>"}` (control token) applies one; it answers 409 for an id
the gateway does not offer right now, so a client can never ask for anything else.
`GET /v1/doctor` (control token) returns what `local-decider doctor` prints, as JSON:
`{findings: [{level, message, fix?}], log: [...], actions: [...]}`. The Orca panel and the Paseo
plugin show these as buttons (each fix, and **Run diagnostics**); pi has `/local-decider doctor`
and `/local-decider fix <id>`.

### Keeping the managed engine current

Upgrading the gateway does not touch the managed venv
(`~/.local/share/local-decider/venvs/strands-decider`). When the pin moves past it:

- The gateway passes version-gated flags (`--no-batch-tune`, `--batch-tune` from 0.5,
  `--max-concurrency` from 0.4) only when the managed venv's version has them, so an old venv
  still starts. A strands-decider on PATH is assumed current.
- `/health` warns with `outdated-engine`; `local-decider engine install` upgrades it. The install
  keeps the venv's flavor when you pass the same `--flavor` (the gateway's upgrade reads it from
  the installed torch and MLX packages).
- `engine.autoUpgrade: true` upgrades at gateway start. `POST /v1/engine/upgrade` (control token;
  the Orca panel's "Upgrade engine" uses it) does the same on demand and reports progress in
  `/health.engineUpgrade` (`state: running|done|failed`, `from`, `to`, `message`; uv's output goes
  to `logs/engine-upgrade.log`).

Every install that changes the strands-decider version or the flavor is atomic: uv builds a new
relocatable venv next to the live one (`strands-decider.staging`), the gateway checks it, then
swaps it in with two renames and restarts a running engine before the old venv is deleted. A failed
download or build leaves the working venv untouched; an interrupted swap is repaired by the next
install. With the same version and flavor, `engine install` runs `uv sync` in place as before. One
install runs at a time (`strands-decider.lock`). Only the managed venv is ever changed; a
strands-decider on PATH is yours to upgrade. The gateway runs the `uv` it resolved (`tools.uv`)
with the engine environment allowlist plus `UV_*` variables, never its own tokens. `uv sync` gets
`--default-index https://pypi.org/simple`, the index `uv.lock` records, so an `index-url` mirror in
`uv.toml` or `UV_INDEX_URL` cannot make uv drop the lock and re-resolve it (wheels come from the
URLs in the lock). When `uv sync` fails, the error repeats uv's reason for re-resolving, if any.

`autoUpgrade` is off by default: a CUDA or ROCm venv downloads about 3 GB, an offline or proxied
machine cannot reach PyPI or the PyTorch index at start, and the engine keeps working on the old
version meanwhile. Turn it on where downloads are cheap and the indexes are reachable.

## 5b. Model families and the recommendation

The gateway compares runtimes of **one model family** and never switches the family on its own.

**Families.** A family is a verified upstream base checkpoint, so the same model stored for
different runtimes counts as one. The gateway only groups models whose base it has checked at the
source; every other model, including discovered ones, is its own family of one and is never ranked
against anything else. Models served by `openai-compatible` and `lmstudio` have no family.

| Family | Models | Source of the base checkpoint |
|---|---|---|
| `vllm-sr/d3-lite` | FastFlowLM `d3:lite`; llama.cpp `d3-lite-q8_0` | FastFlowLM `D3-Lite-NPU2/config.json` `base_model`; Hugging Face `ggml-org/vllm-d3-lite-GGUF` card `base_model` |
| `vllm-sr/d3-nano` | FastFlowLM `d3:nano`; llama.cpp `d3-nano-q8_0` | `D3-Nano-NPU2/config.json`; `ggml-org/vllm-d3-nano-GGUF` |
| `vllm-sr/d3-mini` | FastFlowLM `d3:mini`; llama.cpp `d3-mini-q4_k_m` and `d3-mini-q8_0` | `D3-Mini-NPU2/config.json`; `ggml-org/vllm-d3-mini-GGUF` |
| `vllm-sr/d3-flash` | llama.cpp `d3-flash-q4_k_m` | `ggml-org/vllm-d3-flash-GGUF` |

Each source is cited in a comment next to the model in its engine's `models.ts`; add a family
member only after checking the same way. Each model also carries its weight format (`Q4_K_M`,
`Q8_0`, or `FLM` for FastFlowLM), shown next to its results.

**The rule.** Within the family you use (the family of the selected model, or the preferred one
below), the runtimes are ranked like this:

1. A runtime counts only with a **fresh, non-provisional** measurement. The number is the p50 at
   1,024 tokens.
2. The fastest wins. A **close call**, within 10%, goes to the dedicated runtime (the NPU), then to
   the one with the steadier (lower) p95, then to the ladder order from
   [5a](#5a-automatic-selection-and-fallback).
3. A measurement counts as **unmeasured** when it is out of date or provisional (fewer than 3
   runs). An unmeasured runtime keeps its ladder slot until it is measured again.
4. A runtime whose latest benchmark **failed** goes behind the ranked ones, and stays a last-resort
   fallback inside the family.
5. With nothing measured, the ladder alone decides, as before.

Where a runtime has several quantisations of the family (llama.cpp d3-mini with `Q4_K_M` and
`Q8_0`), the faster measured one is used, else the catalogue's recommended one.

**Staleness.** A record is **out of date** when the runtime version it was taken on changed (the
FastFlowLM version, the llama.cpp build, or the strands-decider and torch versions) or the model
files changed (a file size and modification stamp for FastFlowLM, the model's checksum for
llama.cpp, the Hugging Face revision for strands-decider). Out-of-date numbers stay visible in the
Paseo plugin with an "Out of date" label, but do not rank anything until you benchmark again.
While a stamp has not been read yet, a record counts as unknown: shown, not ranked. Reading
`GET /v1/engines` never waits for a stamp.

**This machine only.** Every record carries a hardware fingerprint: platform, CPU model, memory
(in GB) and the evidence for the NPU, NVIDIA, Vulkan and Apple capabilities. A record with another
fingerprint is ignored completely, so copying `benchmarks.json` to another computer does nothing.
A driver update that changes the evidence text, such as the NPU driver name, also orphans old
records; benchmark again.

**The preferred family.** In automatic mode the gateway keeps the family you prefer in the saved
selection (`selection.family` in `config.yaml`), and re-ranks its runtimes whenever new results
arrive:

```yaml
selection: { mode: auto, family: vllm-sr/d3-mini }
```

`POST /v1/engine/mode` takes `{"mode": "auto", "family": "vllm-sr/d3-mini"}`; without `family` it
keeps the family of the running model. An unknown family is rejected with 400, and `family` with
`manual` is a 400 too. An unknown family in `config.yaml` is ignored when ranking. Picking an
engine by hand saves a manual selection, and the family follows from its model.
`recommendation.machine` in `GET /v1/engines` carries the result: the family, the best runtime,
the runner-up, why (`fastest-measured`, `tie-dedicated`, `tie-steadier`, `tie-ladder`,
`only-measured`, `estimated`, `only-option`), and whether it is partial or out of date.

**While a benchmark runs.** The gateway holds the engine for the job (see
[benchmarks](benchmarks.md#benchmark-your-machine)):

- Decisions **fail open** with the error `engine benchmark running`: hooks get no answer and
  continue as if the gateway were down. The decision cache is cleared when the run starts.
- Those fail-open decisions are excluded from the statistics.
- `POST /v1/engine/mode`, `POST /v1/engine`, and config changes to the selection, engines or tool
  paths **cancel** the job. Engine load, unload, lifecycle, paths and connection changes are
  refused with 409 until it ends.
- The run never touches the fallback bookkeeping and never writes `config.yaml`. When it ends or
  is cancelled, the previous selection is put back: in automatic mode the gateway re-ranks with the
  new results, so it may land on a faster runtime of the same family; in manual mode the same
  engine, model and device return.

## 6. openai-compatible: prompt mapping and caveats

The engine asks an OpenAI-style server to answer with exactly one option label, then reads the
probability of each option's first token from the response logprobs and normalises them into the
`/v1/systemone` answer. Anything that returns `top_logprobs` works: LM Studio, Ollama,
llama-server and `mlx_lm.server` (recipes in [install.md](install.md#openai-compatible-servers)).

- `api: chat` (default) sends a system and a user message and sets `logprobs: true` with
  `top_logprobs`. `api: completions` sends a plain prompt with `logprobs: <topLogprobs>`.
- `maxTokens` defaults to 1. Servers that emit no logprobs for one token need 8 plus a
  `promptSuffix`.
- `topLogprobs` defaults to 10 (2 to 20). `mlx_lm.server` rejects values above about 10.
- `extraBody` is merged into the request body first, so the engine's own fields win. Use it for
  server-specific switches, for example `chat_template_kwargs: { enable_thinking: false }` on
  `mlx_lm.server`.
- Options whose tokens are missing from the top logprobs make the engine refuse to answer when
  covered probability falls under `minCoverage` (default 0.5); the decision then fails open.
  `maxOptions` caps how many options one question may have.
- The token named by `tokenEnv` is sent only over `https` or to a loopback host. Redirects are
  refused. Error text has the token masked.
- Models are not downloaded by the gateway. `GET /v1/engines` lists the model ids the server
  reports at `/models`, with no sizes, and the configured model first. If the server is down, only
  the configured model is listed.
- **Accuracy.** The probabilities come from a general model's next-token distribution, not a
  tuned decision head. Treat them as uncalibrated, and measure with `local-decider stats` before
  you let a policy `act` on them.

Measured on an M5 Pro with Qwen3-1.7B 4-bit:

| Server | Result |
|---|---|
| `mlx_lm.server` | Chat and completions return logprobs at `max_tokens: 1`. The default template starts a `<think>` block; `chat_template_kwargs.enable_thinking: false` fixes it. `/no_think` alone does not. |
| LM Studio | With `max_tokens: 1` the chat and completions routes return `logprobs: null`. Chat needs `maxTokens: 8` and `promptSuffix: "/no_think"`. The completions route generated text but still no logprobs. `enable_thinking: false` did not suppress reasoning. |

**LM Studio limitation.** Only the GGUF build of `qwen3-4b-instruct-2507` gave usable logprobs
here. MLX models served by LM Studio return `null` logprobs, so the decision fails open. Load that
GGUF model, or use `mlx_lm.server` for MLX models.

The gateway does not start or stop LM Studio; start the server yourself.
