import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import type { LaunchOptions, LaunchResult } from '../src/launcher/launch.ts';
import type { OrcaWorker, ToolBeforeEvent, ToolBeforeResult } from '../src/orca-types.ts';
import {
  activateWith,
  deactivate,
  START_COMMAND,
  STATUS_COMMAND,
  STATUS_ITEM,
} from '../src/worker.ts';
import { decision, event } from './fixtures.ts';

type Hook = (e: ToolBeforeEvent) => ToolBeforeResult | Promise<ToolBeforeResult>;

interface FakeOrca {
  readonly orca: OrcaWorker;
  readonly hooks: Hook[];
  readonly commands: Map<string, (args: unknown) => unknown>;
  readonly calls: { method: string; params: unknown }[];
  readonly logs: string[];
}

function fakeOrca(settings: Record<string, unknown> = {}): FakeOrca {
  const hooks: Hook[] = [];
  const commands = new Map<string, (args: unknown) => unknown>();
  const calls: { method: string; params: unknown }[] = [];
  const logs: string[] = [];
  const orca: OrcaWorker = {
    hooks: {
      on: (_name, handler) => {
        hooks.push(handler);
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
      onDidChange: () => ({ dispose: () => {} }),
    },
    host: {
      call: async (method, params) => {
        calls.push({ method, params });
        return {};
      },
    },
    log: (m) => logs.push(m),
  };
  return { orca, hooks, commands, calls, logs };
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

function answering(): typeof fetch {
  return async (url) =>
    new Response(
      JSON.stringify(
        (url instanceof Request ? url.url : url.toString()).endsWith('/health')
          ? { status: 'ok' }
          : decision(),
      ),
    );
}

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

afterEach(() => deactivate());

describe('worker', () => {
  it('denies through the hook and shows the status', async () => {
    const f = fakeOrca();
    activateWith(f.orca, { fetch: answering(), root: root(), env: {} });
    await settle();
    const result = await f.hooks[0]?.(event());
    assert.match(result?.deny ?? '', /^local-decider command-risk: deny/);
    const update = f.calls.find((c) => c.method === 'statusBar.update');
    assert.deepEqual(update?.params, {
      id: STATUS_ITEM,
      text: 'ld: guard',
      tone: 'success',
      tooltip: 'local-decider: guarding Claude Code tool calls, gateway ok',
      visible: true,
    });
    const report = String(await f.commands.get(STATUS_COMMAND)?.(undefined));
    assert.match(report, /mode: guard/);
    assert.match(report, /last decision: deny/);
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
    assert.match(report, /last decision: rejected by the gateway \(HTTP 400\)/);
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
