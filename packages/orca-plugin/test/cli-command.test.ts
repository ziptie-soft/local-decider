import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { cliView, gatewayCliPaths, restartCommands, shellQuote } from '../src/cli-command.ts';

describe('shellQuote', () => {
  it('wraps in single quotes and escapes a quote', () => {
    assert.equal(shellQuote('/a b/c'), "'/a b/c'");
    assert.equal(shellQuote("/it's"), "'/it'\\''s'");
    assert.equal(shellQuote('$HOME `x`'), "'$HOME `x`'");
  });
});

describe('gatewayCliPaths', () => {
  it('reads two absolute paths and rejects anything else', () => {
    assert.deepEqual(gatewayCliPaths({ cli: { node: '/n/node', script: '/s/cli.js' } }), {
      node: '/n/node',
      script: '/s/cli.js',
    });
    for (const body of [
      null,
      {},
      { cli: null },
      { cli: { node: 'node', script: '/s/cli.js' } },
      { cli: { node: '/n/node', script: 3 } },
      { cli: { node: '/n/node', script: '/s/a\nb' } },
    ]) {
      assert.equal(gatewayCliPaths(body), null);
    }
  });
});

describe('cliView', () => {
  const version = '3.4.0';
  it('uses the local gateway cli, quoted', () => {
    assert.deepEqual(
      cliView({
        gateway: { node: '/opt/n d/node', script: "/x/it's/cli.js" },
        found: { path: '/p/local-decider', source: 'path' },
        version,
      }),
      { command: "'/opt/n d/node' '/x/it'\\''s/cli.js'" },
    );
  });

  it('uses the bare name when it was found on PATH', () => {
    assert.deepEqual(
      cliView({ gateway: null, found: { path: '/usr/bin/ld', source: 'path' }, version }),
      { command: 'local-decider' },
    );
  });

  it('runs a .js file with node and a shebang file directly', () => {
    assert.deepEqual(
      cliView({ gateway: null, found: { path: '/m y/cli.js', source: 'managed' }, version }),
      { command: "node '/m y/cli.js'" },
    );
    assert.deepEqual(
      cliView({ gateway: null, found: { path: '/b/local-decider', source: 'env' }, version }),
      { command: "'/b/local-decider'" },
    );
  });

  it('reports missing with the pinned version', () => {
    assert.deepEqual(cliView({ gateway: null, found: null, version }), { missing: { version } });
  });
});

describe('restartCommands', () => {
  it('restarts with the found CLI', () => {
    assert.deepEqual(restartCommands({ command: "node '/m/cli.js'" }), [
      "node '/m/cli.js' gateway restart",
    ]);
  });

  it('installs the pinned version first without a CLI', () => {
    assert.deepEqual(restartCommands({ missing: { version: '3.6.1' } }), [
      'npm install --global @ziptie-soft/local-decider@3.6.1',
      'local-decider gateway restart',
    ]);
  });
});
