import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  findGatewayCli,
  isLoopbackUrl,
  launchGateway,
  type ExecFile,
  type LaunchResult,
} from '../src/launch.ts';

const roots: string[] = [];

function tempRoot(): string {
  // Real path: macOS tmpdir is a symlink (/var -> /private/var) and the launcher resolves the CLI.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ld-launcher-')));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function options(root: string, env: NodeJS.ProcessEnv = {}): Parameters<typeof launchGateway>[0] {
  return {
    url: 'http://127.0.0.1:8766',
    env: { ...env, LOCAL_DECIDER_HOME: join(root, 'data') },
    pinnedVersion: '3.2.0',
    guideUrl: 'https://example.test/install.ai.md',
  };
}

function youngInstall(
  root: string,
  allow: boolean | undefined,
): { run: () => Promise<LaunchResult>; seen: { args: readonly string[]; installs: number } } {
  const nodeDir = join(root, 'node-prefix', 'bin');
  const npm = join(root, 'node-prefix', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  mkdirSync(nodeDir, { recursive: true });
  mkdirSync(join(root, 'node-prefix', 'lib', 'node_modules', 'npm', 'bin'), { recursive: true });
  writeFileSync(join(nodeDir, 'node'), '');
  writeFileSync(npm, '');
  const seen: { args: readonly string[]; installs: number } = { args: [], installs: 0 };
  const exec: ExecFile = async (_file, args) => {
    if (args.length === 1 && args[0] === '--version') return { stdout: 'v24.15.0', stderr: '' };
    if (args[1] === 'install') {
      seen.args = args;
      seen.installs += 1;
      const stage = args[args.indexOf('--prefix') + 1] ?? '';
      const installed = join(stage, 'node_modules', '@ziptie-soft', 'local-decider');
      mkdirSync(join(installed, 'dist'), { recursive: true });
      writeFileSync(join(installed, 'package.json'), JSON.stringify({ version: '3.2.0' }));
      writeFileSync(join(installed, 'dist', 'cli.js'), '#!/usr/bin/env node\n');
      return { stdout: '', stderr: '' };
    }
    return {
      stdout: JSON.stringify({ listener: 'started', engine: null, message: 'gateway started' }),
      stderr: '',
    };
  };
  const run = (): Promise<LaunchResult> =>
    launchGateway({
      ...options(root, { LOCAL_DECIDER_AUTOINSTALL: '1', PATH: nodeDir }),
      ...(allow === undefined ? {} : { allowYoungRelease: allow }),
      deps: {
        now: () => Date.parse('2026-11-27T00:00:00Z'),
        home: root,
        nodeReleaseName: 'electron',
        electronVersion: '40.0.0',
        execPath: '/untrusted/electron',
        execFile: exec,
        fetch: async () =>
          new Response(JSON.stringify({ time: { '3.2.0': '2026-11-25T12:00:00Z' } })),
      },
    });
  return { run, seen };
}

describe('launchGateway', () => {
  it('recognizes only loopback gateway URLs', () => {
    assert.equal(isLoopbackUrl('http://127.33.1.2:8766'), true);
    assert.equal(isLoopbackUrl('http://localhost:8766'), true);
    assert.equal(isLoopbackUrl('http://[::1]:8766'), true);
    assert.equal(isLoopbackUrl('https://example.test'), false);
    assert.equal(isLoopbackUrl('not a URL'), false);
  });

  it('returns disabled without probing when auto-start is disabled', async () => {
    const root = tempRoot();
    let calls = 0;
    const result = await launchGateway({
      ...options(root, { LOCAL_DECIDER_AUTOSTART: 'OFF' }),
      deps: {
        fetch: async () => {
          calls++;
          throw new Error('unexpected');
        },
      },
    });
    assert.equal(result.status, 'disabled');
    assert.equal(calls, 0);
    const data = join(root, 'data');
    assert.match(readFileSync(join(data, 'logs', 'launcher.log'), 'utf8'), /disabled/);
  });

  it('returns remote without probing and logs the skipped attempt', async () => {
    const root = tempRoot();
    let calls = 0;
    const result = await launchGateway({
      ...options(root),
      url: 'https://gateway.example.test',
      deps: {
        fetch: async () => {
          calls++;
          throw new Error('unexpected');
        },
      },
    });
    assert.equal(result.status, 'remote');
    assert.equal(calls, 0);
    assert.match(readFileSync(join(root, 'data', 'logs', 'launcher.log'), 'utf8'), /remote/);
  });

  it('reports a down engine as unusable even when the listener is up', async () => {
    const result = await launchGateway({
      ...options(tempRoot()),
      deps: {
        fetch: async () =>
          new Response(JSON.stringify({ status: 'down', engineState: 'failed' }), { status: 503 }),
      },
    });
    assert.deepEqual(result, {
      ok: false,
      status: 'running',
      message: 'gateway is answering /health',
      engine: { status: 'down', engineState: 'failed', detail: null },
    });
  });

  it('sends the supplied client identity and defaults to launcher/0.0.0', async () => {
    const root = tempRoot();
    const clientIds: string[] = [];
    const probe = async (clientId?: string): Promise<void> => {
      const result = await launchGateway({
        ...options(root),
        ...(clientId === undefined ? {} : { clientId }),
        deps: {
          fetch: async (_input, init) => {
            const headers = init?.headers as Record<string, string>;
            clientIds.push(headers['x-local-decider-client'] ?? '');
            return new Response(JSON.stringify({ status: 'ok' }));
          },
        },
      });
      assert.equal(result.status, 'running');
    };

    await probe('codex-hooks/1.0.0');
    await probe();
    assert.deepEqual(clientIds, ['codex-hooks/1.0.0', 'launcher/0.0.0']);
  });

  it('runs gateway ensure with sanitized env, fixed argv and private cwd', async () => {
    const root = tempRoot();
    const cli = join(root, 'local-decider');
    mkdirSync(join(root, 'bin'));
    writeFileSync(cli, '#!/usr/bin/env node\n');
    const execCalls: {
      file: string;
      args: readonly string[];
      cwd: string;
      env: NodeJS.ProcessEnv;
    }[] = [];
    const exec: ExecFile = async (file, args, opts) => {
      execCalls.push({ file, args, cwd: opts.cwd, env: opts.env });
      return {
        stdout: JSON.stringify({
          listener: 'started',
          engine: { status: 'degraded', engineState: 'starting', detail: null },
          message: 'gateway started',
        }),
        stderr: '',
      };
    };
    const result = await launchGateway({
      ...options(root, {
        LOCAL_DECIDER_BIN: cli,
        NODE_OPTIONS: '--inspect',
        NODE_PATH: '/untrusted/modules',
        EXAMPLE: 'kept',
      }),
      deps: {
        nodeReleaseName: 'node',
        nodeVersion: '24.15.0',
        execPath: '/trusted/node',
        execFile: exec,
      },
    });
    assert.equal(result.status, 'started');
    assert.equal(execCalls.length, 1);
    assert.equal(execCalls[0]?.file, '/trusted/node');
    assert.deepEqual(execCalls[0]?.args, [
      cli,
      'gateway',
      'ensure',
      '--url',
      'http://127.0.0.1:8766',
      '--json',
    ]);
    assert.equal(execCalls[0]?.cwd, join(root, 'data', 'run'));
    assert.equal(execCalls[0]?.env['NODE_OPTIONS'], undefined);
    assert.equal(execCalls[0]?.env['NODE_PATH'], undefined);
    assert.equal(execCalls[0]?.env['EXAMPLE'], 'kept');
    assert.match(readFileSync(join(root, 'data', 'logs', 'launcher.log'), 'utf8'), /started/);
  });

  it('keeps the default endpoint implicit so gateway ensure uses its socket', async () => {
    const root = tempRoot();
    const cli = join(root, 'local-decider');
    writeFileSync(cli, '#!/usr/bin/env node\n');
    let args: readonly string[] = [];
    const result = await launchGateway({
      ...options(root, { LOCAL_DECIDER_BIN: cli }),
      url: 'http://127.0.0.1:8765',
      defaultEndpoint: true,
      deps: {
        nodeReleaseName: 'node',
        nodeVersion: '24.15.0',
        execPath: '/trusted/node',
        fetch: async () => {
          throw new Error('offline');
        },
        execFile: async (_file, callArgs) => {
          args = callArgs;
          return {
            stdout: JSON.stringify({ listener: 'started', engine: null, message: 'started' }),
            stderr: '',
          };
        },
      },
    });
    assert.equal(result.status, 'started');
    assert.deepEqual(args, [cli, 'gateway', 'ensure', '--json']);
  });

  it('resolves symlinked CLI installs from LOCAL_DECIDER_BIN and PATH', async () => {
    for (const source of ['LOCAL_DECIDER_BIN', 'PATH'] as const) {
      const root = tempRoot();
      const target = join(root, 'real-cli');
      const linkDir = join(root, 'bin');
      const link = join(linkDir, 'local-decider');
      mkdirSync(linkDir);
      writeFileSync(target, '#!/usr/bin/env node\n');
      symlinkSync(target, link);
      let invoked = false;
      const env = source === 'LOCAL_DECIDER_BIN' ? { LOCAL_DECIDER_BIN: link } : { PATH: linkDir };
      const result = await launchGateway({
        ...options(root, env),
        deps: {
          nodeReleaseName: 'node',
          nodeVersion: '24.15.0',
          execPath: '/trusted/node',
          fetch: async () => {
            throw new Error('offline');
          },
          execFile: async (file) => {
            invoked = file === '/trusted/node';
            return {
              stdout: JSON.stringify({ listener: 'started', engine: null, message: 'started' }),
              stderr: '',
            };
          },
        },
      });
      assert.equal(result.status, 'started', source);
      assert.equal(invoked, true, source);
    }
  });

  it('skips non-Node targets reached through a symlink', async () => {
    const root = tempRoot();
    const target = join(root, 'other-tool');
    const link = join(root, 'local-decider');
    writeFileSync(target, '#!/usr/bin/env python3\n');
    symlinkSync(target, link);
    const result = await launchGateway({
      ...options(root, { LOCAL_DECIDER_BIN: link }),
      deps: {
        fetch: async () => {
          throw new Error('offline');
        },
      },
    });
    assert.equal(result.status, 'not-installed');
  });

  it('reports not installed with a manual fish-compatible command and guide', async () => {
    const result = await launchGateway(options(tempRoot()));
    assert.equal(result.status, 'not-installed');
    assert.equal(result.ok, false);
    assert.match(result.message, /npm install -g @ziptie-soft\/local-decider@3\.2\.0/);
    assert.match(result.message, /local-decider gateway start/);
    assert.equal(result.guideUrl, 'https://example.test/install.ai.md');
  });

  it('refuses an unsafe data directory without writing a launcher log', async () => {
    const root = tempRoot();
    const data = join(root, 'data');
    mkdirSync(data, { mode: 0o700 });
    chmodSync(data, 0o777);
    const result = await launchGateway({
      ...options(root),
      deps: {
        fetch: async () => {
          throw new Error('offline');
        },
      },
    });
    assert.equal(result.status, 'unsafe-path');
    assert.throws(() => readFileSync(join(data, 'logs', 'launcher.log')), { code: 'ENOENT' });
  });

  it('does not put URL credentials into gateway CLI argv', async () => {
    const root = tempRoot();
    const cli = join(root, 'local-decider');
    writeFileSync(cli, '#!/usr/bin/env node\n');
    let invoked = false;
    const result = await launchGateway({
      ...options(root, { LOCAL_DECIDER_BIN: cli }),
      url: 'http://user:secret@127.0.0.1:8766/path?token=secret',
      deps: {
        nodeReleaseName: 'node',
        nodeVersion: '24.15.0',
        execPath: '/trusted/node',
        fetch: async () => {
          throw new Error('offline');
        },
        execFile: async () => {
          invoked = true;
          return { stdout: '', stderr: '' };
        },
      },
    });
    assert.equal(result.status, 'failed');
    assert.equal(invoked, false);
    assert.ok(!readFileSync(join(root, 'data', 'logs', 'launcher.log'), 'utf8').includes('secret'));
  });

  it('maps ensure JSON even when its documented failure exit code is nonzero', async () => {
    const root = tempRoot();
    const cli = join(root, 'local-decider');
    writeFileSync(cli, '#!/usr/bin/env node\n');
    const result = await launchGateway({
      ...options(root, { LOCAL_DECIDER_BIN: cli }),
      deps: {
        nodeReleaseName: 'node',
        nodeVersion: '24.15.0',
        execPath: '/trusted/node',
        fetch: async () => {
          throw new Error('offline');
        },
        execFile: async () => ({
          stdout: JSON.stringify({
            listener: 'port-busy',
            engine: null,
            message: 'port is occupied',
          }),
          stderr: '',
          error: Object.assign(new Error('exit 3'), { code: 3 }),
        }),
      },
    });
    assert.equal(result.status, 'port-busy');
    assert.equal(result.message, 'port is occupied');
    assert.equal(result.ok, false);
  });

  it('fails closed when registry metadata shows a release younger than 72 hours', async () => {
    const root = tempRoot();
    const result = await launchGateway({
      ...options(root, { LOCAL_DECIDER_AUTOINSTALL: '1' }),
      deps: {
        now: () => Date.parse('2026-11-27T00:00:00Z'),
        nodeReleaseName: 'node',
        nodeVersion: '24.15.0',
        execPath: '/trusted/node',
        fetch: async () =>
          new Response(
            JSON.stringify({
              time: { '3.2.0': '2026-11-25T12:00:00Z' },
            }),
          ),
        execFile: async () => {
          throw new Error('npm must not run before the age gate');
        },
      },
    });
    assert.equal(result.status, 'too-new');
    assert.equal(result.guideUrl, 'https://example.test/install.ai.md');
  });

  it('a young release installs only when allowed', async () => {
    const refused = youngInstall(tempRoot(), undefined);
    assert.equal((await refused.run()).status, 'too-new');
    assert.equal(refused.seen.installs, 0);
    const explicitNo = youngInstall(tempRoot(), false);
    assert.equal((await explicitNo.run()).status, 'too-new');
    const allowed = youngInstall(tempRoot(), true);
    assert.equal((await allowed.run()).status, 'started');
    assert.equal(allowed.seen.installs, 1);
    assert.ok(allowed.seen.args.includes('@ziptie-soft/local-decider@3.2.0'));
    assert.ok(allowed.seen.args.includes('--ignore-scripts'));
  });

  it('an allowed young release keeps dependencies no newer than the release', async () => {
    const allowed = youngInstall(tempRoot(), true);
    await allowed.run();
    assert.ok(allowed.seen.args.includes('--before=2026-11-25T12:10:00.000Z'));
  });

  it('installs an old pinned release with isolated npm arguments and environment', async () => {
    const root = tempRoot();
    const nodeDir = join(root, 'node-prefix', 'bin');
    const node = join(nodeDir, 'node');
    const npm = join(root, 'node-prefix', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    mkdirSync(nodeDir, { recursive: true });
    mkdirSync(join(root, 'node-prefix', 'lib', 'node_modules', 'npm', 'bin'), { recursive: true });
    writeFileSync(node, '');
    writeFileSync(npm, '');
    let stage = '';
    let npmArgs: readonly string[] = [];
    let npmEnv: NodeJS.ProcessEnv = {};
    const exec: ExecFile = async (_file, args, opts) => {
      if (args.length === 1 && args[0] === '--version') return { stdout: 'v24.15.0', stderr: '' };
      if (args[1] === 'install') {
        npmArgs = args;
        npmEnv = opts.env;
        stage = args[args.indexOf('--prefix') + 1] ?? '';
        const installed = join(stage, 'node_modules', '@ziptie-soft', 'local-decider');
        mkdirSync(join(installed, 'dist'), { recursive: true });
        writeFileSync(join(installed, 'package.json'), JSON.stringify({ version: '3.2.0' }));
        writeFileSync(join(installed, 'dist', 'cli.js'), '#!/usr/bin/env node\n');
        return { stdout: '', stderr: '' };
      }
      return {
        stdout: JSON.stringify({ listener: 'started', engine: null, message: 'gateway started' }),
        stderr: '',
      };
    };
    const result = await launchGateway({
      ...options(root, {
        LOCAL_DECIDER_AUTOINSTALL: '1',
        LOCAL_DECIDER_TOKEN: 'secret-token',
        PATH: nodeDir,
      }),
      deps: {
        now: () => Date.parse('2026-11-27T00:00:00Z'),
        home: root,
        nodeReleaseName: 'electron',
        electronVersion: '40.0.0',
        execPath: '/untrusted/electron',
        execFile: exec,
        fetch: async () =>
          new Response(
            JSON.stringify({
              time: { '3.2.0': '2026-11-22T00:00:00Z' },
            }),
          ),
      },
    });
    assert.equal(result.status, 'started');
    assert.deepEqual(Object.keys(npmEnv).toSorted(), ['HOME', 'LANG', 'LC_ALL', 'PATH', 'TMPDIR']);
    assert.equal(npmEnv['PATH'], nodeDir);
    assert.equal(npmEnv['HOME'], join(stage, 'home'));
    assert.ok(npmArgs.includes('--ignore-scripts'));
    assert.ok(npmArgs.includes('--no-package-lock'));
    assert.ok(npmArgs.includes('--strict-ssl=true'));
    assert.ok(npmArgs.includes('@ziptie-soft/local-decider@3.2.0'));
    assert.ok(!npmArgs.includes('secret-token'));
    assert.throws(() => readFileSync(stage), { code: 'ENOENT' });
    const destination = join(root, 'data', 'gateway', '3.2.0');
    assert.deepEqual(readdirSync(destination), ['node_modules']);
    assert.equal(
      JSON.parse(
        readFileSync(
          join(
            root,
            'data',
            'gateway',
            '3.2.0',
            'node_modules',
            '@ziptie-soft',
            'local-decider',
            'package.json',
          ),
          'utf8',
        ),
      ).version,
      '3.2.0',
    );
  });
});

describe('findGatewayCli', () => {
  const script = '#!/usr/bin/env node\n';

  it('finds the CLI from LOCAL_DECIDER_BIN', () => {
    const root = tempRoot();
    const cli = join(root, 'cli');
    writeFileSync(cli, script);
    assert.deepEqual(findGatewayCli({ LOCAL_DECIDER_BIN: cli, PATH: '' }, '3.2.0'), {
      path: cli,
      source: 'env',
    });
  });

  it('finds the managed install', () => {
    const root = tempRoot();
    const dir = join(
      root,
      'data',
      'gateway',
      '3.2.0',
      'node_modules',
      '@ziptie-soft',
      'local-decider',
      'dist',
    );
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'cli.js'), '');
    assert.deepEqual(
      findGatewayCli({ LOCAL_DECIDER_HOME: join(root, 'data'), PATH: '' }, '3.2.0'),
      { path: join(dir, 'cli.js'), source: 'managed' },
    );
  });

  it('finds the CLI on PATH and returns null when absent', () => {
    const root = tempRoot();
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'local-decider'), script);
    const env = { LOCAL_DECIDER_HOME: join(root, 'data'), PATH: bin };
    assert.deepEqual(findGatewayCli(env, '3.2.0'), {
      path: join(bin, 'local-decider'),
      source: 'path',
    });
    assert.equal(
      findGatewayCli({ ...env, PATH: join(root, 'none') }, '3.2.0')?.source === 'path',
      false,
    );
  });
});
