#!/usr/bin/env node
// Lists the Orca plugin's committed HEAD in the root orca-catalog.json, newest release first.
// Run after the release commit of packages/orca-plugin is on master (a squash merge changes the
// SHA), then commit orca-catalog.json and tag that commit vX.Y.Z (see the maintainer notes).
// The entry's `source`, `description` and `categories` are rewritten each run; only `releases` is kept.
// Needs the `orca` CLI (`ORCA_CLI` overrides its path). Offline: `release-entry` only reads Git.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const PLUGIN_DIR = 'packages/orca-plugin';
const CATALOG = join(root, 'orca-catalog.json');
const MAX_RELEASES = 32;
const REPO = 'https://github.com/ziptie-soft/local-decider';

const TEMPLATE = {
  $schema:
    'https://raw.githubusercontent.com/stablyai/orca/main/docs/schemas/plugins/orca-catalog.v2.schema.json',
  catalogVersion: 2,
  name: 'local-decider',
  owner: 'ziptie-soft',
  plugins: [],
};

function releaseEntry() {
  const out = execFileSync(
    process.env.ORCA_CLI ?? 'orca',
    ['plugin', 'release-entry', PLUGIN_DIR, '--json'],
    { cwd: root, encoding: 'utf8' },
  );
  const reply = JSON.parse(out);
  if (reply.ok !== true) throw new Error(`orca plugin release-entry failed: ${out}`);
  return reply.result;
}

function readCatalog() {
  try {
    return JSON.parse(readFileSync(CATALOG, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return structuredClone(TEMPLATE);
    throw error;
  }
}

function pluginEntry(manifest, sourcePath) {
  return {
    id: `ziptie-soft.${manifest.id}`,
    source: { kind: 'git', url: `${REPO}.git`, ref: 'master', path: sourcePath },
    description: manifest.description,
    categories: ['integrations', 'commands'],
    releases: [],
  };
}

const { entry, sourcePath } = releaseEntry();
const manifest = JSON.parse(readFileSync(join(root, PLUGIN_DIR, 'orca-plugin.json'), 'utf8'));
const release = {
  ...entry,
  license: manifest.license,
  repository: REPO,
  homepage: manifest.homepage,
};
const catalog = readCatalog();
const fresh = pluginEntry(manifest, sourcePath ?? PLUGIN_DIR);
const at = catalog.plugins.findIndex((p) => p.id === fresh.id);
const kept = at === -1 ? [] : (catalog.plugins[at].releases ?? []);
const older = kept.filter((r) => r.version !== release.version);
const plugin = { ...fresh, releases: [release, ...older].slice(0, MAX_RELEASES) };
if (at === -1) catalog.plugins.push(plugin);
else catalog.plugins[at] = plugin;
writeFileSync(CATALOG, `${JSON.stringify(catalog, null, 2)}\n`);
console.log(`orca-catalog.json: ${plugin.id}@${release.version} at ${release.commit}`);
