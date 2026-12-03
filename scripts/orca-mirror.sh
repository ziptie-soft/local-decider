#!/bin/sh
# Commits packages/orca-plugin at the repository root of the orphan `orca-plugin` branch, so Orca
# can install it from Git: Orca's Git install and the community catalog read orca-plugin.json at
# the root of a commit and cannot take a subfolder. The release workflow pushes the commit to the
# `orca-plugin` branch and tags it vX.Y.Z, the tag the community catalog lists and a plain
# `orca plugin install ziptie-soft/local-decider` picks.
# Prints the new commit's SHA; writes nothing to the work tree, the index or any ref.
# Usage: scripts/orca-mirror.sh <source-commit> [parent-commit]
set -eu

source=${1:?usage: orca-mirror.sh <source-commit> [parent-commit]}
parent=${2:-}
plugin=packages/orca-plugin

tmp=$(mktemp -d "${TMPDIR:-/tmp}/local-decider-orca-mirror.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM

# A scratch index: what the plugin's npm `files` ship, plus package.json, which the worker reads.
GIT_INDEX_FILE="$tmp/index"
export GIT_INDEX_FILE
git read-tree "$source:$plugin"
git rm -r -q --cached --ignore-unmatch -- test tsconfig.json .gitattributes
tree=$(git write-tree)

version=$(git show "$source:$plugin/orca-plugin.json" | sed -n 's/^  "version": "\([^"]*\)".*/\1/p')
if [ -z "$version" ]; then
    echo "::error::orca-mirror.sh: no version in $plugin/orca-plugin.json at $source" >&2
    exit 1
fi

message="orca-plugin v$version from $(git rev-parse "$source^{commit}")"
if [ -n "$parent" ]; then
    git commit-tree "$tree" -p "$parent" -m "$message"
else
    git commit-tree "$tree" -m "$message"
fi
