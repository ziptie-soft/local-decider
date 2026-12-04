import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import type { LaunchOptions, LaunchResult } from '../src/launcher/launch.ts';
import type { OrcaWorker } from '../src/orca-types.ts';
import { registerPanelApi, statsRow, type PanelRuntime } from '../src/panel-api.ts';
import { PANEL_CHANGED, PANEL_REQUESTS, type PanelState } from '../src/panel-protocol.ts';
import { activateWith, deactivate } from '../src/worker.ts';
import { decision } from './fixtures.ts';

const TOKEN = 'T'.repeat(43);

type Handler = (input: unknown, context: { signal: AbortSignal }) => unknown;

interface Fake {
  readonly orca: OrcaWorker;
  readonly handlers: Map<string, Handler>;
  readonly posts: { event: string; payload: unknown }[];
  failPosts(): void;
}

function fake(
  call: OrcaWorker['host']['call'] = async () => ({}),
  settings: Record<string, unknown> = {},
): Fake {
  const handlers = new Map<string, Handler>();
  const posts: { event: string; payload: unknown }[] = [];
  let failing = false;
  const none = { dispose: () => {} };
  const orca: OrcaWorker = {
    hooks: { on: () => none },
    commands: { register: () => none },
    settings: { get: async () => settings, onDidChange: () => none },
    host: { call },
    panels: {
      handle: (name, handler) => {
        handlers.set(name, handler);
        return none;
      },
      post: (event, payload) => {
        if (failing) throw new Error('post failed');
        posts.push({ event, payload });
      },
    },
    log: () => {},
  };
  return {
    orca,
    handlers,
    posts,
    failPosts: () => {
      failing = true;
    },
  };
}

function configDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-panel-'));
  writeFileSync(join(dir, 'control-token'), TOKEN);
  return dir;
}

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-panel-root-'));
  writeFileSync(join(dir, 'orca-plugin.json'), JSON.stringify({ version: '9.9.9' }));
  return dir;
}

const STATS_ROW = {
  policy: 'command-risk',
  decisions: 12,
  errors: 2,
  busy: 1,
  enforced: 5,
  actions: { deny: 3, log: 9 },
  latencyP50Ms: 120,
  latencyP95Ms: 480,
};

/** A gateway that records POSTs and serves health, policies and stats. */
function gateway(posts: string[], stats: unknown = [STATS_ROW]): typeof fetch {
  return async (url, init) => {
    const path = url instanceof Request ? url.url : url.toString();
    const { pathname } = new URL(path);
    if (init?.method === 'POST') {
      posts.push(pathname);
      return new Response('{}');
    }
    if (pathname === '/health') return new Response(JSON.stringify({ status: 'ok' }));
    if (pathname === '/v1/policies') {
      return new Response(
        JSON.stringify([
          {
            id: 'command-risk',
            mode: 'shadow',
            variant: 'command-risk',
            variants: ['command-risk', 'command-risk-binary'],
          },
          { id: 'command-risk-binary', mode: 'shadow', description: 'Two outcomes.' },
        ]),
      );
    }
    if (pathname === '/v1/stats') return new Response(JSON.stringify(stats));
    return new Response(JSON.stringify(decision()));
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
}

async function start(
  posts: string[] = [],
  stats?: unknown,
  call?: OrcaWorker['host']['call'],
): Promise<{ f: Fake; ask: (name: string, input?: unknown) => Promise<unknown> }> {
  const f = fake(call);
  activateWith(f.orca, {
    fetch: gateway(posts, stats),
    root: root(),
    env: { LOCAL_DECIDER_CONFIG_DIR: configDir() },
  });
  await settle();
  const ask = async (name: string, input?: unknown): Promise<unknown> => {
    const handler = f.handlers.get(name);
    assert.ok(handler, name);
    return handler(input, { signal: new AbortController().signal });
  };
  return { f, ask };
}

afterEach(() => deactivate());

describe('panel api', () => {
  it('registers every request', async () => {
    const { f } = await start();
    assert.deepEqual([...f.handlers.keys()].toSorted(), Object.values(PANEL_REQUESTS).toSorted());
  });

  it('ld.token re-reads the stored token and never returns or posts it', async () => {
    const SECRET = 'secret-bearer-0123456789';
    const store: { value: string | null } = { value: null };
    const call: OrcaWorker['host']['call'] = async (method) => {
      if (method === 'secrets.get') return { value: store.value };
      if (method === 'secrets.protection') return { status: 'os-keyring' };
      return {};
    };
    const { f, ask } = await start([], undefined, call);
    assert.deepEqual(((await ask(PANEL_REQUESTS.state)) as PanelState).token, {
      source: 'none',
      storage: 'os-keyring',
      sent: false,
    });
    store.value = SECRET;
    const after = (await ask(PANEL_REQUESTS.token)) as PanelState;
    assert.deepEqual(after.token, { source: 'secret', storage: 'os-keyring', sent: true });
    assert.equal(JSON.stringify(after).includes(SECRET), false);
    assert.equal(JSON.stringify(f.posts).includes(SECRET), false);
  });

  it('ld.token ignores a token sent as input', async () => {
    const OTHER = 'input-bearer-0123456789';
    const store: { value: string | null } = { value: null };
    const call: OrcaWorker['host']['call'] = async (method) => {
      if (method === 'secrets.get') return { value: store.value };
      if (method === 'secrets.protection') return { status: 'os-keyring' };
      return {};
    };
    const { f, ask } = await start([], undefined, call);
    assert.deepEqual(((await ask(PANEL_REQUESTS.token, { token: OTHER })) as PanelState).token, {
      source: 'none',
      storage: 'os-keyring',
      sent: false,
    });
    assert.equal(JSON.stringify(f.posts).includes(OTHER), false);
  });

  it('ld.state reports control ok and never contains the token', async () => {
    const { ask } = await start();
    const state = (await ask(PANEL_REQUESTS.state)) as PanelState;
    assert.equal(state.control, 'ok');
    assert.equal(state.gatewayMode, 'shadow');
    assert.equal(state.health, 'ok');
    assert.equal(JSON.stringify(state).includes(TOKEN), false);
  });

  it('ld.policy-mode sends the POST for a valid mode and nothing for a bad one', async () => {
    const posts: string[] = [];
    const { ask } = await start(posts);
    const invalid = { ok: false, message: 'invalid request' };
    const policy = 'command-risk';
    assert.deepEqual(await ask(PANEL_REQUESTS.policyMode, { policy, mode: 'bogus' }), invalid);
    assert.deepEqual(await ask(PANEL_REQUESTS.policyMode, { mode: 'act' }), invalid);
    assert.deepEqual(
      await ask(PANEL_REQUESTS.policyMode, { policy: 'engine', mode: 'act' }),
      invalid,
    );
    assert.deepEqual(posts, []);
    const good = (await ask(PANEL_REQUESTS.policyMode, { policy, mode: 'act' })) as {
      ok: boolean;
    };
    assert.equal(good.ok, true);
    assert.deepEqual(posts, ['/v1/policies/command-risk/mode']);
  });

  it('ld.policy-mode sets routing and turn-outcome and says so', async () => {
    const posts: string[] = [];
    const { ask } = await start(posts);
    const routing = await ask(PANEL_REQUESTS.policyMode, { policy: 'routing', mode: 'act' });
    assert.deepEqual(routing, {
      ok: true,
      message: 'routing is now act for every client of this gateway',
    });
    await ask(PANEL_REQUESTS.policyMode, { policy: 'turn-outcome', mode: 'shadow' });
    assert.deepEqual(posts, ['/v1/policies/routing/mode', '/v1/policies/turn-outcome/mode']);
  });

  it('variant not in list is refused before any request', async () => {
    const posts: string[] = [];
    const { ask } = await start(posts);
    const refused = await ask(PANEL_REQUESTS.variant, { policy: 'routing', variant: 'x-other' });
    assert.equal((refused as { ok: boolean }).ok, false);
    const unlisted = { policy: 'command-risk', variant: 'command-risk-other' };
    assert.equal(((await ask(PANEL_REQUESTS.variant, unlisted)) as { ok: boolean }).ok, false);
    assert.deepEqual(await ask(PANEL_REQUESTS.variant, { policy: 'engine', variant: 'a' }), {
      ok: false,
      message: 'invalid request',
    });
    assert.deepEqual(posts, []);
    const good = await ask(PANEL_REQUESTS.variant, {
      policy: 'command-risk',
      variant: 'command-risk-binary',
    });
    assert.deepEqual(good, {
      ok: true,
      message: 'command-risk now answers with command-risk-binary for every client',
    });
    assert.deepEqual(posts, ['/v1/policies/command-risk/variant']);
  });

  it('ld.state lists variants with their descriptions', async () => {
    const { ask } = await start();
    const state = (await ask(PANEL_REQUESTS.state)) as PanelState;
    const risk = state.decisions.find((d) => d.id === 'command-risk');
    assert.deepEqual(risk?.variants, [
      { id: 'command-risk', description: '' },
      { id: 'command-risk-binary', description: 'Two outcomes.' },
    ]);
    assert.equal(risk?.variant, 'command-risk');
  });

  it('ld.state lists the three decisions', async () => {
    const { ask } = await start();
    const state = (await ask(PANEL_REQUESTS.state)) as PanelState;
    assert.deepEqual(
      state.decisions.map((d) => d.id),
      ['command-risk', 'routing', 'turn-outcome'],
    );
  });

  it('ld.engine sends the unload POST and rejects a bad action', async () => {
    const posts: string[] = [];
    const { ask } = await start(posts);
    await ask(PANEL_REQUESTS.engine, { action: 'wipe' });
    assert.deepEqual(posts, []);
    await ask(PANEL_REQUESTS.engine, { action: 'unload' });
    assert.deepEqual(posts, ['/v1/engine/unload']);
  });

  it('ld.stats maps each decision row, or null when it is missing', async () => {
    const { ask } = await start();
    assert.deepEqual(await ask(PANEL_REQUESTS.stats), {
      commandRisk: {
        decisions: 12,
        enforced: 5,
        actions: { deny: 3, log: 9 },
        errors: 2,
        busy: 1,
        p50Ms: 120,
        p95Ms: 480,
      },
      routing: null,
      turnOutcome: null,
    });
    deactivate();
    const routing = { policy: 'routing', decisions: 4, savings: { realized: { savedUsd: 0.5 } } };
    const other = await start([], [{ policy: 'turn-outcome', decisions: 1 }, routing]);
    assert.deepEqual(await other.ask(PANEL_REQUESTS.stats), {
      commandRisk: null,
      routing: { decisions: 4, enforced: 0, actions: {}, errors: 0, busy: 0, savedUsd: 0.5 },
      turnOutcome: { decisions: 1, enforced: 0, actions: {}, errors: 0, busy: 0 },
    });
  });

  it('a health poll posts ld.changed with the state', async () => {
    const { f, ask } = await start();
    f.posts.length = 0;
    await new Promise((r) => setTimeout(r, 300));
    f.posts.length = 0;
    await ask(PANEL_REQUESTS.refresh);
    const changed = f.posts.find((p) => p.event === PANEL_CHANGED);
    const payload = changed?.payload as PanelState;
    assert.equal(payload.health, 'ok');
  });
});

async function bursty(): Promise<{
  f: Fake;
  rt: ReturnType<typeof activateWith>;
  timers: (() => void)[];
  cancelled: number[];
  clock: { t: number };
}> {
  const f = fake();
  const timers: (() => void)[] = [];
  const cancelled: number[] = [];
  const clock = { t: 1_000_000 };
  const rt = activateWith(f.orca, {
    fetch: gateway([]),
    root: root(),
    env: { LOCAL_DECIDER_CONFIG_DIR: configDir() },
    now: () => clock.t,
    after: (fn) => {
      timers.push(fn);
      const id = timers.length;
      return () => {
        cancelled.push(id);
      };
    },
  });
  await settle();
  f.posts.length = 0;
  timers.length = 0;
  clock.t += 10_000;
  return { f, rt, timers, cancelled, clock };
}

describe('panel posts', () => {
  it('coalesces a burst and ends with the final state', async () => {
    const { f, rt, timers, clock } = await bursty();
    for (let i = 0; i < 500; i += 1) {
      rt.lastDecision = `call ${String(i)}`;
      rt.showStatus();
    }
    assert.equal(f.posts.length, 1);
    assert.equal(timers.length, 1);
    clock.t += 250;
    timers[0]?.();
    assert.equal(f.posts.length, 2);
    const last = f.posts.at(-1)?.payload as PanelState;
    assert.equal(last.lastDecision, 'call 499');
  });

  it('posts promptly after a quiet period, and survives a failing post', async () => {
    const { f, rt, clock } = await bursty();
    rt.showStatus();
    assert.equal(f.posts.length, 1);
    clock.t += 1000;
    f.failPosts();
    assert.doesNotThrow(() => rt.showStatus());
  });

  it('posts nothing after dispose', async () => {
    const { f, rt, timers, cancelled } = await bursty();
    rt.showStatus();
    rt.showStatus();
    assert.equal(timers.length, 1);
    f.posts.length = 0;
    deactivate();
    assert.deepEqual(cancelled, [1]);
    timers[0]?.();
    rt.showStatus();
    assert.equal(f.posts.length, 0);
  });
});

describe('ld.recent', () => {
  it('passes force to recent() and rejects bad input without calling it', async () => {
    const f = fake();
    const forces: boolean[] = [];
    registerPanelApi(f.orca, {
      recent: async (force: boolean) => {
        forces.push(force);
        return null;
      },
    } as unknown as PanelRuntime);
    const ask = async (input?: unknown): Promise<unknown> =>
      f.handlers.get(PANEL_REQUESTS.recent)?.(input, { signal: new AbortController().signal });
    await ask({});
    await ask({ force: true });
    assert.deepEqual(forces, [false, true]);
    assert.deepEqual(await ask({ force: 'x' }), { ok: false, message: 'invalid request' });
    assert.deepEqual(await ask({ a: 1 }), { ok: false, message: 'invalid request' });
    assert.deepEqual(forces, [false, true]);
  });
});

describe('statsRow', () => {
  it('picks the row of the policy asked for', () => {
    const rows = [{ policy: 'routing', decisions: 2 }];
    assert.equal(statsRow(rows), null);
    assert.equal(statsRow(rows, 'routing')?.decisions, 2);
  });

  it('ignores malformed rows', () => {
    assert.equal(statsRow(null), null);
    assert.equal(statsRow([1, null, { policy: 'command-risk' }]), null);
    assert.deepEqual(statsRow([{ policy: 'command-risk', decisions: 0, actions: 'x' }]), {
      decisions: 0,
      enforced: 0,
      actions: {},
      errors: 0,
      busy: 0,
    });
  });
});

async function young(settings: Record<string, unknown>): Promise<{
  seen: LaunchOptions[];
  ask: (input?: unknown) => Promise<unknown>;
  release: () => void;
}> {
  const f = fake(async () => ({}), settings);
  const seen: LaunchOptions[] = [];
  let release: (() => void) | undefined;
  const launch = async (o: LaunchOptions): Promise<LaunchResult> => {
    seen.push(o);
    if (o.allowYoungRelease === true) {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return { ok: false, status: 'too-new', message: 'young' };
  };
  activateWith(f.orca, {
    fetch: async () => new Response('{}', { status: 503 }),
    root: configDir(),
    env: {},
    launch,
  });
  await settle();
  const ask = async (input?: unknown): Promise<unknown> =>
    f.handlers.get(PANEL_REQUESTS.installYoung)?.(input, { signal: new AbortController().signal });
  return { seen, ask, release: () => release?.() };
}

describe('ld.install-young', () => {
  it('installs a young release only on request', async () => {
    const { seen, ask, release } = await young({ autoInstall: true });
    assert.ok(seen.length > 0);
    assert.ok(seen.every((o) => o.allowYoungRelease !== true));
    const before = seen.length;
    const answer = ask();
    await settle();
    release();
    await answer;
    assert.equal(seen.length, before + 1);
    assert.equal(seen.filter((o) => o.allowYoungRelease === true).length, 1);
  });

  it('refuses without Install the gateway or for a custom URL', async () => {
    const off = await young({});
    const offAnswer = (await off.ask()) as { ok: boolean; message: string };
    assert.equal(offAnswer.ok, false);
    assert.match(offAnswer.message, /Install the gateway/);
    const remote = await young({ autoInstall: true, gatewayUrl: 'http://gateway.lan:8765' });
    assert.equal(((await remote.ask()) as { ok: boolean }).ok, false);
    assert.ok(![...off.seen, ...remote.seen].some((o) => o.allowYoungRelease === true));
  });

  it('ignores a second request while one is running and rejects input', async () => {
    const { seen, ask, release } = await young({ autoInstall: true });
    const first = ask();
    await settle();
    const second = (await ask()) as { ok: boolean; message: string };
    assert.equal(second.ok, false);
    assert.equal(seen.filter((o) => o.allowYoungRelease === true).length, 1);
    assert.deepEqual(await ask({ x: 1 }), { ok: false, message: 'invalid request' });
    release();
    await first;
  });
});
