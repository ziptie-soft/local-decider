#!/bin/sh
# Checks the Orca plugin's npm contents: the manifest, the worker and the code it imports.
# Usage: scripts/check-orca-pack.sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root/packages/orca-plugin"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/local-decider-orca-pack.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
listing=$(npm_config_cache="$tmp/cache" npm pack --dry-run --json | grep '"path"')

status=0
for want in orca-plugin.json src/worker.ts src/core/guard.ts src/launcher/launch.ts \
  src/panel/panel.tsx images/icon.png images/cover.png README.md LICENSE NOTICE; do
  if ! printf '%s\n' "$listing" | grep -q "\"path\": \"$want\""; then
    echo "::error::npm pack is missing $want" >&2
    status=1
  fi
done
if printf '%s\n' "$listing" | grep -q '"path": "test/'; then
  echo "::error::npm pack includes test/" >&2
  status=1
fi
exit "$status"
