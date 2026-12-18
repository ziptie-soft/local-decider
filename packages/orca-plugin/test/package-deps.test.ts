import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, it } from 'node:test';

import { DEFAULT_URL } from '../src/settings.ts';

// Orca runs src/worker.ts straight from the plugin folder: there is no install step and no
// node_modules, so the plugin imports only node: modules. Code shared with core and the launcher
// is vendored under src/core/ and src/launcher/, and the Orca API is described by local structural
// types (src/orca-types.ts).
const root = join(import.meta.dirname, '..');

function sourceFiles(path: string): string[] {
  if (!statSync(path).isDirectory()) return /\.tsx?$/.test(path) ? [path] : [];
  return readdirSync(path).flatMap((entry) => sourceFiles(join(path, entry)));
}

describe('plugin sources', () => {
  it('import only node: modules and relative files', () => {
    const bare = new Set<string>();
    for (const file of sourceFiles(join(root, 'src'))) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/\b(?:from|import)\s+'([^'.][^']*)'/g)) {
        const specifier = match[1] ?? '';
        // The panel is transpiled by Orca, which supplies the `orca` module (and its JSX runtime).
        // Only the renderers and actions.ts import it: the *-model.ts files stay pure.
        const panel =
          file.startsWith(join(root, 'src', 'panel')) &&
          (file.endsWith('.tsx') || file.endsWith(`${sep}actions.ts`));
        const orca = specifier === 'orca' || specifier === 'orca/jsx-runtime';
        // Check scenarios run only under `orca plugin check`, which supplies `orca/testing`.
        const check = file.endsWith('.check.ts') && specifier === 'orca/testing';
        if (!specifier.startsWith('node:') && !(panel && orca) && !check) bare.add(specifier);
      }
    }
    assert.deepEqual([...bare], []);
  });

  // The one devDependency is the gateway the contract test runs (test/gateway-contract.test.ts):
  // through it, release-please's node-workspace plugin releases this plugin with each gateway pin.
  it('declare no dependencies to install, and only the gateway as a devDependency', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    for (const key of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      assert.equal(manifest[key], undefined, key);
    }
    assert.deepEqual(manifest['devDependencies'], { '@ziptie-soft/local-decider': 'workspace:*' });
  });

  it('keep the plugin and package versions in step', () => {
    const plugin = JSON.parse(readFileSync(join(root, 'orca-plugin.json'), 'utf8')) as {
      version: string;
      main: string;
    };
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
    assert.equal(plugin.version, pkg.version);
    assert.ok(statSync(join(root, plugin.main)).isFile());
  });

  // A manifest entry can't name the plugin folder or the managed gateway install, and
  // `local-decider` is often not on the agent's PATH, so agents reach the default gateway's own
  // HTTP endpoint. No env or headers: a token must never reach an agent.
  it("offer the default gateway's HTTP MCP endpoint", () => {
    const plugin = JSON.parse(readFileSync(join(root, 'orca-plugin.json'), 'utf8')) as {
      contributes: { mcpServers: unknown[] };
    };
    assert.deepEqual(plugin.contributes.mcpServers, [
      { name: 'local-decider', url: `${DEFAULT_URL}/mcp` },
    ]);
  });

  // Orca's Git install reads orca-plugin.json at the repository root and cannot take a subfolder,
  // so the root holds this manifest with its file paths pointing into packages/orca-plugin.
  it('match the repository root manifest, with paths into packages/orca-plugin', () => {
    type Manifest = {
      icon: string;
      main: string;
      cover: { path: string };
      screenshots?: { path: string }[];
      contributes: { panels: { entry: string }[] };
    };
    const read = (path: string): Manifest => JSON.parse(readFileSync(path, 'utf8')) as Manifest;
    const expected = read(join(root, 'orca-plugin.json'));
    const prefix = 'packages/orca-plugin/';
    expected.icon = prefix + expected.icon;
    expected.main = prefix + expected.main;
    expected.cover.path = prefix + expected.cover.path;
    for (const shot of expected.screenshots ?? []) shot.path = prefix + shot.path;
    for (const panel of expected.contributes.panels) panel.entry = prefix + panel.entry;
    assert.deepEqual(read(join(root, '..', '..', 'orca-plugin.json')), expected);
  });
});

for (const [dir, origin] of [
  ['core', 'core'],
  ['launcher', 'launcher'],
] as const) {
  describe(`src/${dir}`, () => {
    const vendored = readdirSync(join(root, 'src', dir));

    it(`vendors ${origin} sources`, () => {
      assert.ok(vendored.length > 0);
    });

    for (const file of vendored) {
      it(`${file} is a verbatim copy of packages/${origin}/src/${file}`, () => {
        const copy = readFileSync(join(root, 'src', dir, file), 'utf8');
        const original = readFileSync(join(root, '..', origin, 'src', file), 'utf8');
        assert.equal(
          copy,
          original,
          `run: cp packages/${origin}/src/${file} packages/orca-plugin/src/${dir}/`,
        );
      });
    }
  });
}
