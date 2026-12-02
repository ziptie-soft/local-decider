import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { BREAKER_MS } from '../src/breaker.ts';
import type { DecideReply, PolicyMode } from '../src/gateway.ts';
import type { LaunchBeforeEvent } from '../src/orca-types.ts';
import { createRouter, ROUTE_BUDGET_MS, targetFor, type Router } from '../src/routing.ts';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings.ts';
import { decision, fakeGateway } from './fixtures.ts';

const COMMAND =
  "claude '--dangerously-skip-permissions' '--model' 'claude-opus-5-5' '--effort' 'medium' '--' 'Rename foo to bar'";

function launchEvent(over: Partial<LaunchBeforeEvent> = {}): LaunchBeforeEvent {
  return {
    agent: 'claude',
    workspaceId: 'repo-1::/home/u/proj',
    workspaceKind: 'worktree',
    terminalId: 'term-1',
    command: COMMAND,
    env: {},
    ...over,
  };
}

function routed(over: Record<string, unknown> = {}): DecideReply {
  return {
    ...decision({ action: 'route:fast' }),
    route: { preset: 'fast', model: 'claude/haiku', thinking: 'low' },
    ...over,
  };
}

interface Rig {
  readonly router: Router;
  readonly gw: ReturnType<typeof fakeGateway>;
  readonly notes: string[];
  readonly replies: DecideReply[];
}

function rig(
  reply: DecideReply,
  mode: PolicyMode | 'unknown' = 'act',
  settings: Partial<Settings> = {},
  now: () => number = () => 1000,
): Rig {
  const gw = fakeGateway(reply);
  const notes: string[] = [];
  const replies: DecideReply[] = [];
  const router = createRouter({
    settings: () => ({ ...DEFAULT_SETTINGS, ...settings }),
    gateway: () => gw,
    cwdFor: async (id) => (id === null ? undefined : '/home/u/proj'),
    routingMode: () => mode,
    now,
    onRoute: (n) => notes.push(n),
    onReply: (r) => replies.push(r),
  });
  return { router, gw, notes, replies };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
}

describe('routing in act mode', () => {
  it('sets the routed model and effort and leaves permission flags alone', async () => {
    const { router, gw, notes } = rig(routed());
    const out = await router.route(launchEvent());
    assert.equal(
      out,
      "claude '--dangerously-skip-permissions' '--model' 'haiku' '--effort' 'low' '--' 'Rename foo to bar'",
    );
    assert.equal(gw.calls[0]?.policy, 'routing');
    assert.deepEqual(gw.calls[0]?.body, {
      harness: 'orca',
      sessionId: 'term-1',
      input: { project: 'proj (/home/u/proj)', prompt: 'Rename foo to bar' },
      workspace: { cwd: '/home/u/proj' },
      models: { requested: 'claude/claude-opus-5-5' },
    });
    assert.ok((gw.calls[0]?.timeoutMs ?? 0) <= ROUTE_BUDGET_MS);
    assert.deepEqual(notes, ['route:fast → claude/haiku, effort low']);
  });

  it('keeps the effort when the preset sets no thinking', async () => {
    const out = await rig(
      routed({ route: { preset: 'fast', model: 'claude/haiku' } }),
    ).router.route(launchEvent());
    assert.match(out ?? '', /'--model' 'haiku' '--effort' 'medium'/);
  });

  it('launches unchanged when the decision is not enforced, failed or unmapped', async () => {
    for (const reply of [
      routed({ enforced: false }),
      routed({ mode: 'shadow' }),
      routed({ error: 'engine down' }),
      routed({ route: undefined }),
      decision({ action: 'abstain' }),
      null,
      { rejected: 400 },
    ]) {
      assert.equal(await rig(reply).router.route(launchEvent()), undefined);
    }
  });

  it('says when the policy chose no route', async () => {
    const { router, notes } = rig(decision({ action: 'abstain' }));
    assert.equal(await router.route(launchEvent()), undefined);
    assert.deepEqual(notes, ['abstain: no route chosen']);
  });

  it('skips a target for another agent, or one with no agent prefix', async () => {
    const codex = rig(routed({ route: { preset: 'fast', model: 'codex/gpt-6-luna' } }));
    assert.equal(await codex.router.route(launchEvent()), undefined);
    assert.deepEqual(codex.notes, ['route:fast: preset is for codex']);
    const bare = rig(routed({ route: { preset: 'fast', model: 'haiku' } }));
    assert.equal(await bare.router.route(launchEvent()), undefined);
    assert.match(bare.notes[0] ?? '', /names no agent \(use claude\/haiku\)/);
  });

  it('routes Claude and Codex launches from one preset', async () => {
    const route = {
      preset: 'fast',
      model: 'claude/haiku',
      models: ['codex/gpt-6.1-mini'],
      thinking: 'low',
    };
    const claude = await rig(routed({ route })).router.route(launchEvent());
    assert.match(claude ?? '', /'--model' 'haiku'/);
    const codex = await rig(routed({ route })).router.route(
      launchEvent({ agent: 'codex', command: "codex '--' 'Rename foo to bar'" }),
    );
    assert.match(codex ?? '', /gpt-6\.1-mini/);
  });

  it('names the agents a preset covers when none matches', async () => {
    const none = rig(
      routed({
        route: { preset: 'fast', model: 'codex/a', models: ['pi/b', 'codex/c'] },
      }),
    );
    assert.equal(await none.router.route(launchEvent()), undefined);
    assert.deepEqual(none.notes, ['route:fast: preset is for codex, pi']);
  });

  it('refuses a models entry that is not a plain id', async () => {
    const route = { preset: 'fast', model: 'codex/a', models: ["claude/x' ; rm -rf ~ '"] };
    assert.equal(await rig(routed({ route })).router.route(launchEvent()), undefined);
  });

  it('refuses a model or effort that is not a plain id', async () => {
    for (const route of [
      { model: "claude/x' ; rm -rf ~ '" },
      { model: 'claude/haiku', thinking: '$(id)' },
    ]) {
      assert.equal(await rig(routed({ route })).router.route(launchEvent()), undefined);
    }
  });

  it('does not call the gateway once the budget is spent', async () => {
    let t = 0;
    const { router, gw } = rig(routed(), 'act', {}, () => {
      t += ROUTE_BUDGET_MS;
      return t;
    });
    assert.equal(await router.route(launchEvent()), undefined);
    assert.equal(gw.calls.length, 0);
  });

  it('routes a Codex launch with its own flags', async () => {
    const reply = routed({
      route: { preset: 'deep', model: 'codex/gpt-6.1-sol', thinking: 'high' },
    });
    const out = await rig(reply).router.route(
      launchEvent({ agent: 'codex', command: "codex '-m' 'gpt-6.1-terra' 'Design the cache'" }),
    );
    assert.equal(
      out,
      "codex '-m' 'gpt-6.1-sol' '-c' 'model_reasoning_effort=high' 'Design the cache'",
    );
  });
});

describe('the act-mode breaker', () => {
  it('skips routing for BREAKER_MS after a route timed out, then asks again', async () => {
    const clock = { t: 1000 };
    const { router, gw, notes, replies } = rig(null, 'act', {}, () => clock.t);
    assert.equal(await router.route(launchEvent()), undefined);
    assert.equal(gw.calls.length, 1);
    assert.deepEqual(replies, [null]);
    clock.t += BREAKER_MS - 1;
    assert.equal(await router.route(launchEvent()), undefined);
    assert.equal(gw.calls.length, 1);
    assert.equal(replies.length, 1);
    assert.equal(notes.at(-1), 'skipped: the gateway failed a recent decision');
    clock.t += 2;
    assert.equal(await router.route(launchEvent()), undefined);
    assert.equal(gw.calls.length, 2);
  });

  it('opens on a refusal, and reports every act reply', async () => {
    const refused = rig({ rejected: 503 });
    await refused.router.route(launchEvent());
    await refused.router.route(launchEvent());
    assert.equal(refused.gw.calls.length, 1);
    assert.deepEqual(refused.replies, [{ rejected: 503 }]);
    const ok = rig(routed());
    await ok.router.route(launchEvent());
    await ok.router.route(launchEvent());
    assert.equal(ok.gw.calls.length, 2);
    assert.equal(ok.replies.length, 2);
  });

  it('does not slow shadow routing, which never trips it', async () => {
    const { router, gw, replies } = rig(null, 'shadow');
    await router.route(launchEvent());
    await router.route(launchEvent());
    await settle();
    assert.equal(gw.calls.length, 2);
    assert.deepEqual(replies, []);
  });
});

describe('routing outside act mode', () => {
  it('records in shadow without holding up the launch', async () => {
    const { router, gw, notes } = rig(routed({ mode: 'shadow', enforced: false }), 'shadow');
    assert.equal(await router.route(launchEvent()), undefined);
    await settle();
    assert.equal(gw.calls.length, 1);
    assert.ok((gw.calls[0]?.timeoutMs ?? 0) > ROUTE_BUDGET_MS);
    assert.deepEqual(notes, ['route:fast (shadow, not applied)']);
  });

  it('treats an unknown gateway mode as shadow', async () => {
    const { router, gw } = rig(routed(), 'unknown');
    assert.equal(await router.route(launchEvent()), undefined);
    await settle();
    assert.equal(gw.calls.length, 1);
  });

  it('sends nothing when routing is off, in the gateway or the settings', async () => {
    const off = rig(routed(), 'off');
    const setting = rig(routed(), 'act', { routing: 'off' });
    assert.equal(await off.router.route(launchEvent()), undefined);
    assert.equal(await setting.router.route(launchEvent()), undefined);
    await settle();
    assert.equal(off.gw.calls.length + setting.gw.calls.length, 0);
  });

  it('sends nothing when the plugin mode is off, even with routing on', async () => {
    for (const mode of ['act', 'shadow'] as const) {
      const { router, gw } = rig(routed(), mode, { mode: 'off', routing: 'on' });
      assert.equal(await router.route(launchEvent()), undefined);
      await settle();
      assert.equal(gw.calls.length, 0);
    }
  });

  it('sends nothing for an agent or command it cannot route', async () => {
    const { router, gw } = rig(routed());
    assert.equal(await router.route(launchEvent({ agent: 'gemini' })), undefined);
    assert.equal(await router.route(launchEvent({ command: 'claude "--" "x"' })), undefined);
    assert.equal(
      await router.route(launchEvent({ command: "claude '--model' 'haiku'" })),
      undefined,
    );
    assert.equal(gw.calls.length, 0);
  });

  it('never throws', async () => {
    const { router } = rig(routed());
    const broken = { ...launchEvent(), command: undefined } as unknown as LaunchBeforeEvent;
    assert.equal(await router.route(broken), undefined);
  });
});

describe('targetFor', () => {
  it('reads agent/model and thinking', () => {
    assert.deepEqual(targetFor({ model: 'claude/sonnet', thinking: 'medium' }, 'claude'), {
      model: 'sonnet',
      effort: 'medium',
    });
    assert.equal(typeof targetFor(undefined, 'claude'), 'string');
    assert.equal(typeof targetFor({ profile: 'x' }, 'claude'), 'string');
  });

  it('takes the first entry of model, models for the agent', () => {
    const route = { model: 'claude/haiku', models: ['codex/a', 'codex/b', 'claude/c'] };
    assert.deepEqual(targetFor(route, 'codex'), { model: 'a' });
    assert.deepEqual(targetFor(route, 'claude'), { model: 'haiku' });
    assert.deepEqual(targetFor({ models: ['codex/a'] }, 'codex'), { model: 'a' });
    assert.equal(targetFor(route, 'pi'), 'preset is for claude, codex');
    assert.equal(targetFor({ models: ['codex/a', 7] }, 'claude'), 'preset is for codex');
  });
});
