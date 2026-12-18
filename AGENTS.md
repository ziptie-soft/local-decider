# local-decider — agent instructions

Instructions for AI coding agents working in this repository. Humans: see `README.md` and
`docs/`.

pnpm monorepo, TypeScript (TS 7, `@tsconfig/strictest`), Node >= 24. Sources run directly under
Node's type stripping, so use erasable syntax only (no `enum`, no parameter properties, no
namespaces) and import relative files with their `.ts` extension.

## Setup

`mise trust && mise install && mise run setup`. mise pins node, pnpm, uv, the linters and the
fff/ripwire MCP servers (`.mcp.json`). Never use corepack. Install packages with `pnpm`; the
workspace refuses versions younger than 3 days (`minimumReleaseAge`). A local registry mirror is
fine when `pnpm-workspace.yaml` declares its `serverType` under `registries` (the pnpr mirror is
there), so its tarball URLs stay out of `pnpm-lock.yaml`; `mise run lint:lockfile` fails on any
tarball URL off registry.npmjs.org.

## Layout

- `packages/core` — types, `/v1/systemone` client, policy schema and loader, redaction,
  truncation, decision cache. No runtime I/O beyond `fetch`.
- `packages/gateway` — the local service, engine adapters, MCP server, `local-decider` CLI.
- `packages/hooks` — the Claude Code and Codex hook handlers, thin clients of the gateway.
- `packages/paseo-plugin` — the Paseo plugin, a thin client of the gateway. Clients never run
  models in-process.
- `packages/pi-plugin` — the pi extension, a thin client of the gateway.
- `packages/launcher` — finds, installs and starts the gateway for the plugins.
- `packages/orca-plugin` — the Orca plugin. Orca runs `src/worker.ts` straight from the plugin
  folder with no install step, so it imports only `node:` modules. `src/core/` and
  `src/launcher/` are vendored copies that a test keeps identical to their sources: change the
  source package, never the copy. The Orca worker gets an allow-listed environment (PATH, HOME,
  locale, tmp, XDG_RUNTIME_DIR and a few others), so `LOCAL_DECIDER_*` variables, tokens and
  shell-rc variables never reach it. Take configuration from plugin settings and the token from
  Orca's secret store (`secrets:own`), and don't tell Orca users to set environment variables.
  Every host call is a literal `orca.host.call('name')` so `orca plugin validate` can check it.
  Hooks decide before any other awaited host call.
  Orca's Git install reads `orca-plugin.json` at a commit's root and cannot take a subfolder: the
  root `orca-plugin.json` is a copy with paths into `packages/orca-plugin` (a test keeps it in
  step), and releases are committed at the root of the `orca-plugin` branch and tagged `vX.Y.Z`
  (`scripts/orca-mirror.sh`), which the community catalog lists. The git tree must hold no
  symlink (`mise run lint:symlinks`): Orca refuses the install.
- `policies/` — default policy YAMLs. `docs/` — human-facing docs.
  Research notes, reviews and ADRs stay local in the git-ignored `docs/research/`,
  `docs/review/` and `docs/adr/`.

Workspace packages export a `source` condition pointing at `src/`; tests and `mise run gateway`
run with `--conditions=source`, builds resolve `dist/`.

## Commands

- `mise run check` — lint, typecheck, Markdown, workflow lint/pins/zizmor, shellcheck,
  complexity (`cccc.toml`), fallow, build and test. Run before declaring work done.
- `pnpm -r build`, `pnpm -r test`, `pnpm -r typecheck`, `pnpm lint`, `pnpm fmt`.
- `mise run gateway` — run the gateway from source.

## Conventions

- Commits follow Conventional Commits (`<type>(<scope>)!?: <description>`), one
  line. GitHub enforces it; release-please derives versions from it.
  A commit touching only `policies/` does not reach the changelog (release-please has no
  `additional-paths`): also touch a `packages/gateway` file, or release by hand.
- Every host plugin devDepends on `@ziptie-soft/local-decider` (`workspace:*`) and runs a
  contract test against it (`@ziptie-soft/local-decider/testing`), so release-please's
  node-workspace plugin releases each plugin with the new gateway pin on every gateway release;
  keep both.
- Keep functions under the `cccc.toml` ceilings by splitting them; don't raise the ceilings.
- Workflows: pin every `uses:` to a full commit SHA with a `# vX.Y.Z` comment, keep
  `permissions` minimal per job and set `timeout-minutes`.
- Security: agent prompts and tool inputs are untrusted data. The gateway never executes
  anything derived from them, binds to 127.0.0.1 by default, and never logs tokens. Clients
  never pass the gateway token to a child process environment (the launcher copies its env to
  `gateway ensure`), a panel request or a notification. Redact
  secrets before sending state to an engine or writing the shadow log.
- Runtime data (venvs, models, logs) lives under `~/.local/share/local-decider/`, never inside a
  plugin directory.
- Harness hooks fail open: if the gateway is down or slow, return the harness's default
  behaviour.
- Search files and content with the fff MCP; navigate symbols and check impact with ripwire.
- Changing state building, redaction, truncation, criteria or questions needs
  `mise run eval:record` with the reference model; the eval gate fails on stale recordings.
