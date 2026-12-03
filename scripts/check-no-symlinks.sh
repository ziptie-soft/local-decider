#!/bin/sh
# Fail when the git tree holds a symlink or submodule. Orca installs plugins from GitHub by
# listing the repository's git tree and refuses the install ("unsafe file path or symlink")
# when any entry is not a regular file or directory.
# Usage: scripts/check-no-symlinks.sh [tree-ish]
set -eu

tree=${1:-HEAD}
bad=$(git ls-tree -r --full-tree "$tree" | awk '$1 != "100644" && $1 != "100755" { sub(/^[^\t]*\t/, ""); print }')

if [ -n "$bad" ]; then
    printf '%s\n' "$bad" | while IFS= read -r path; do
        echo "::error file=$path::symlink or submodule in the git tree; Orca refuses to install plugins from a repository that contains one. Commit a regular file instead." >&2
    done
    exit 1
fi
