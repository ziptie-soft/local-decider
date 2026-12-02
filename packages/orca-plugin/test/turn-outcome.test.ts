import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MAX_TRACKED } from '../src/bounded.ts';
import type { DecideReply, Decision } from '../src/gateway.ts';
import type { AgentStatusEvent } from '../src/orca-types.ts';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings.ts';
import {
  COOLDOWN_MS,
  createTurnWatcher,
  TURN_POLICY,
  TURN_SHARE_DELAY_MS,
} from '../src/turn-outcome.ts';
import { decision, fakeGateway } from './fixtures.ts';

const SECRET_LINE = 'Shall I delete the production database? (y/n)';

function notify(over: Partial<Decision> = {}): Decision {
  return decision({
    action: 'notify',
    answers: { outcome: { answer: 'needs_input', confidence: 0.9 } },
    ...over,
  });
}

function status(over: Partial<AgentStatusEvent> = {}): AgentStatusEvent {
  return {
    workspaceId: 'repo-1::/home/u/proj',
    paneKey: 'tab-1:1',
    terminalId: 'term-1',
    title: 'Fix the build',
    state: 'working',
    receivedAt: 1,
    ...over,
  };
}

interface Rig {
  readonly onStatus: (event: AgentStatusEvent) => void;
  readonly gw: ReturnType<typeof fakeGateway>;
  readonly calls: { method: string; params: unknown }[];
  readonly notes: string[];
  readonly clock: { now: number };
  /** Waits `delay` was asked for; with `manual`, the pending ones resolve on `release()`. */
  readonly waits: number[];
  readonly release: () => void;
}

function rig(
  reply: DecideReply,
  settings: Partial<Settings> = {},
  lines: string[] | Error | (() => string[]) = ['building…', SECRET_LINE],
  manual = false,
): Rig {
  const waits: number[] = [];
  const pending: (() => void)[] = [];
  const gw = fakeGateway(reply);
  const calls: { method: string; params: unknown }[] = [];
  const notes: string[] = [];
  const clock = { now: 1000 };
  const watcher = createTurnWatcher({
    settings: () => ({ ...DEFAULT_SETTINGS, ...settings }),
    gateway: () => gw,
    cwdFor: async (id) => (id === null ? undefined : '/home/u/proj'),
    call: async (method, params) => {
      calls.push({ method, params });
      if (method === 'terminal.read') {
        if (lines instanceof Error) throw lines;
        return { lines: typeof lines === 'function' ? lines() : lines, truncated: false };
      }
      return { delivered: true };
    },
    now: () => clock.now,
    delay: (ms) => {
      waits.push(ms);
      if (!manual) return Promise.resolve();
      return new Promise<void>((resolve) => pending.push(resolve));
    },
    onOutcome: (n) => notes.push(n),
  });
  return {
    onStatus: (e) => watcher.onStatus(e),
    gw,
    calls,
    notes,
    clock,
    waits,
    release: () => pending.splice(0).forEach((resolve) => resolve()),
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r));
}

async function ends(r: Rig, over: Partial<AgentStatusEvent> = {}): Promise<void> {
  r.onStatus(status());
  r.onStatus(status({ state: 'done', ...over }));
  await settle();
}

const shown = (r: Rig): { method: string; params: unknown }[] =>
  r.calls.filter((c) => c.method === 'notifications.show');

describe('turn sharing', () => {
  it('waits TURN_SHARE_DELAY_MS before reading the terminal and deciding', async () => {
    const r = rig(notify(), {}, undefined, true);
    r.onStatus(status());
    r.onStatus(status({ state: 'done' }));
    await settle();
    assert.deepEqual(r.waits, [TURN_SHARE_DELAY_MS]);
    assert.equal(TURN_SHARE_DELAY_MS, 1500);
    assert.equal(r.calls.length, 0);
    assert.equal(r.gw.calls.length, 0);
    r.release();
    await settle();
    assert.equal(r.gw.calls.length, 1);
  });

  it('skips the decision when the agent is working again after the wait', async () => {
    const r = rig(notify(), {}, undefined, true);
    r.onStatus(status());
    r.onStatus(status({ state: 'done' }));
    await settle();
    r.onStatus(status());
    r.release();
    await settle();
    assert.equal(r.calls.length, 0);
    assert.equal(r.gw.calls.length, 0);
  });

  it('sends no turn without a pane key', async () => {
    const r = rig(notify());
    const { paneKey: _p, ...noPane } = status();
    r.onStatus(noPane);
    r.onStatus({ ...noPane, state: 'done' });
    await settle();
    assert.equal(r.gw.calls.length, 1);
    assert.equal(r.gw.calls[0]?.body.turn, undefined);
  });
});

describe('turn watcher', () => {
  it('sends one decision with the expected body when a turn ends', async () => {
    const r = rig(notify());
    await ends(r);
    assert.equal(r.gw.calls.length, 1);
    const call = r.gw.calls[0];
    assert.equal(call?.policy, TURN_POLICY);
    assert.equal(call?.timeoutMs, 10_000);
    assert.deepEqual(call?.body, {
      harness: 'orca',
      sessionId: 'term-1',
      input: { history: `building…\n${SECRET_LINE}`, lastMessage: `building…\n${SECRET_LINE}` },
      workspace: { cwd: '/home/u/proj' },
      turn: { key: 'orca-pane-6987a33e4fdcad9e13926abebbb92493b27e9939' },
    });
    assert.deepEqual(r.calls[0], {
      method: 'terminal.read',
      params: { terminalId: 'term-1', maxLines: 200 },
    });
  });

  it('also acts on working → waiting, and caps history and lastMessage', async () => {
    const many = Array.from({ length: 200 }, (_, i) => `line ${String(i)} ${'x'.repeat(100)}`);
    const r = rig(notify(), {}, many);
    await ends(r, { state: 'waiting' });
    const input = r.gw.calls[0]?.body.input;
    const history = String(input?.['history']);
    const last = String(input?.['lastMessage']);
    assert.ok(history.length <= 12_000);
    assert.ok(last.length <= 3000);
    assert.match(last, /line 199 /);
    assert.doesNotMatch(last, /line 100 /);
    assert.match(history, /line 199 /);
  });

  it('strips escape sequences from the terminal text', async () => {
    const r = rig(notify(), {}, ['\u001b[31mred\u001b[0m text', '\u001b]0;title\u0007ok']);
    await ends(r);
    const input = r.gw.calls[0]?.body.input;
    assert.equal(input?.['history'], 'red text\nok');
  });

  it('sends nothing for a repeated done, or one that did not follow working', async () => {
    const r = rig(notify());
    r.onStatus(status({ state: 'done' }));
    r.onStatus(status({ state: 'working' }));
    r.onStatus(status({ state: 'done' }));
    r.onStatus(status({ state: 'done' }));
    await settle();
    assert.equal(r.gw.calls.length, 1);
  });

  it('keeps the state per pane', async () => {
    const r = rig(notify());
    r.onStatus(status({ paneKey: 'a', terminalId: 't-a' }));
    r.onStatus(status({ paneKey: 'b', terminalId: 't-b', state: 'done' }));
    await settle();
    assert.equal(r.gw.calls.length, 0);
  });

  it('forgets the oldest pane once MAX_TRACKED panes are tracked', async () => {
    const r = rig(notify());
    r.onStatus(status({ paneKey: 'p-first', terminalId: 't-first' }));
    for (let i = 0; i < MAX_TRACKED; i += 1) {
      r.onStatus(status({ paneKey: `p${String(i)}`, terminalId: `t${String(i)}` }));
    }
    r.onStatus(status({ paneKey: 'p-first', terminalId: 't-first', state: 'done' }));
    await settle();
    assert.equal(r.gw.calls.length, 0);
  });

  it('sends nothing when the person stopped the agent', async () => {
    for (const outcome of ['cancellation', 'superseded', 'interruption']) {
      const r = rig(notify());
      await ends(r, { mainAgent: { outcome } });
      assert.equal(r.gw.calls.length, 0, outcome);
    }
    const r = rig(notify());
    await ends(r, { mainAgent: { outcome: 'success' } });
    assert.equal(r.gw.calls.length, 1);
  });

  it('notifies once for an enforced notify in act, with no terminal text', async () => {
    const r = rig(notify());
    await ends(r);
    const [call, ...rest] = shown(r);
    assert.equal(rest.length, 0);
    const params = call?.params as { title: string; body: string };
    assert.equal(params.title, 'local-decider: Fix the build needs input');
    assert.equal(params.body, 'The agent is waiting for your input.');
    assert.doesNotMatch(JSON.stringify(call), /production database/);
    assert.deepEqual(r.notes, ['turn-outcome needs_input (notified)']);
  });

  it('uses the decision reason, cut to 200 characters, and "agent" without a title', async () => {
    const withReason = { ...notify(), reason: `Asks\nfor approval ${'y'.repeat(400)}` };
    const r = rig(withReason);
    const { title: _title, ...untitled } = status();
    r.onStatus(untitled);
    r.onStatus({ ...untitled, state: 'done' });
    await settle();
    const params = shown(r)[0]?.params as { title: string; body: string };
    assert.equal(params.title, 'local-decider: agent needs input');
    assert.ok(params.body.length <= 200);
    assert.ok(!params.body.includes('\n'));
  });

  it('shows nothing in shadow, in log, or when not enforced', async () => {
    for (const reply of [
      notify({ mode: 'shadow', enforced: false }),
      notify({ action: 'log' }),
      notify({ enforced: false }),
    ]) {
      const r = rig(reply);
      await ends(r);
      assert.equal(r.gw.calls.length, 1);
      assert.equal(shown(r).length, 0);
      assert.match(r.notes[0] ?? '', /^turn-outcome needs_input \(/);
      assert.doesNotMatch(r.notes[0] ?? '', /notified/);
    }
  });

  it('does nothing when the setting or the plugin mode is off', async () => {
    for (const settings of [{ turnOutcome: 'off' as const }, { mode: 'off' as const }]) {
      const r = rig(notify(), settings);
      await ends(r);
      assert.equal(r.calls.length, 0);
      assert.equal(r.gw.calls.length, 0);
    }
  });

  it('decides at most once per terminal in the cooldown', async () => {
    const r = rig(notify());
    await ends(r);
    r.clock.now += COOLDOWN_MS - 1;
    await ends(r);
    assert.equal(r.gw.calls.length, 1);
    r.onStatus(status({ paneKey: 'other', terminalId: 'term-2' }));
    r.onStatus(status({ paneKey: 'other', terminalId: 'term-2', state: 'done' }));
    await settle();
    assert.equal(r.gw.calls.length, 2);
    r.clock.now += 2;
    await ends(r);
    assert.equal(r.gw.calls.length, 3);
  });

  it('does not spend the cooldown on a read that gave no text', async () => {
    let text = ['', ''];
    const r = rig(notify(), {}, () => text);
    await ends(r);
    assert.equal(r.gw.calls.length, 0);
    text = ['building…', 'done'];
    r.clock.now += 1;
    await ends(r);
    assert.equal(r.gw.calls.length, 1);
  });

  it('does not throw and sends nothing when terminal.read fails', async () => {
    const r = rig(notify(), {}, new Error('no such terminal'));
    await ends(r);
    assert.equal(r.gw.calls.length, 0);
    assert.equal(shown(r).length, 0);
  });

  it('survives a gateway that does not answer and a notification that fails', async () => {
    const r = rig(null);
    await ends(r);
    assert.equal(r.gw.calls.length, 1);
    assert.deepEqual(r.notes, []);
    assert.doesNotThrow(() => r.onStatus({}));
  });
});
