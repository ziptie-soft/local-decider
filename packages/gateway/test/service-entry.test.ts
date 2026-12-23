import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  binCandidates,
  defaultEntryDeps,
  findBinShim,
  isShimCommand,
  serviceEntry,
  stableNode,
  stableNodeCandidate,
  takeEnvFileArg,
  type EntryDeps,
} from '../src/service-entry.ts';

const MISE_NODE = '/Users/me/.local/share/mise/installs/node/26.15.1/bin/node';
const MISE_SHIM = '/Users/me/.local/share/mise/shims/node';
const HASHED =
  '/Users/me/.local/share/pnpm/global/v11/abc123/node_modules/@ziptie-soft/local-decider/dist/cli.js';
const STORE = '/Users/me/.local/share/pnpm/store/local-decider/dist/cli.js';
const PNPM_SHIM = '/Users/me/.local/share/pnpm/bin/local-decider';

function pnpmShim(target: string): string {
  return `#!/bin/sh\nexec node "$basedir/../global/v11/abc123/x/cli.js" "$@"\n# cmd-shim-target=${target}\n`;
}

/** Fake deps: `links` maps a path to its realpath, `files` holds shim text; others are missing. */
function deps(
  over: Partial<EntryDeps> & {
    links?: Record<string, string>;
    files?: Record<string, string>;
  } = {},
): EntryDeps {
  const links: Record<string, string> = { [HASHED]: STORE, [MISE_SHIM]: MISE_SHIM, ...over.links };
  const files = over.files ?? {};
  return {
    execPath: MISE_NODE,
    execArgv: [],
    script: HASHED,
    version: '26.15.1',
    env: { HOME: '/Users/me', PATH: '/Users/me/.local/bin:/usr/bin' },
    exists: (file) => links[file] !== undefined,
    realpath: (file) => links[file],
    readText: (file) => files[file],
    nodeVersion: () => '26.13.0',
    ...over,
  };
}

describe('stable Node path', () => {
  it('maps version-manager installs to the shim that outlives each release', () => {
    assert.equal(stableNodeCandidate(MISE_NODE), MISE_SHIM);
    assert.equal(
      stableNodeCandidate('/home/u/.asdf/installs/nodejs/24.1.0/bin/node'),
      '/home/u/.asdf/shims/node',
    );
    assert.equal(
      stableNodeCandidate('/Users/u/.volta/tools/image/node/24.1.0/bin/node'),
      '/Users/u/.volta/bin/node',
    );
    assert.equal(
      stableNodeCandidate('/opt/homebrew/Cellar/node@24/24.1.0/bin/node'),
      '/opt/homebrew/opt/node@24/bin/node',
    );
    assert.equal(stableNodeCandidate('/usr/bin/node'), undefined);
  });

  it('uses the shim only when it exists and runs the same Node major', () => {
    assert.equal(stableNode(deps()), MISE_SHIM);
    assert.equal(stableNode(deps({ nodeVersion: () => '24.1.0' })), undefined);
    assert.equal(stableNode(deps({ nodeVersion: () => undefined })), undefined);
    assert.equal(
      stableNode(deps({ links: { [MISE_SHIM]: undefined as unknown as string } })),
      undefined,
    );
  });
});

describe('bin shim discovery', () => {
  it('looks on PATH, then in pnpm global bin directories, never in a node_modules/.bin', () => {
    const found = binCandidates(
      { PATH: '/repo/node_modules/.bin:/Users/me/.local/bin:relative', PNPM_HOME: '/p' },
      '/Users/me',
    );
    assert.deepEqual(found.slice(0, 3), [
      '/Users/me/.local/bin/local-decider',
      '/p/local-decider',
      '/p/bin/local-decider',
    ]);
    assert.ok(found.includes('/Users/me/Library/pnpm/local-decider'));
    assert.ok(found.includes(PNPM_SHIM));
    assert.ok(!found.some((file) => file.includes('node_modules') || !file.startsWith('/')));
  });

  it('finds a pnpm shell shim, through a ~/.local/bin symlink, when it targets this script', () => {
    const shim = findBinShim(
      deps({
        links: { '/Users/me/.local/bin/local-decider': PNPM_SHIM, [PNPM_SHIM]: PNPM_SHIM },
        files: { [PNPM_SHIM]: pnpmShim(HASHED) },
      }),
    );
    assert.deepEqual(shim, { path: '/Users/me/.local/bin/local-decider', kind: 'shell' });
  });

  it('finds a bin linked straight to the script and ignores shims for another install', () => {
    const linked = findBinShim(deps({ links: { '/usr/bin/local-decider': STORE } }));
    assert.deepEqual(linked, { path: '/usr/bin/local-decider', kind: 'script' });
    const other = findBinShim(
      deps({
        links: { [PNPM_SHIM]: PNPM_SHIM, '/elsewhere/cli.js': '/elsewhere/cli.js' },
        files: { [PNPM_SHIM]: pnpmShim('/elsewhere/cli.js') },
      }),
    );
    assert.equal(other, undefined);
  });
});

describe('service entry', () => {
  const withShim = {
    links: { [PNPM_SHIM]: PNPM_SHIM },
    files: { [PNPM_SHIM]: pnpmShim(HASHED) },
  };

  it('runs the shell shim itself when Node has no flags', () => {
    const entry = serviceEntry(deps(withShim));
    assert.deepEqual(entry.command, [PNPM_SHIM, 'gateway', 'run']);
    assert.equal(entry.stableNode, MISE_SHIM);
    assert.ok(isShimCommand(entry.command));
  });

  it('keeps Node flags by running the script through the stable Node', () => {
    const entry = serviceEntry(deps({ ...withShim, execArgv: ['--conditions=source'] }));
    assert.deepEqual(entry.command, [MISE_SHIM, '--conditions=source', HASHED, 'gateway', 'run']);
    assert.ok(!isShimCommand(entry.command));
  });

  it('runs a linked bin through Node, and falls back to its own paths', () => {
    const linked = serviceEntry(deps({ links: { '/usr/bin/local-decider': STORE } }));
    assert.deepEqual(linked.command, [MISE_SHIM, '/usr/bin/local-decider', 'gateway', 'run']);
    const bare = serviceEntry(deps({ nodeVersion: () => undefined }));
    assert.deepEqual(bare.command, [MISE_NODE, HASHED, 'gateway', 'run']);
    assert.equal(bare.stableNode, undefined);
  });

  it('resolves a real pnpm-style layout on disk', () => {
    const root = mkdtempSync(join(tmpdir(), 'ld-entry-'));
    const pkg = join(root, 'store', 'dist');
    const bin = join(root, 'pnpm', 'bin');
    const local = join(root, 'local-bin');
    for (const dir of [pkg, bin, local]) mkdirSync(dir, { recursive: true });
    const script = join(pkg, 'cli.js');
    writeFileSync(script, '');
    const hashed = join(root, 'hashed');
    symlinkSync(join(root, 'store'), hashed);
    writeFileSync(join(bin, 'local-decider'), pnpmShim(join(hashed, 'dist', 'cli.js')));
    symlinkSync(join(bin, 'local-decider'), join(local, 'local-decider'));
    const entry = serviceEntry({
      ...defaultEntryDeps(),
      execArgv: [],
      script: join(hashed, 'dist', 'cli.js'),
      env: { HOME: root, PATH: local },
      nodeVersion: () => undefined,
    });
    assert.deepEqual(entry.command, [join(local, 'local-decider'), 'gateway', 'run']);
  });
});

describe('gateway run env file', () => {
  it('strips the flag, loads the file and skips a missing one', () => {
    const loaded: string[] = [];
    const rest = takeEnvFileArg(['--port', '1', '--env-file-if-exists=/c/env'], (file) => {
      loaded.push(file);
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    assert.deepEqual(rest, ['--port', '1']);
    assert.deepEqual(loaded, ['/c/env']);
    assert.throws(
      () =>
        takeEnvFileArg(['--env-file-if-exists=/c/env'], () => {
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        }),
      /denied/,
    );
  });

  it('loads variables without overriding ones already set, like Node’s flag', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ld-envfile-'));
    const file = join(dir, 'env');
    writeFileSync(file, 'LD_TEST_ENV_A=from-file\nLD_TEST_ENV_B=from-file\n');
    process.env['LD_TEST_ENV_B'] = 'preset';
    try {
      takeEnvFileArg([`--env-file-if-exists=${file}`]);
      assert.equal(process.env['LD_TEST_ENV_A'], 'from-file');
      assert.equal(process.env['LD_TEST_ENV_B'], 'preset');
    } finally {
      delete process.env['LD_TEST_ENV_A'];
      delete process.env['LD_TEST_ENV_B'];
    }
    assert.deepEqual(takeEnvFileArg([`--env-file-if-exists=${join(dir, 'none')}`]), []);
  });
});

describe('defaultEntryDeps readText', () => {
  it('reads a small file and refuses one over 64 KiB or missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ld-read-'));
    const small = join(dir, 'small');
    const exact = join(dir, 'exact');
    const big = join(dir, 'big');
    writeFileSync(small, '#!/bin/sh\nexec node cli.js\n');
    writeFileSync(exact, 'x'.repeat(64 * 1024));
    writeFileSync(big, 'x'.repeat(64 * 1024 + 1));
    const { readText } = defaultEntryDeps();
    assert.equal(readText(small), '#!/bin/sh\nexec node cli.js\n');
    assert.equal(readText(exact)?.length, 64 * 1024);
    assert.equal(readText(big), undefined);
    assert.equal(readText(join(dir, 'none')), undefined);
  });
});
