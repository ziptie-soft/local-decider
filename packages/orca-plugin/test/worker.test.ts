import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  launchGateway,
  type ExecFile,
  type LaunchOptions,
  type LaunchResult,
} from '../src/launcher/launch.ts';
import type {
  HookContinue,
  LaunchBeforeEvent,
  LaunchBeforeResult,
  AgentStatusEvent,
  OrcaWorker,
  TerminalSendEvent,
  ToolBeforeEvent,
  ToolBeforeResult,
} from '../src/orca-types.ts';
import { recentEmpty } from '../src/panel/popup-model.ts';
import { parseSettings } from '../src/settings.ts';
import {
  ACT_COMMAND,
  activateWith,
  deactivate,
  DOCTOR_COMMAND,
  SHADOW_COMMAND,
  START_COMMAND,
  STATUS_COMMAND,
  STATUS_ITEM,
  launcherEnv,
} from '../src/worker.ts';
import { decision, event } from './fixtures.ts';

type Hook = (e: ToolBeforeEvent) => ToolBeforeResult | Promise<ToolBeforeResult>;
type LaunchHook = (
  e: LaunchBeforeEvent,
  next: (e?: LaunchBeforeEvent) => HookContinue,
) => LaunchBeforeResult | Promise<LaunchBeforeResult>;

type SendHook = (
  e: TerminalSendEvent,
) => Promise<{ deny: string } | undefined> | { deny: string } | undefined;

interface FakeOrca {
  readonly orca: OrcaWorker;
  readonly hooks: Hook[];
  readonly launchHooks: LaunchHook[];
  readonly sendHooks: SendHook[];
  readonly statusHandlers: ((e: AgentStatusEvent) => void)[];
  readonly commands: Map<string, (args: unknown) => unknown>;
  readonly calls: { method: string; params: unknown }[];
  readonly logs: string[];
  readonly settings: Record<string, unknown>;
  readonly changed: ((change: { readonly key?: string }) => void)[];
}

function fakeOrca(settings: Record<string, unknown> = {}): FakeOrca {
  const hooks: Hook[] = [];
  const launchHooks: LaunchHook[] = [];
  const sendHooks: SendHook[] = [];
  const statusHandlers: ((e: AgentStatusEvent) => void)[] = [];
  const commands = new Map<string, (args: unknown) => unknown>();
  const calls: { method: string; params: unknown }[] = [];
  const logs: string[] = [];
  const changed: ((change: { readonly key?: string }) => void)[] = [];
  const orca: OrcaWorker = {
    hooks: {
      on: (name: string, handler: Hook | LaunchHook | SendHook) => {
        if (name === 'agent.launch.before') launchHooks.push(handler as LaunchHook);
        else if (name === 'terminal.send') sendHooks.push(handler as SendHook);
        else hooks.push(handler as Hook);
        return { dispose: () => {} };
      },
    },
    events: {
      on: (_name, handler) => {
        statusHandlers.push(handler);
        return { dispose: () => {} };
      },
    },
    commands: {
      register: (id, handler) => {
        commands.set(id, handler);
        return { dispose: () => {} };
      },
    },
    settings: {
      get: async () => settings,
      onDidChange: (handler) => {
        changed.push(handler);
        return { dispose: () => {} };
      },
    },
    host: {
      call: async (method, params) => {
        calls.push({ method, params });
        return {};
      },
    },
    log: (m) => logs.push(m),
  };
  return {
    orca,
    hooks,
    launchHooks,
    sendHooks,
    statusHandlers,
    commands,
    calls,
    logs,
    settings,
    changed,
  };
}

function withSecrets(f: FakeOrca, store: { value: unknown; status?: string }): void {
  f.orca.host.call = async (method, params) => {
    f.calls.push({ method, params });
    if (method === 'secrets.get') return { value: store.value };
    if (method === 'secrets.protection') return { status: store.status ?? 'os-keyring' };
    return {};
  };
}

interface Sent {
  readonly path: string;
  readonly auth: string | null;
  readonly body: string;
}

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-plugin-'));
  writeFileSync(join(dir, 'orca-plugin.json'), JSON.stringify({ version: '9.9.9' }));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ localDecider: { gateway: '7.7.7' } }));
  return dir;
}

const offline: typeof fetch = async () => {
  throw new Error('ECONNREFUSED');
};

function answering(mode = 'shadow'): typeof fetch {
  return async (url) => {
    const path = url instanceof Request ? url.url : url.toString();
    if (path.endsWith('/health')) return new Response(JSON.stringify({ status: 'ok' }));
    if (path.endsWith('/v1/policies')) {
      return new Response(JSON.stringify([{ id: 'command-risk', mode }]));
    }
    return new Response(JSON.stringify(decision()));
  };
}

function recordingAnswers(seen: Sent[]): typeof fetch {
  return async (url, init) => {
    seen.push({
      path: new URL(url instanceof Request ? url.url : url.toString()).pathname,
      auth: new Headers(init?.headers).get('authorization'),
      body: typeof init?.body === 'string' ? init.body : '',
    });
    return answering()(url);
  };
}

/** The decide POSTs: `path` starts with `/v1/decide/`. */
const decides = (seen: readonly Sent[]): Sent[] =>
  seen.filter((s) => s.path.startsWith('/v1/decide/'));

const refusing: typeof fetch = async (url) =>
  (url instanceof Request ? url.url : url.toString()).endsWith('/health')
    ? new Response(JSON.stringify({ status: 'ok' }))
    : new Response(JSON.stringify({ error: 'bad request' }), { status: 400 });

const failLaunch = async (): Promise<LaunchResult> => {
  assert.fail('the gateway answers /health, so no launch');
};

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
}

function withToken(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-plugin-cfg-'));
  writeFileSync(join(dir, 'control-token'), 'a'.repeat(43));
  return dir;
}

/** A gateway that records POSTs and reports the mode it was last switched to. */
function controllable(posts: string[]): typeof fetch {
  let mode = 'shadow';
  return async (url, init) => {
    const path = url instanceof Request ? url.url : url.toString();
    if (init?.method === 'POST') {
      posts.push(new URL(path).pathname);
      if (path.endsWith('/mode'))
        mode = (
          JSON.parse(typeof init.body === 'string' ? init.body : '{}') as {
            mode: string;
          }
        ).mode;
      return new Response('{}');
    }
    return answering(mode)(url);
  };
}

afterEach(() => deactivate());

describe('worker commands and preload', () => {
  it('switches command-risk to act and back through the commands', async () => {
    const posts: string[] = [];
    const f = fakeOrca();
    activateWith(f.orca, {
      fetch: controllable(posts),
      root: root(),
      env: { LOCAL_DECIDER_CONFIG_DIR: withToken() },
    });
    await settle();
    const act = await f.commands.get(ACT_COMMAND)?.({});
    assert.match(String(act), /command-risk is now act/);
    const shadow = await f.commands.get(SHADOW_COMMAND)?.({});
    assert.match(String(shadow), /command-risk is now shadow/);
    assert.deepEqual(posts, ['/v1/policies/command-risk/mode', '/v1/policies/command-risk/mode']);
  });

  it('explains a mode switch that needs a token the plugin does not have', async () => {
    const f = fakeOrca();
    activateWith(f.orca, {
      fetch: answering(),
      root: root(),
      env: { LOCAL_DECIDER_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'orca-plugin-none-')) },
    });
    await settle();
    const result = await f.commands.get(ACT_COMMAND)?.({});
    assert.match(String(result), /could not switch command-risk/);
  });

  it('survives a preload that rejects or whose log throws', async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onRejection);
    try {
      const throwing: typeof fetch = async (url, init) => {
        if (init?.method === 'POST') throw new Error('boom');
        return answering()(url);
      };
      const f = fakeOrca({ preloadModel: true });
      f.orca.log = (m) => {
        f.logs.push(m);
        if (m.includes('preload')) throw new Error('log failed');
      };
      activateWith(f.orca, {
        fetch: throwing,
        root: root(),
        env: { LOCAL_DECIDER_CONFIG_DIR: withToken() },
      });
      await settle();
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(rejections, []);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  it('loads the model at start-up only when preloadModel is on', async () => {
    const off: string[] = [];
    const a = fakeOrca();
    activateWith(a.orca, {
      fetch: controllable(off),
      root: root(),
      env: { LOCAL_DECIDER_CONFIG_DIR: withToken() },
    });
    await settle();
    assert.deepEqual(off, []);
    deactivate();

    const on: string[] = [];
    const b = fakeOrca({ preloadModel: true });
    activateWith(b.orca, {
      fetch: controllable(on),
      root: root(),
      env: { LOCAL_DECIDER_CONFIG_DIR: withToken() },
    });
    await settle();
    assert.deepEqual(on, ['/v1/engine/load']);
    assert.ok(b.logs.some((l) => l.includes('preload: ok')));
  });
});

describe('worker', () => {
  it('denies through the hook and shows the status', async () => {
    const f = fakeOrca({ statusBar: 'always' });
    activateWith(f.orca, { fetch: answering(), root: root(), env: {} });
    await settle();
    const result = await f.hooks[0]?.(event());
    assert.match(result?.deny ?? '', /^local-decider command-risk: deny/);
    const update = f.calls.find((c) => c.method === 'statusBar.update');
    assert.deepEqual(update?.params, {
      id: STATUS_ITEM,
      icon: 'zap',
      text: '',
      tone: 'success',
      tooltip: 'local-decider: guard on; command-risk in shadow (model only records)',
      visible: true,
    });
    const report = String(await f.commands.get(STATUS_COMMAND)?.(undefined));
    assert.match(report, /^Gateway ok/);
    assert.match(report, /Command risk: shadow\./);
  });

  it('status command notifies and returns the report', async () => {
    const f = fakeOrca({ statusBar: 'always' });
    activateWith(f.orca, { fetch: answering(), root: root(), env: {} });
    await settle();
    const report = String(await f.commands.get(STATUS_COMMAND)?.(undefined));
    assert.match(report, /^Gateway ok/);
    assert.match(report, /Settings:/);
    const shown = f.calls.filter((c) => c.method === 'notifications.show');
    assert.equal(shown.length, 1);
    const params = shown[0]?.params as { title: string; body: string };
    assert.match(params.title, /^local-decider: Gateway ok/);
    assert.match(params.body, /Command risk/);
    assert.doesNotMatch(params.body, /Settings:/);
  });

  it('sends one statusBar.update for two ticks with equal params', async () => {
    const f = fakeOrca({ statusBar: 'always' });
    const rt = activateWith(f.orca, { fetch: answering(), root: root(), env: {} });
    await settle();
    await rt.checkHealth();
    const before = f.calls.filter((c) => c.method === 'statusBar.update').length;
    await rt.checkHealth();
    await rt.checkHealth();
    assert.equal(f.calls.filter((c) => c.method === 'statusBar.update').length, before);
  });

  it('hides the item while all is well in the default problems display', async () => {
    const f = fakeOrca();
    activateWith(f.orca, { fetch: answering(), root: root(), env: {} });
    await settle();
    const updates = f.calls.filter((c) => c.method === 'statusBar.update');
    assert.ok(updates.length > 0);
    for (const u of updates) assert.deepEqual(u.params, { id: STATUS_ITEM, visible: false });
  });

  it('shows the item on a problem in the default problems display', async () => {
    const f = fakeOrca();
    activateWith(f.orca, { fetch: offline, root: root(), env: {}, launch: failLaunch });
    await settle();
    const last = f.calls.filter((c) => c.method === 'statusBar.update').at(-1)?.params;
    assert.equal((last as { visible: boolean }).visible, true);
    assert.equal((last as { text: string }).text, 'ld: offline');
  });

  it('re-renders at once when the status bar setting changes', async () => {
    const f = fakeOrca({ statusBar: 'always' });
    activateWith(f.orca, { fetch: answering(), root: root(), env: {} });
    await settle();
    f.calls.length = 0;
    f.settings['statusBar'] = 'off';
    for (const handler of f.changed) handler({ key: 'statusBar' });
    await settle();
    const first = f.calls.find((c) => c.method === 'statusBar.update');
    assert.deepEqual(first?.params, { id: STATUS_ITEM, visible: false });
  });

  it('keeps guard+model in the tooltip when the gateway enforces', async () => {
    const f = fakeOrca({ statusBar: 'always' });
    activateWith(f.orca, { fetch: answering('act'), root: root(), env: {} });
    await settle();
    const update = f.calls.find((c) => c.method === 'statusBar.update');
    const params = update?.params as { tooltip: string } | undefined;
    assert.match(params?.tooltip ?? '', /command-risk in act/);
    const report = String(await f.commands.get(STATUS_COMMAND)?.(undefined));
    assert.match(report, /Command risk: act\./);
  });

  it('shows a gateway that refuses decide calls as rejected, across health polls', async () => {
    const f = fakeOrca();
    activateWith(f.orca, { fetch: refusing, root: root(), env: {}, launch: failLaunch });
    await settle();
    assert.equal(await f.hooks[0]?.(event()), undefined);
    const report = String(await f.commands.get(STATUS_COMMAND)?.(undefined));
    const updates = f.calls.filter((c) => c.method === 'statusBar.update');
    const last = updates.at(-1)?.params as { text: string; tone: string };
    assert.equal(last.text, 'ld: rejected');
    assert.equal(last.tone, 'warning');
    assert.match(report, /^Gateway refuses this plugin/);
    assert.match(report, /hint: the gateway refused/);
  });

  it('starts an offline gateway once, with the pinned version', async () => {
    const f = fakeOrca();
    const seen: LaunchOptions[] = [];
    const launch = async (o: LaunchOptions): Promise<LaunchResult> => {
      seen.push(o);
      return { ok: false, status: 'not-installed', message: 'not installed' };
    };
    activateWith(f.orca, { fetch: offline, root: root(), env: {}, launch });
    await settle();
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.pinnedVersion, '7.7.7');
    assert.equal(seen[0]?.clientId, 'orca/9.9.9');
    assert.ok(f.logs.some((l) => l.includes('not installed')));
    assert.equal(await f.hooks[0]?.(event()), undefined);
    const started = String(await f.commands.get(START_COMMAND)?.(undefined));
    assert.match(started, /not installed/);
    assert.equal(seen.length, 2);
  });

  it('does not start the gateway when auto-start is off', async () => {
    const f = fakeOrca({ autoStart: false });
    let launched = false;
    const launch = async (): Promise<LaunchResult> => {
      launched = true;
      return { ok: true, status: 'running', message: '' };
    };
    activateWith(f.orca, { fetch: offline, root: root(), env: {}, launch });
    await settle();
    assert.equal(launched, false);
  });
});

const SECRET = 'secret-bearer-0123456789';
const ENV_TOKEN = 'env-bearer-0123456789abc';

describe('worker launcher env', () => {
  it('strips the bearer token and sets LOCAL_DECIDER_AUTOINSTALL only when Install the gateway is on', () => {
    const env = { LOCAL_DECIDER_TOKEN: ENV_TOKEN, LOCAL_DECIDER_AUTOINSTALL: '1', KEEP: 'x' };
    const before = { ...env };
    const off = launcherEnv(env, parseSettings({}));
    const on = launcherEnv(env, parseSettings({ autoInstall: true }));
    assert.deepEqual(off, { KEEP: 'x' });
    assert.deepEqual(on, { KEEP: 'x', LOCAL_DECIDER_AUTOINSTALL: '1' });
    assert.deepEqual(env, before);
    assert.notEqual(off, env);
    assert.notEqual(on, env);
  });

  it('hands the launcher no bearer token, with Install the gateway off or on', async () => {
    for (const autoInstall of [false, true]) {
      const f = fakeOrca({ autoInstall });
      const seen: LaunchOptions[] = [];
      const launch = async (options: LaunchOptions): Promise<LaunchResult> => {
        seen.push(options);
        return { ok: false, status: 'not-installed', message: 'not installed' };
      };
      const env = { LOCAL_DECIDER_TOKEN: ENV_TOKEN };
      activateWith(f.orca, { fetch: offline, root: root(), env, launch });
      await settle();
      deactivate();
      assert.equal(seen.length, 1);
      assert.equal(seen[0]?.env['LOCAL_DECIDER_TOKEN'], undefined);
      assert.equal(JSON.stringify(seen[0]?.env).includes(ENV_TOKEN), false);
      assert.equal(seen[0]?.env['LOCAL_DECIDER_AUTOINSTALL'], autoInstall ? '1' : undefined);
      assert.deepEqual(env, { LOCAL_DECIDER_TOKEN: ENV_TOKEN });
    }
  });

  it('keeps the bearer token out of the gateway ensure child env', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-launch-')));
    try {
      const cli = join(dir, 'local-decider');
      writeFileSync(cli, '#!/usr/bin/env node\n');
      const seen: LaunchOptions[] = [];
      const f = fakeOrca({ autoInstall: false });
      const env = {
        LOCAL_DECIDER_TOKEN: ENV_TOKEN,
        LOCAL_DECIDER_BIN: cli,
        LOCAL_DECIDER_HOME: join(dir, 'data'),
      };
      const launch = async (options: LaunchOptions): Promise<LaunchResult> => {
        seen.push(options);
        return { ok: false, status: 'not-installed', message: 'not installed' };
      };
      activateWith(f.orca, { fetch: offline, root: root(), env, launch });
      await settle();
      deactivate();

      const children: NodeJS.ProcessEnv[] = [];
      const exec: ExecFile = async (_file, _args, opts) => {
        children.push(opts.env);
        return {
          stdout: JSON.stringify({
            listener: 'started',
            engine: { status: 'degraded', engineState: 'starting', detail: null },
            message: 'gateway started',
          }),
          stderr: '',
        };
      };
      const options = seen[0];
      assert.ok(options);
      const result = await launchGateway({
        ...options,
        deps: {
          fetch: offline,
          nodeReleaseName: 'node',
          nodeVersion: '24.15.0',
          execPath: '/trusted/node',
          execFile: exec,
        },
      });
      assert.equal(children.length, 1, result.message);
      assert.equal(children[0]?.['LOCAL_DECIDER_TOKEN'], undefined);
      assert.equal(JSON.stringify(children[0]).includes(ENV_TOKEN), false);
      assert.equal(children[0]?.['LOCAL_DECIDER_BIN'], cli);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const outdatedLogs = (f: FakeOrca): string[] =>
  f.logs.filter((l) => l.includes('is older than 3.5.0'));

describe('worker outdated gateway', () => {
  const configBody = { cli: { node: '/opt/n/node', script: '/opt/ld/cli.js' }, config: {} };
  /** A gateway reporting `gateway.version`; decide calls answer a decision only when `accepts`. */
  function versioned(gateway: { version: string; accepts: boolean }): typeof fetch {
    return async (url) => {
      const path = url instanceof Request ? url.url : url.toString();
      if (path.endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'ok', version: gateway.version }));
      }
      if (path.endsWith('/v1/policies')) {
        return new Response(JSON.stringify([{ id: 'command-risk', mode: 'shadow' }]));
      }
      if (path.endsWith('/v1/config')) return new Response(JSON.stringify(configBody));
      return gateway.accepts
        ? new Response(JSON.stringify(decision()))
        : new Response(JSON.stringify({ error: 'bad request' }), { status: 400 });
    };
  }

  it('shows ld: outdated, never launches and logs once across polls', async () => {
    const f = fakeOrca();
    const rt = activateWith(f.orca, {
      fetch: versioned({ version: '3.4.0', accepts: false }),
      root: root(),
      env: {},
      launch: failLaunch,
      findCli: () => null,
    });
    await settle();
    await rt.checkHealth();
    await rt.checkHealth();
    assert.equal(await f.hooks[0]?.(event()), undefined);
    assert.equal(rt.health, 'outdated');
    const last = f.calls.filter((c) => c.method === 'statusBar.update').at(-1)?.params as {
      text: string;
      tone: string;
    };
    assert.equal(last.text, 'ld: outdated');
    assert.equal(last.tone, 'warning');
    assert.deepEqual(outdatedLogs(f), [
      'local-decider: gateway v3.4.0 is older than 3.5.0 and refuses Orca\'s calls; run "local-decider: Show status" for the restart command',
    ]);
  });

  it('prints the restart command with the CLI it finds, not the stale gateway CLI', async () => {
    const f = fakeOrca();
    const rt = activateWith(f.orca, {
      fetch: versioned({ version: '3.4.0', accepts: false }),
      root: root(),
      env: { LOCAL_DECIDER_CONFIG_DIR: withToken() },
      launch: failLaunch,
      findCli: () => ({ path: '/m/cli.js', source: 'managed' }),
    });
    await settle();
    const report = String(await f.commands.get(STATUS_COMMAND)?.(undefined));
    assert.match(report, /^Gateway too old for this plugin · v3\.4\.0/);
    assert.match(report, /Run: node '\/m\/cli\.js' gateway restart/);
    assert.doesNotMatch(report, /\/opt\/n\/node|\/opt\/ld\/cli\.js/);
    assert.doesNotMatch(report, /hint: the gateway refused/);
    assert.deepEqual(rt.panelState().cli, { command: "node '/m/cli.js'" });
  });

  it('prints the npm install of the pinned version when no CLI is found', async () => {
    const f = fakeOrca();
    activateWith(f.orca, {
      fetch: versioned({ version: '3.4.0', accepts: false }),
      root: root(),
      env: {},
      launch: failLaunch,
      findCli: () => null,
    });
    await settle();
    const report = String(await f.commands.get(STATUS_COMMAND)?.(undefined));
    assert.match(
      report,
      /Run: npm install --global @ziptie-soft\/local-decider@7\.7\.7 && local-decider gateway restart/,
    );
  });

  it('returns to ok once the gateway reports 3.5.0', async () => {
    const gateway = { version: '3.4.0', accepts: false };
    const f = fakeOrca();
    const rt = activateWith(f.orca, {
      fetch: versioned(gateway),
      root: root(),
      env: {},
      launch: failLaunch,
      findCli: () => null,
    });
    await settle();
    assert.equal(rt.health, 'outdated');
    gateway.version = '3.5.0';
    gateway.accepts = true;
    assert.equal(await rt.checkHealth(), 'ok');
  });

  it('is not outdated when a gateway reporting an old version returns a decision', async () => {
    const f = fakeOrca();
    const rt = activateWith(f.orca, {
      fetch: versioned({ version: '3.4.0', accepts: true }),
      root: root(),
      env: {},
      launch: failLaunch,
      findCli: () => null,
    });
    await settle();
    assert.equal(rt.health, 'outdated');
    const result = await f.hooks[0]?.(event());
    assert.match(result?.deny ?? '', /^local-decider command-risk: deny/);
    assert.equal(rt.health, 'ok');
    assert.equal(await rt.checkHealth(), 'ok');
  });
});

describe('worker CLI command', () => {
  const configBody = { cli: { node: '/opt/n/node', script: '/opt/ld/cli.js' }, config: {} };
  const configFetch: typeof fetch = async (url) => {
    const path = url instanceof Request ? url.url : url.toString();
    return path.endsWith('/v1/config')
      ? new Response(JSON.stringify(configBody))
      : new Response(JSON.stringify({ status: 'ok' }));
  };

  it('prefers the local gateway CLI, quoted', async () => {
    const f = fakeOrca();
    const rt = activateWith(f.orca, {
      fetch: configFetch,
      root: root(),
      env: { LOCAL_DECIDER_CONFIG_DIR: withToken() },
      launch: failLaunch,
      findCli: () => ({ path: '/x/local-decider', source: 'path' }),
    });
    await settle();
    assert.deepEqual(rt.panelState().cli, { command: "'/opt/n/node' '/opt/ld/cli.js'" });
  });

  it('falls back to the CLI the launcher finds, then to missing', async () => {
    const f = fakeOrca();
    let found: { path: string; source: 'path' } | null = {
      path: '/x/local-decider',
      source: 'path',
    };
    const rt = activateWith(f.orca, {
      fetch: answering(),
      root: root(),
      env: {},
      launch: failLaunch,
      findCli: () => found,
    });
    await settle();
    assert.deepEqual(rt.panelState().cli, { command: 'local-decider' });
    found = null;
    const cli = rt.panelState().cli;
    assert.ok('missing' in cli && cli.missing.version.length > 0);
  });
});

describe('worker gateway token', () => {
  it('tells the panel where the token comes from, never the value', async () => {
    const f = fakeOrca();
    withSecrets(f, { value: SECRET });
    const rt = activateWith(f.orca, {
      fetch: answering(),
      env: {},
      launch: failLaunch,
      root: root(),
    });
    await settle();
    assert.deepEqual(rt.panelState().token, {
      source: 'secret',
      storage: 'os-keyring',
      sent: true,
    });
    assert.equal(JSON.stringify(rt.panelState()).includes(SECRET), false);
  });

  it('says the token is not sent over plain http to another host', async () => {
    const f = fakeOrca({ gatewayUrl: 'http://gateway.lan:8765' });
    withSecrets(f, { value: SECRET });
    const rt = activateWith(f.orca, {
      fetch: offline,
      env: {},
      launch: async () => ({ ok: false, status: 'remote', message: 'remote' }),
      root: root(),
    });
    await settle();
    assert.deepEqual(rt.panelState().token, {
      source: 'secret',
      storage: 'os-keyring',
      sent: false,
    });
  });

  it('reloadToken picks up a changed secret', async () => {
    const f = fakeOrca();
    const seen: Sent[] = [];
    const store = { value: SECRET };
    withSecrets(f, store);
    const rt = activateWith(f.orca, {
      fetch: recordingAnswers(seen),
      env: {},
      launch: failLaunch,
      root: root(),
    });
    await settle();
    store.value = 'rotated-bearer-0123456789';
    const state = await rt.reloadToken();
    assert.equal(state.token.source, 'secret');
    await f.hooks[0]?.(event());
    assert.equal(decides(seen).at(-1)?.auth, 'Bearer rotated-bearer-0123456789');
  });

  it('sends the stored secret as the bearer, never in the decide body', async () => {
    const f = fakeOrca();
    const seen: Sent[] = [];
    withSecrets(f, { value: SECRET });
    activateWith(f.orca, {
      fetch: recordingAnswers(seen),
      env: {},
      launch: failLaunch,
      root: root(),
    });
    await settle();
    await f.hooks[0]?.(event());
    const posts = decides(seen);
    assert.ok(posts.length > 0);
    for (const request of posts) {
      assert.equal(request.auth, `Bearer ${SECRET}`);
      assert.equal(request.body.includes(SECRET), false);
    }
    assert.ok(seen.filter((s) => s.auth !== null).every((s) => s.auth === `Bearer ${SECRET}`));
  });

  it('prefers the stored secret over LOCAL_DECIDER_TOKEN', async () => {
    const f = fakeOrca();
    const seen: Sent[] = [];
    withSecrets(f, { value: SECRET });
    activateWith(f.orca, {
      fetch: recordingAnswers(seen),
      env: { LOCAL_DECIDER_TOKEN: ENV_TOKEN },
      launch: failLaunch,
      root: root(),
    });
    await settle();
    await f.hooks[0]?.(event());
    assert.ok(decides(seen).every((s) => s.auth === `Bearer ${SECRET}`));
  });

  it('falls back to a valid LOCAL_DECIDER_TOKEN outside Orca', async () => {
    const f = fakeOrca();
    const seen: Sent[] = [];
    withSecrets(f, { value: null });
    activateWith(f.orca, {
      fetch: recordingAnswers(seen),
      env: { LOCAL_DECIDER_TOKEN: ENV_TOKEN },
      launch: failLaunch,
      root: root(),
    });
    await settle();
    await f.hooks[0]?.(event());
    assert.ok(decides(seen).every((s) => s.auth === `Bearer ${ENV_TOKEN}`));
  });

  it('sends no bearer for an invalid LOCAL_DECIDER_TOKEN', async () => {
    const f = fakeOrca();
    const seen: Sent[] = [];
    withSecrets(f, { value: null });
    activateWith(f.orca, {
      fetch: recordingAnswers(seen),
      env: { LOCAL_DECIDER_TOKEN: 'short' },
      launch: failLaunch,
      root: root(),
    });
    await settle();
    await f.hooks[0]?.(event());
    assert.ok(decides(seen).length > 0);
    assert.ok(seen.every((s) => s.auth === null));
  });

  it('re-reads the secret when the settings change', async () => {
    const f = fakeOrca();
    const seen: Sent[] = [];
    const store = { value: SECRET };
    withSecrets(f, store);
    activateWith(f.orca, {
      fetch: recordingAnswers(seen),
      env: {},
      launch: failLaunch,
      root: root(),
    });
    await settle();
    store.value = 'rotated-bearer-0123456789';
    f.changed[0]?.({});
    await settle();
    await f.hooks[0]?.(event());
    assert.equal(decides(seen).at(-1)?.auth, 'Bearer rotated-bearer-0123456789');
  });

  it('keeps the bearer out of logs, the status, panel state and the launcher env', async () => {
    const f = fakeOrca();
    const seen: LaunchOptions[] = [];
    const launch = async (options: LaunchOptions): Promise<LaunchResult> => {
      seen.push(options);
      return { ok: false, status: 'not-installed', message: 'not installed' };
    };
    withSecrets(f, { value: SECRET });
    const rt = activateWith(f.orca, {
      fetch: offline,
      env: { LOCAL_DECIDER_TOKEN: ENV_TOKEN },
      launch,
      root: root(),
    });
    await settle();
    const statusResult = await f.commands.get(STATUS_COMMAND)?.(undefined);
    const startResult = await f.commands.get(START_COMMAND)?.(undefined);
    for (const token of [SECRET, ENV_TOKEN]) {
      assert.equal(f.logs.join('\n').includes(token), false);
      assert.equal(String(statusResult).includes(token), false);
      assert.equal(String(startResult).includes(token), false);
      assert.equal(JSON.stringify(rt.panelState()).includes(token), false);
      assert.equal(JSON.stringify(seen.map((o) => o.env)).includes(token), false);
    }
    assert.ok(seen.length >= 1);
  });

  it('does not hold a hook up while the secret store never answers', async () => {
    const f = fakeOrca();
    f.orca.host.call = async (method, params) => {
      f.calls.push({ method, params });
      if (method === 'secrets.get' || method === 'secrets.protection') return new Promise(() => {});
      return {};
    };
    activateWith(f.orca, { fetch: answering(), env: {}, launch: failLaunch, root: root() });
    const started = Date.now();
    await f.hooks[0]?.(event());
    const send = await f.sendHooks[0]?.({
      terminalId: 'term-1',
      text: 'git push --force origin main',
      enter: true,
      inputKind: 'driving',
    });
    assert.ok(Date.now() - started < 500);
    assert.match(send?.deny ?? '', /force-push/);
  });
});

/** A gateway whose routing policy is in act mode and routes every launch to claude/haiku. */
const routingAct: typeof fetch = async (url) => {
  const path = url instanceof Request ? url.url : url.toString();
  if (path.endsWith('/health')) return new Response(JSON.stringify({ status: 'ok' }));
  if (path.endsWith('/v1/policies')) {
    return new Response(
      JSON.stringify([
        { id: 'command-risk', mode: 'shadow' },
        { id: 'routing', mode: 'act' },
      ]),
    );
  }
  return new Response(
    JSON.stringify({
      ...decision({ action: 'route:fast' }),
      route: { preset: 'fast', model: 'claude/haiku', thinking: 'low' },
    }),
  );
};

/** A gateway whose turn-outcome policy is in act mode. */
const turnOutcomeAct: typeof fetch = async (url) =>
  (url instanceof Request ? url.url : String(url)).endsWith('/v1/policies')
    ? new Response(JSON.stringify([{ id: 'turn-outcome', mode: 'act' }]))
    : routingAct(url);

const launch: LaunchBeforeEvent = {
  agent: 'claude',
  workspaceId: 'repo::/home/u/proj',
  workspaceKind: 'worktree',
  terminalId: 'term-1',
  command: "claude '--model' 'opus' '--' 'Rename foo'",
  env: { A: '1' },
};

/** What the launch hook returns when only the wrapper env changes. */
const envOnly = { ...next(launch), env: { A: '1', LIG_DISABLE: '1' } };

/** Orca's `next`: the (changed) event, marked to continue the chain. */
function next(e?: LaunchBeforeEvent): HookContinue {
  return { __hookContinue: true, ...e };
}

describe('worker launch routing', () => {
  it('rewrites the launch command when routing is in act mode', async () => {
    const f = fakeOrca();
    activateWith(f.orca, { fetch: routingAct, root: root(), launch: failLaunch });
    await settle();
    const out = (await f.launchHooks[0]?.(launch, next)) as unknown as LaunchBeforeEvent;
    assert.equal(out.command, "claude '--model' 'haiku' '--effort' 'low' '--' 'Rename foo'");
    assert.deepEqual(out.env, { A: '1', LIG_DISABLE: '1' });
    assert.ok(f.logs.some((l) => l.includes('routing route:fast → claude/haiku')));
  });

  it('backs off after a refused route and shows the gateway as refusing', async () => {
    const f = fakeOrca();
    let decisionCalls = 0;
    const refusingRoutes: typeof fetch = async (url, init) => {
      if (init?.method === 'POST') decisionCalls += 1;
      return routingAct(url).then((r) =>
        init?.method === 'POST' ? new Response('{}', { status: 400 }) : r,
      );
    };
    const rt = activateWith(f.orca, { fetch: refusingRoutes, root: root(), launch: failLaunch });
    await settle();
    assert.deepEqual(await f.launchHooks[0]?.(launch, next), envOnly);
    assert.deepEqual(await f.launchHooks[0]?.(launch, next), envOnly);
    assert.equal(decisionCalls, 1);
    assert.equal(rt.health, 'rejected');
  });

  it('reads the turn-outcome mode for the panel', async () => {
    const f = fakeOrca();
    const rt = activateWith(f.orca, { fetch: turnOutcomeAct, root: root(), launch: failLaunch });
    await settle();
    assert.equal(rt.panelState().turnOutcomeMode, 'act');
  });

  it('health check reads policies once', async () => {
    const f = fakeOrca();
    let reads = 0;
    const counting: typeof fetch = async (url) => {
      if ((url instanceof Request ? url.url : String(url)).endsWith('/v1/policies')) reads += 1;
      return turnOutcomeAct(url);
    };
    const rt = activateWith(f.orca, { fetch: counting, root: root(), launch: failLaunch });
    await settle();
    reads = 0;
    await rt.checkHealth();
    assert.equal(reads, 1);
    assert.deepEqual(rt.policies, [{ id: 'turn-outcome', mode: 'act' }]);
    assert.equal(rt.turnOutcomeMode, 'act');
    assert.equal(rt.gatewayMode, 'unknown');
  });

  it('passes the launch when routing is off in the settings', async () => {
    const f = fakeOrca({ routing: 'off' });
    activateWith(f.orca, { fetch: routingAct, root: root(), launch: failLaunch });
    await settle();
    assert.deepEqual(await f.launchHooks[0]?.(launch, next), envOnly);
  });

  it('only adds the wrapper env when the gateway is offline', async () => {
    const f = fakeOrca({ autoStart: false });
    activateWith(f.orca, { fetch: offline, root: root() });
    await settle();
    assert.deepEqual(await f.launchHooks[0]?.(launch, next), envOnly);
  });

  it('adds the wrapper env next to a rewritten command and keeps every entry', async () => {
    const f = fakeOrca();
    activateWith(f.orca, { fetch: routingAct, root: root(), launch: failLaunch });
    await settle();
    const out = (await f.launchHooks[0]?.(launch, next)) as unknown as LaunchBeforeEvent;
    assert.notEqual(out.command, launch.command);
    assert.deepEqual(out.env, { A: '1', LIG_DISABLE: '1' });
  });

  it('keeps a LIG_DISABLE value the launch already sets', async () => {
    const f = fakeOrca();
    activateWith(f.orca, { fetch: offline, root: root(), launch: failLaunch });
    await settle();
    const set = { ...launch, env: { LIG_DISABLE: '0', A: '1' } };
    assert.equal(await f.launchHooks[0]?.(set, next), undefined);
  });

  it('leaves the launch alone when Mode is off', async () => {
    const f = fakeOrca({ mode: 'off' });
    activateWith(f.orca, { fetch: routingAct, root: root(), launch: failLaunch });
    await settle();
    assert.equal(await f.launchHooks[0]?.(launch, next), undefined);
  });
});

/** A timer that runs only the 60 s hook wait when `fire()` is called; others never run. */
function hookTimers(): {
  after: (fn: () => void, ms: number) => () => void;
  fire(): void;
} {
  const waits = new Set<() => void>();
  return {
    after: (fn, ms) => {
      if (ms !== 60_000) return () => {};
      waits.add(fn);
      return () => {
        waits.delete(fn);
      };
    },
    fire() {
      for (const fn of waits) {
        waits.delete(fn);
        fn();
      }
    },
  };
}

const warned = (logs: string[]): string[] =>
  logs.filter((l) => l.startsWith('local-decider: no agent status from terminal'));

describe('worker agent hook watch', () => {
  it('warns once and shows a panel count for a launch with no status', async () => {
    const f = fakeOrca();
    const timers = hookTimers();
    const rt = activateWith(f.orca, {
      fetch: offline,
      root: root(),
      launch: failLaunch,
      after: timers.after,
    });
    await settle();
    await f.launchHooks[0]?.(launch, next);
    assert.equal(rt.panelState().hooksMissing, undefined);
    timers.fire();
    assert.equal(rt.panelState().hooksMissing, 1);
    assert.equal(warned(f.logs).length, 1);
    assert.match(warned(f.logs)[0] ?? '', /terminal term-1 after 60 s; a PTY wrapper/);
    f.statusHandlers[0]?.({ terminalId: 'term-1' });
    assert.equal(rt.panelState().hooksMissing, undefined);
  });

  it('says nothing when a status arrives in time', async () => {
    const f = fakeOrca();
    const timers = hookTimers();
    const rt = activateWith(f.orca, {
      fetch: offline,
      root: root(),
      launch: failLaunch,
      after: timers.after,
    });
    await settle();
    await f.launchHooks[0]?.(launch, next);
    f.statusHandlers[0]?.({ terminalId: 'term-1' });
    timers.fire();
    assert.equal(rt.panelState().hooksMissing, undefined);
    assert.deepEqual(warned(f.logs), []);
  });

  it('ignores codex launches, launches without a terminal and Mode off', async () => {
    const f = fakeOrca();
    const timers = hookTimers();
    const rt = activateWith(f.orca, {
      fetch: offline,
      root: root(),
      launch: failLaunch,
      after: timers.after,
    });
    await settle();
    await f.launchHooks[0]?.({ ...launch, agent: 'codex' }, next);
    const { terminalId: _unused, ...noTerminal } = launch;
    await f.launchHooks[0]?.(noTerminal, next);
    timers.fire();
    assert.equal(rt.panelState().hooksMissing, undefined);
    assert.deepEqual(warned(f.logs), []);
  });
});

describe('worker terminal sends', () => {
  it('guards a terminal again once agents.list no longer shows its agent', async () => {
    const f = fakeOrca();
    let listed: { terminalId: string }[] = [{ terminalId: 'term-1' }];
    f.orca.host.call = async (method, params) => {
      f.calls.push({ method, params });
      return method === 'agents.list' ? { agents: listed } : {};
    };
    activateWith(f.orca, { fetch: offline, root: root(), launch: failLaunch });
    await settle();
    const risky = { terminalId: 'term-1', text: 'git push --force origin main', enter: true };
    const hook = f.sendHooks[0];
    f.statusHandlers[0]?.({ terminalId: 'term-1', workspaceListId: 'ws-1', workspaceId: 'ws-0' });
    assert.equal(await hook?.({ ...risky, inputKind: 'driving' }), undefined);
    listed = [];
    assert.match((await hook?.({ ...risky, inputKind: 'driving' }))?.deny ?? '', /force-push/);
    const lists = f.calls.filter((c) => c.method === 'agents.list');
    assert.deepEqual(lists[0]?.params, { workspaceId: 'ws-1' });
  });

  it('refuses a risky shell command, skips agent terminals and logs no text', async () => {
    const f = fakeOrca();
    activateWith(f.orca, { fetch: offline, root: root(), launch: failLaunch });
    await settle();
    const risky = { terminalId: 'term-1', text: 'git push --force origin main', enter: true };
    const hook = f.sendHooks[0];
    const result = await hook?.({ ...risky, inputKind: 'driving' });
    assert.match(result?.deny ?? '', /^local-decider guard: force-push/);
    const refusal = f.logs.find((m) => m.startsWith('local-decider: refused a terminal send: '));
    assert.ok(refusal);
    assert.doesNotMatch(refusal, /origin main/);
    f.statusHandlers[0]?.({ terminalId: 'term-1' });
    assert.equal(await hook?.({ ...risky, inputKind: 'driving' }), undefined);
  });
});

/** Answers `/v1/decide/turn-outcome` with an enforced notify and records the POSTed bodies. */
function turning(bodies: unknown[]): typeof fetch {
  return async (url, init) => {
    const path = url instanceof Request ? url.url : url.toString();
    if (path.endsWith('/v1/decide/turn-outcome')) {
      bodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
      return new Response(
        JSON.stringify(
          decision({
            action: 'notify',
            answers: { outcome: { answer: 'stuck', confidence: 0.8 } },
          }),
        ),
      );
    }
    return answering()(url);
  };
}

describe('worker end of turn', () => {
  const working = { workspaceId: 'repo-1::/home/u/proj', paneKey: 'p', terminalId: 'term-1' };

  it('classifies a turn that ends, notifies, and logs no terminal text', async () => {
    const bodies: unknown[] = [];
    const f = fakeOrca();
    f.orca.host.call = async (method, params) => {
      f.calls.push({ method, params });
      return method === 'terminal.read' ? { lines: ['secret-token-xyz', 'gave up'] } : {};
    };
    activateWith(f.orca, {
      fetch: turning(bodies),
      root: root(),
      launch: failLaunch,
      delay: async () => {},
    });
    await settle();
    f.statusHandlers[0]?.({ ...working, state: 'working' });
    f.statusHandlers[0]?.({ ...working, title: 'Build', state: 'done' });
    await settle();
    assert.equal(bodies.length, 1);
    assert.equal((bodies[0] as { harness: string }).harness, 'orca');
    const shown = f.calls.filter((c) => c.method === 'notifications.show');
    assert.deepEqual(
      shown.map((c) => (c.params as { title: string }).title),
      ['local-decider: Build stuck'],
    );
    assert.ok(f.logs.includes('local-decider: turn-outcome stuck (notified)'));
    assert.ok(f.logs.every((l) => !l.includes('secret-token-xyz')));
  });

  it('still tracks the agent terminal for the send guard', async () => {
    const f = fakeOrca({ turnOutcome: 'off' });
    activateWith(f.orca, { fetch: offline, root: root(), launch: failLaunch });
    await settle();
    f.statusHandlers[0]?.({ ...working, state: 'working' });
    f.statusHandlers[0]?.({ ...working, state: 'done' });
    await settle();
    assert.equal(f.calls.filter((c) => c.method === 'terminal.read').length, 0);
    const risky = { terminalId: 'term-1', text: 'git push --force origin main', enter: true };
    assert.equal(await f.sendHooks[0]?.({ ...risky, inputKind: 'driving' }), undefined);
  });
});

describe('worker recent stats', () => {
  const ROW = { policy: 'command-risk', decisions: 4 };

  /** A gateway that counts `/v1/stats` calls; `down` makes them fail. */
  function statsGateway(version: string | undefined): {
    state: {
      urls: string[];
      down: boolean;
      hold: Promise<void> | undefined;
      rows: unknown[];
    };
    fetch: typeof fetch;
  } {
    const state = {
      urls: [] as string[],
      down: false,
      hold: undefined as Promise<void> | undefined,
      rows: [ROW] as unknown[],
    };
    const f: typeof fetch = async (url) => {
      const path = url instanceof Request ? url.url : url.toString();
      if (path.includes('/v1/stats')) {
        state.urls.push(path);
        await state.hold;
        if (state.down) throw new Error('ECONNREFUSED');
        return new Response(JSON.stringify(state.rows));
      }
      if (path.endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'ok', ...(version ? { version } : {}) }));
      }
      return answering()(url);
    };
    return { state, fetch: f };
  }

  async function runtime(version: string | undefined): Promise<{
    rt: ReturnType<typeof activateWith>;
    clock: { t: number };
    state: ReturnType<typeof statsGateway>['state'];
    fetch: typeof fetch;
  }> {
    const clock = { t: 1_000_000 };
    const g = statsGateway(version);
    const rt = activateWith(fakeOrca().orca, {
      fetch: g.fetch,
      env: {},
      launch: failLaunch,
      root: root(),
      now: () => clock.t,
    });
    await settle();
    return { rt, clock, ...g };
  }

  it('reuses the cache within 60 s and refetches after, with days 1 and hours 24', async () => {
    const { rt, clock, state } = await runtime('3.6.0');
    await rt.recent();
    clock.t += 59_000;
    await rt.recent();
    assert.equal(state.urls.length, 1);
    assert.ok(state.urls[0]?.endsWith('/v1/stats?days=1&hours=24'));
    clock.t += 2_000;
    await rt.recent();
    assert.equal(state.urls.length, 2);
  });

  it('reports the press message without counts when the stats take over 1.5 s', async () => {
    const g = statsGateway('3.6.0');
    g.state.hold = new Promise(() => {});
    const f = fakeOrca();
    const waits: number[] = [];
    activateWith(f.orca, {
      fetch: g.fetch,
      env: {},
      launch: failLaunch,
      root: root(),
      after: (fn, ms) => {
        waits.push(ms);
        if (ms === 1500) fn();
        return () => {};
      },
    });
    await settle();
    const report = String(await f.commands.get(STATUS_COMMAND)?.(undefined));
    assert.ok(waits.includes(1500));
    assert.match(report, /^Gateway ok · v3\.6\.0\n/);
    assert.doesNotMatch(report, /decisions/);
  });

  it('shares one call between concurrent requests', async () => {
    const { rt, state } = await runtime('3.6.0');
    state.hold = new Promise((r) => setTimeout(r, 20));
    const [a, b] = await Promise.all([rt.recent(), rt.recent()]);
    assert.equal(state.urls.length, 1);
    assert.equal(a, b);
  });

  it('forces a refetch only 5 s after the previous call', async () => {
    const { rt, clock, state } = await runtime('3.6.0');
    await rt.recent();
    clock.t += 3_000;
    await rt.recent(true);
    assert.equal(state.urls.length, 1);
    clock.t += 3_000;
    await rt.recent(true);
    assert.equal(state.urls.length, 2);
  });

  it('serves the last value when the gateway is down, null with none', async () => {
    const { rt, clock, state } = await runtime('3.6.0');
    state.down = true;
    assert.equal(await rt.recent(), null);
    state.down = false;
    clock.t += 10_000;
    const first = await rt.recent();
    assert.equal(first?.stats.decisions, 4);
    state.down = true;
    clock.t += 70_000;
    assert.deepEqual(await rt.recent(), first);
  });

  it('treats an empty window as zero decisions, not a failure', async () => {
    const { rt, clock, state } = await runtime('3.6.0');
    state.rows = [];
    const empty = await rt.recent();
    assert.deepEqual(empty?.stats, { decisions: 0, enforced: 0, actions: {}, errors: 0, busy: 0 });
    assert.equal(empty?.window, 'last-24h');
    assert.equal(recentEmpty(empty ?? null), 'No decisions in the last 24 hours.');
    state.rows = [ROW];
    clock.t += 70_000;
    assert.equal((await rt.recent())?.stats.decisions, 4);
    state.rows = [];
    clock.t += 70_000;
    assert.equal((await rt.recent())?.stats.decisions, 0);
  });

  it('keeps the cached value when the stats call fails', async () => {
    const { rt, clock, state } = await runtime('3.6.0');
    const first = await rt.recent();
    state.down = true;
    clock.t += 70_000;
    assert.deepEqual(await rt.recent(), first);
  });

  it('does not cache a result while the gateway version is unknown', async () => {
    const { rt, clock, state } = await runtime(undefined);
    await rt.recent();
    clock.t += 10_000;
    await rt.recent();
    assert.equal(state.urls.length, 2);
  });

  it('does not pin since-yesterday before the first health result', async () => {
    const clock = { t: 1_000_000 };
    const g = statsGateway('3.6.0');
    const slow: typeof fetch = async (url, init) => {
      const path = url instanceof Request ? url.url : url.toString();
      if (path.endsWith('/health') && g.state.urls.length === 0) throw new Error('ECONNREFUSED');
      return g.fetch(url, init);
    };
    const rt = activateWith(fakeOrca().orca, {
      fetch: slow,
      env: {},
      launch: failLaunch,
      root: root(),
      now: () => clock.t,
    });
    await settle();
    const first = await rt.recent();
    assert.equal(first?.window, 'last-24h');
    clock.t += 10_000;
    assert.equal((await rt.recent())?.window, 'last-24h');
  });

  it('does not ask for stats on the poll tick while the mode is off', async () => {
    const g = statsGateway('3.6.0');
    const f = fakeOrca();
    f.settings['mode'] = 'off';
    const rt = activateWith(f.orca, {
      fetch: g.fetch,
      env: {},
      launch: failLaunch,
      root: root(),
    });
    await settle();
    for (let i = 0; i < 5; i++) await rt.poll();
    assert.equal(g.state.urls.length, 0);
  });

  it('names the window by the gateway version', async () => {
    const seen: (string | undefined)[] = [];
    for (const v of ['3.5.0', '3.6.0', '3.10.0', undefined]) {
      const { rt } = await runtime(v);
      seen.push((await rt.recent())?.window);
      deactivate();
    }
    assert.deepEqual(seen, ['since-yesterday', 'last-24h', 'last-24h', 'since-yesterday']);
  });
});

function enginesGateway(reads: string[], posts: string[] = []): typeof fetch {
  return async (url, init) => {
    const path = url instanceof Request ? url.url : String(url);
    if (
      init?.method === 'POST' &&
      /\/v1\/(engine(\/mode|\/lifecycle)?|models\/(download|remove)|benchmark(\/cancel)?|policies\/[\w-]+\/selection|routing\/presets)$/.test(
        path,
      )
    ) {
      posts.push(`${path.split('/v1')[1]} ${typeof init.body === 'string' ? init.body : ''}`);
      return new Response('{}');
    }
    if (path.endsWith('/v1/benchmark')) {
      return new Response(
        JSON.stringify({ state: 'running', total: 2, completed: 1, current: { model: 'm' } }),
      );
    }
    if (path.endsWith('/v1/config')) {
      reads.push(new Headers(init?.headers).get('x-local-decider-control') ?? '');
      return new Response(
        JSON.stringify({
          config: {
            routing: {
              presets: {
                orca: {
                  fast: { model: 'claude/haiku', models: ['codex/gpt-6.1'], thinking: 'low' },
                  many: { model: 'claude/a', models: ['claude/b'] },
                },
                paseo: { other: { model: 'x/y' } },
              },
            },
          },
        }),
      );
    }
    if (path.endsWith('/v1/engines')) {
      reads.push(new Headers(init?.headers).get('x-local-decider-control') ?? '');
      return new Response(
        JSON.stringify({
          models: [
            { engine: 'e', id: 'm', label: 'M', installed: true, fits: true },
            { engine: 'e', id: 'big', label: 'Big', installed: true, fits: false },
            { engine: 'e', id: 'new', label: 'New', installed: false, fits: true },
          ],
          active: { engine: 'e', model: 'm', label: 'M' },
          switchable: true,
        }),
      );
    }
    return answering()(url);
  };
}

describe('worker presets', () => {
  it('keeps only presets.orca', async () => {
    const reads: string[] = [];
    const rt = activateWith(fakeOrca().orca, {
      fetch: enginesGateway(reads),
      root: root(),
      launch: failLaunch,
      env: { LOCAL_DECIDER_CONFIG_DIR: withToken() },
    });
    await settle();
    const view = await rt.presets();
    assert.deepEqual(view, {
      presets: [
        {
          preset: 'fast',
          claude: 'claude/haiku',
          codex: 'codex/gpt-6.1',
          thinking: 'low',
          editable: true,
        },
        { preset: 'many', claude: 'claude/a', editable: false },
      ],
    });
  });

  it('presets answers unavailable without control', async () => {
    const reads: string[] = [];
    const rt = activateWith(fakeOrca().orca, {
      fetch: enginesGateway(reads),
      root: root(),
      launch: failLaunch,
      env: { LOCAL_DECIDER_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'orca-plugin-none-')) },
    });
    await settle();
    assert.ok('unavailable' in (await rt.presets()));
    assert.equal(reads.length, 0);
  });
});

describe('worker models', () => {
  it('models cached for 10 s, force refetches', async () => {
    const clock = { t: 1_000_000 };
    const reads: string[] = [];
    const rt = activateWith(fakeOrca().orca, {
      fetch: enginesGateway(reads),
      root: root(),
      launch: failLaunch,
      now: () => clock.t,
      env: { LOCAL_DECIDER_CONFIG_DIR: withToken() },
    });
    await settle();
    reads.length = 0; // the start-up check also asked for the CLI
    const first = await rt.models();
    assert.deepEqual('models' in first ? first.models.map((m) => m.id) : [], ['m', 'big', 'new']);
    clock.t += 9_000;
    await rt.models();
    assert.equal(reads.length, 1);
    await rt.models(true);
    assert.equal(reads.length, 2);
    clock.t += 11_000;
    await rt.models();
    assert.equal(reads.length, 3);
  });

  it('models answers unavailable without control, and asks the gateway nothing', async () => {
    const reads: string[] = [];
    const rt = activateWith(fakeOrca().orca, {
      fetch: enginesGateway(reads),
      root: root(),
      launch: failLaunch,
      env: { LOCAL_DECIDER_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'orca-plugin-none-')) },
    });
    await settle();
    const view = await rt.models();
    assert.ok('unavailable' in view && /control token/.test(view.unavailable));
    assert.equal(reads.length, 0);
  });
});

async function startedRuntime(posts: string[]): Promise<ReturnType<typeof activateWith>> {
  const rt = activateWith(fakeOrca().orca, {
    fetch: enginesGateway([], posts),
    root: root(),
    launch: failLaunch,
    env: { LOCAL_DECIDER_CONFIG_DIR: withToken() },
  });
  await settle();
  return rt;
}

describe('worker default model', () => {
  it('refuses a model missing from the catalog', async () => {
    const posts: string[] = [];
    const rt = await startedRuntime(posts);
    const result = await rt.applyDefaultModel({ engine: 'e', model: 'nope' });
    assert.equal(result.ok, false);
    assert.deepEqual((await rt.applyDefaultModel({ engine: 'e', model: 'big' })).ok, false);
    assert.equal(posts.length, 0);
  });

  it('refuses a device the engine lacks', async () => {
    const posts: string[] = [];
    const rt = await startedRuntime(posts);
    const result = await rt.applyDefaultModel({ engine: 'e', model: 'm', device: 'tpu' });
    assert.equal(result.ok, false);
    assert.equal(posts.length, 0);
  });

  it('sets the default model and automatic selection', async () => {
    const posts: string[] = [];
    const rt = await startedRuntime(posts);
    assert.deepEqual(await rt.applyDefaultModel({ engine: 'e', model: 'm' }), {
      ok: true,
      message: 'The default model is now M for every client of this gateway.',
    });
    const auto = await rt.applyDefaultModel({ auto: true });
    assert.equal(auto.ok, true);
    assert.deepEqual(posts, ['/engine {"engine":"e","model":"m"}', '/engine/mode {"mode":"auto"}']);
  });
});

describe('worker engine upgrade', () => {
  it('posts the upgrade with the control token and reports started or current', async () => {
    const posts: string[] = [];
    let reply = { status: 'started' };
    const f: typeof fetch = async (url, init) => {
      const path = url instanceof Request ? url.url : String(url);
      if (init?.method === 'POST' && path.endsWith('/v1/engine/upgrade')) {
        const control = new Headers(init.headers).get('x-local-decider-control') ?? '';
        posts.push(
          `${control === '' ? 'no-token' : 'token'} ${typeof init.body === 'string' ? init.body : ''}`,
        );
        return new Response(JSON.stringify(reply), {
          status: reply.status === 'current' ? 200 : 202,
        });
      }
      return new Response(JSON.stringify({ status: 'ok' }));
    };
    const rt = activateWith(fakeOrca().orca, {
      fetch: f,
      root: root(),
      launch: failLaunch,
      env: { LOCAL_DECIDER_CONFIG_DIR: withToken() },
    });
    await settle();
    const started = await rt.loadEngine({ action: 'upgrade' });
    assert.equal(started.ok, true);
    assert.match(started.message, /upgrade started/);
    reply = { status: 'current' };
    assert.deepEqual(await rt.loadEngine({ action: 'upgrade' }), {
      ok: true,
      message: 'the engine is already current',
    });
    assert.deepEqual(posts, ['token {}', 'token {}']);
  });
});

/** A gateway answering /v1/engine/fix and /v1/doctor; records each control call. */
function fixing(calls: string[], doctor: { status: number; body: unknown }): typeof fetch {
  return async (url, init) => {
    const path = new URL(url instanceof Request ? url.url : String(url)).pathname;
    const control = new Headers(init?.headers).get('x-local-decider-control') ?? '';
    const body = typeof init?.body === 'string' ? init.body : '';
    if (path === '/v1/engine/fix') {
      calls.push(`${control === '' ? 'no-token' : 'token'} fix ${body}`);
      return body.includes('restart-engine')
        ? new Response(JSON.stringify({ message: 'engine restarting' }))
        : new Response(JSON.stringify({ error: 'set-device:mps is not offered now' }), {
            status: 409,
          });
    }
    if (path === '/v1/doctor') {
      calls.push(`${control === '' ? 'no-token' : 'token'} doctor`);
      return new Response(JSON.stringify(doctor.body), { status: doctor.status });
    }
    return new Response(JSON.stringify({ status: 'ok' }));
  };
}

describe('worker engine fixes and diagnostics', () => {
  it('posts {action} with the control token and surfaces a 409', async () => {
    const calls: string[] = [];
    const rt = activateWith(fakeOrca().orca, {
      fetch: fixing(calls, { status: 404, body: {} }),
      root: root(),
      launch: failLaunch,
      env: { LOCAL_DECIDER_CONFIG_DIR: withToken() },
    });
    await settle();
    assert.deepEqual(await rt.loadEngine({ action: 'fix', id: 'restart-engine' }), {
      ok: true,
      message: 'engine restarting',
    });
    assert.deepEqual(await rt.loadEngine({ action: 'fix', id: 'set-device:mps' }), {
      ok: false,
      message: 'set-device:mps is not offered now',
    });
    assert.deepEqual(calls, [
      'token fix {"action":"restart-engine"}',
      'token fix {"action":"set-device:mps"}',
    ]);
  });

  it('runs diagnostics from the command, and names the CLI on an older gateway', async () => {
    const calls: string[] = [];
    const report = {
      findings: [{ level: 'error', message: 'engine exited', fix: 'remove --x' }],
      log: ['line 1'],
      actions: [{ id: 'restart-engine', label: 'Restart engine' }],
    };
    const f = fakeOrca();
    activateWith(f.orca, {
      fetch: fixing(calls, { status: 200, body: report }),
      root: root(),
      launch: failLaunch,
      env: { LOCAL_DECIDER_CONFIG_DIR: withToken() },
    });
    await settle();
    const text = String(await f.commands.get(DOCTOR_COMMAND)?.({}));
    assert.match(text, /^local-decider diagnostics\nerror: engine exited\n {2}Fix: remove --x\n/);
    assert.match(text, /Restart engine/);
    assert.match(text, /Engine log \(last 1 lines\):\n {2}line 1$/);
    assert.deepEqual(calls, ['token doctor']);
    deactivate();

    const old = fakeOrca();
    const rt = activateWith(old.orca, {
      fetch: fixing([], { status: 404, body: { error: 'not found' } }),
      root: root(),
      launch: failLaunch,
      env: { LOCAL_DECIDER_CONFIG_DIR: withToken() },
    });
    await settle();
    assert.deepEqual(await rt.doctor(), {
      unavailable:
        'This gateway version has no diagnostics; run `local-decider doctor` in a terminal',
    });
  });

  it('says why without the control token', async () => {
    const calls: string[] = [];
    const rt = activateWith(fakeOrca().orca, {
      fetch: fixing(calls, { status: 200, body: { findings: [], log: [], actions: [] } }),
      root: root(),
      launch: failLaunch,
      env: { LOCAL_DECIDER_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'orca-plugin-cfg-')) },
    });
    await settle();
    assert.deepEqual(await rt.doctor(), { unavailable: 'needs the local control token' });
    assert.equal((await rt.loadEngine({ action: 'fix', id: 'restart-engine' })).ok, false);
    assert.deepEqual(calls, []);
  });
});

describe('worker model files', () => {
  it('refuses to remove the active model', async () => {
    const posts: string[] = [];
    const rt = await startedRuntime(posts);
    const active = await rt.applyModelFile({ action: 'remove', engine: 'e', model: 'm' });
    assert.equal(active.ok, false);
    assert.equal(
      (await rt.applyModelFile({ action: 'remove', engine: 'e', model: 'new' })).ok,
      false,
    );
    assert.equal(
      (await rt.applyModelFile({ action: 'download', engine: 'e', model: 'm' })).ok,
      false,
    );
    assert.equal(
      (await rt.applyModelFile({ action: 'download', engine: 'e', model: 'x' })).ok,
      false,
    );
    assert.equal(posts.length, 0);
  });

  it('downloads a missing model and removes an idle one', async () => {
    const posts: string[] = [];
    const rt = await startedRuntime(posts);
    assert.deepEqual(await rt.applyModelFile({ action: 'download', engine: 'e', model: 'new' }), {
      ok: true,
      message: 'Downloading New…',
    });
    assert.deepEqual(await rt.applyModelFile({ action: 'remove', engine: 'e', model: 'big' }), {
      ok: true,
      message: 'Removed Big.',
    });
    assert.deepEqual(posts, [
      '/models/download {"engine":"e","model":"new"}',
      '/models/remove {"engine":"e","model":"big"}',
    ]);
  });
});

describe('worker benchmark', () => {
  it('start posts scope installed', async () => {
    const posts: string[] = [];
    const rt = await startedRuntime(posts);
    assert.deepEqual(await rt.applyBenchmarkRun({ action: 'start' }), {
      ok: true,
      message: 'Benchmark started.',
    });
    assert.equal((await rt.applyBenchmarkRun({ action: 'cancel' })).ok, true);
    assert.deepEqual(posts, [
      '/benchmark {"scope":"installed","client":"api"}',
      '/benchmark/cancel {}',
    ]);
    const view = await rt.benchmark();
    assert.ok(!('unavailable' in view));
    assert.equal(view.state, 'running');
    assert.equal(view.current, 'm');
  });
});

describe('worker lifecycle', () => {
  it('keeps the model loaded with eager and unloads lazily after minutes', async () => {
    const posts: string[] = [];
    const rt = await startedRuntime(posts);
    assert.equal((await rt.applyLifecycle({ minutes: null })).ok, true);
    assert.equal((await rt.applyLifecycle({ minutes: 30 })).ok, true);
    assert.deepEqual(posts, [
      '/engine/lifecycle {"lifecycle":"eager","idleUnloadMinutes":15}',
      '/engine/lifecycle {"lifecycle":"lazy","idleUnloadMinutes":30}',
    ]);
  });
});

describe('worker policy model', () => {
  it('clear sends {clear:true}', async () => {
    const posts: string[] = [];
    const rt = await startedRuntime(posts);
    assert.equal((await rt.applyPolicyModel({ policy: 'routing', model: null })).ok, true);
    assert.deepEqual(posts, ['/policies/routing/selection {"clear":true}']);
  });

  it('sends an installed model that fits and refuses the rest', async () => {
    const posts: string[] = [];
    const rt = await startedRuntime(posts);
    assert.equal(
      (
        await rt.applyPolicyModel({
          policy: 'routing',
          model: { engine: 'e', model: 'm' },
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await rt.applyPolicyModel({
          policy: 'routing',
          model: { engine: 'e', model: 'big' },
        })
      ).ok,
      false,
    );
    assert.equal(
      (
        await rt.applyPolicyModel({
          policy: 'routing',
          model: { engine: 'e', model: 'nope' },
        })
      ).ok,
      false,
    );
    assert.deepEqual(posts, ['/policies/routing/selection {"engine":"e","model":"m"}']);
  });
});

describe('worker preset', () => {
  it('removing sends no model', async () => {
    const posts: string[] = [];
    const rt = await startedRuntime(posts);
    const result = await rt.applyPreset({ preset: 'fast', claude: '', codex: '', thinking: '' });
    assert.equal(result.ok, true);
    assert.deepEqual(posts, ['/routing/presets {"harness":"orca","preset":"fast"}']);
  });

  it('saves both models and the effort', async () => {
    const posts: string[] = [];
    const rt = await startedRuntime(posts);
    const result = await rt.applyPreset({
      preset: 'fast',
      claude: 'claude/sonnet',
      codex: 'codex/gpt-6.1',
      thinking: 'high',
    });
    assert.equal(result.ok, true);
    assert.deepEqual(posts, [
      '/routing/presets {"harness":"orca","preset":"fast","model":"claude/sonnet","models":["codex/gpt-6.1"],"thinking":"high"}',
    ]);
  });

  it('refuses a bad model, an unknown preset and one with extra models', async () => {
    const posts: string[] = [];
    const rt = await startedRuntime(posts);
    const base = { preset: 'fast', claude: '', codex: '', thinking: '' };
    const bad = await rt.applyPreset({ ...base, claude: 'gpt-5' });
    assert.deepEqual(bad, {
      ok: false,
      message: 'Write the model as claude/<model> or codex/<model>.',
    });
    assert.equal((await rt.applyPreset({ ...base, preset: 'nope' })).ok, false);
    assert.equal((await rt.applyPreset({ ...base, preset: 'many' })).ok, false);
    assert.equal(posts.length, 0);
  });
});
