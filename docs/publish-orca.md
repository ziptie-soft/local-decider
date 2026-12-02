# Publishing the Orca plugin

Maintainer steps to list `packages/orca-plugin` in the [Orca plugin directory](https://onorca.dev).
Publishing is public and acts under the publishing account's GitHub identity. Commands are
fish-compatible.

The directory lists a repository that has the `orca-plugin` topic and a `vX.Y.Z` tag. This repo is
a monorepo, so the root `orca-catalog.json` tells Orca where the plugin lives and pins each
release to a commit and a content hash. The directory reads the catalog at the newest `v` tag.

## Once

Check the plugin:

```sh
orca plugin validate packages/orca-plugin
pnpm --filter @ziptie-soft/orca-local-decider test
```

The plugin reads the gateway's `control-token` file and sends it as the `x-local-decider-control`
header, so the PR's CodeQL run reports `js/file-access-to-http` (medium) on
`packages/orca-plugin/src/gateway.ts`. Dismiss it as "won't fix" with a comment like the one on
alert #9: "Intended: the Orca plugin reads the gateway's private control-token and sends it only to
a loopback gateway or over its Unix socket, for mode and engine changes. It is never logged or
stored. See packages/orca-plugin/README.md." The `x-local-decider-client` version header can raise
the same rule; alerts #30–32 are the precedent.

## Each release

1. Merge the release-please PR. It bumps `version` in `packages/orca-plugin/package.json` and
   `orca-plugin.json` together and tags `orca-plugin-vX.Y.Z`. The package is private, so nothing
   goes to npm.
2. Pull `master` and run the catalog script on the release commit. The repository merges by
   rebase, which rewrites SHAs, so pull after the release PR merges and run the script on
   `master`:

   ```sh
   git switch master; and git pull --ff-only
   node scripts/orca-catalog.mjs
   orca plugin validate orca-catalog.json
   ```

   The script runs `orca plugin release-entry` (set `ORCA_CLI` to use another `orca` binary). It
   hashes the committed `HEAD`, so the working tree must be clean. It adds the release to
   `orca-catalog.json`, newest first.
3. Open a pull request with the catalog. `master` accepts changes only through pull requests
   and merges by rebase:

   ```sh
   git switch -c chore/orca-catalog-0.1.0
   git add orca-catalog.json
   git commit -m "chore(orca-plugin): list 0.1.0 in orca-catalog.json"
   git push -u origin chore/orca-catalog-0.1.0
   gh pr create --fill
   ```

   The catalog commit only touches `orca-catalog.json`, so release-please ignores it.
4. When CI is green, merge it, then tag the merged commit on `master`, not your local branch
   commit, because the rebase merge gives it a new SHA:

   ```sh
   gh pr merge --rebase --delete-branch
   git switch master; and git pull --ff-only
   git log -1 --format=%s
   git tag -a v0.1.0 -m v0.1.0
   git push origin v0.1.0
   ```

   `git log` must print the catalog commit's subject. The catalog pins the release commit,
   which is already on `master`, so its `commit` and `contentHash` stay valid. The bare
   `vX.Y.Z` tag is for Orca. It does not clash with release-please's component tags, and the
   release-tag ruleset (`*-v*`) does not cover it.
5. The first time, add the topic:

   ```sh
   gh repo edit ziptie-soft/local-decider --add-topic orca-plugin
   ```

6. Check the listing at <https://www.onorca.dev/plugins/ziptie-soft/local-decider>, then install
   it in a clean Orca profile:

   ```sh
   orca plugin install ziptie-soft/local-decider
   ```

## What the directory checks

- The repository has a license; the plugin has `LICENSE` and `NOTICE` (Apache-2.0).
- No binaries: the plugin ships TypeScript sources and two images only.
- `orca-catalog.json` validates, and each release's `commit` and `contentHash` match the tree.
  Editing anything under `packages/orca-plugin/` after the release commit the catalog pins needs
  a new release.
