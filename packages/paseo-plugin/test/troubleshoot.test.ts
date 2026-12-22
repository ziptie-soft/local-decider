import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createStatusHandler } from '../server/rpc.ts';
import { engineFix, runDoctor } from '../server/troubleshoot.ts';
import { createGateway, type Gateway } from '../shared/gateway.ts';
import { statusSchema } from '../shared/status.ts';
import {
  doctorLines,
  fixLine,
  logTail,
  NO_CONTROL,
  NO_DIAGNOSTICS,
  NO_PROBLEMS,
} from '../shared/troubleshoot.ts';
import { deps, fakeGateway, settings } from './fakes.ts';

const CONTROL = 'control-secret';

function answering(
  status: number,
  body: unknown,
): {
  gateway: Gateway | null;
  sent: { url: string; method: string; headers: Headers; body: unknown }[];
} {
  const sent: { url: string; method: string; headers: Headers; body: unknown }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({
      url,
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return new Response(JSON.stringify(body), { status });
  }) as typeof globalThis.fetch;
  return { gateway: createGateway({ fetch, controlToken: CONTROL }), sent };
}

describe('gateway client troubleshooting calls', () => {
  it('posts the fix id to /v1/engine/fix with the control token', async () => {
    const { gateway, sent } = answering(200, { message: 'Upgrading the engine.' });
    assert.equal(gateway?.control, true);
    assert.deepEqual(await gateway?.engineFix('upgrade-engine'), {
      ok: true,
      body: { message: 'Upgrading the engine.' },
    });
    assert.equal(new URL(sent[0]?.url ?? '').pathname, '/v1/engine/fix');
    assert.equal(sent[0]?.method, 'POST');
    assert.deepEqual(sent[0]?.body, { action: 'upgrade-engine' });
    assert.equal(sent[0]?.headers.get('x-local-decider-control'), CONTROL);
  });

  it('returns the gateway error of a fix it does not offer now', async () => {
    const { gateway } = answering(409, { error: 'upgrade-engine is not offered now' });
    assert.deepEqual(await gateway?.engineFix('upgrade-engine'), {
      ok: false,
      error: 'upgrade-engine is not offered now',
    });
  });

  it('reads /v1/doctor, and tells a 404 from other failures', async () => {
    const ok = answering(200, { findings: [], log: [], actions: [] });
    assert.deepEqual(await ok.gateway?.doctor(), {
      ok: true,
      body: { findings: [], log: [], actions: [] },
    });
    assert.equal(new URL(ok.sent[0]?.url ?? '').pathname, '/v1/doctor');
    assert.equal(ok.sent[0]?.headers.get('x-local-decider-control'), CONTROL);
    const old = answering(404, { error: 'not found' });
    assert.deepEqual(await old.gateway?.doctor(), {
      ok: false,
      notFound: true,
      error: 'not found',
    });
    const denied = answering(403, {});
    assert.deepEqual(await denied.gateway?.doctor(), {
      ok: false,
      notFound: false,
      error: 'HTTP 403',
    });
  });

  it('has no control without the control token', () => {
    assert.equal(createGateway({})?.control, false);
  });
});

describe('engineFix handler', () => {
  it('forwards an offered id and shows the gateway message', async () => {
    const gw = fakeGateway(() => null);
    gw.engineFix = async () => ({ ok: true, body: { message: 'Using mps; restarting.' } });
    const d = deps(settings(), gw);
    const res = await engineFix(d, 'set-device:mps');
    assert.deepEqual(res, { ok: true, error: null, message: 'Using mps; restarting.' });
    assert.deepEqual(fixLine(res), { tone: 'success', text: 'Using mps; restarting.' });
  });

  it('records the id it sends', async () => {
    const gw = fakeGateway(() => null);
    await engineFix(deps(settings(), gw), 'remove-extra-arg:--no-batch-tune');
    assert.deepEqual(gw.posts, [{ name: 'engineFix', input: 'remove-extra-arg:--no-batch-tune' }]);
  });

  it('refuses an id the gateway could never offer, without sending it', async () => {
    const gw = fakeGateway(() => null);
    for (const id of ['', 'Upgrade', '../x', 'set-device:mps;rm', 'a:b c', `x:${'a'.repeat(61)}`]) {
      const res = await engineFix(deps(settings(), gw), id);
      assert.equal(res.ok, false, id);
    }
    assert.deepEqual(gw.posts, []);
  });

  it('surfaces a 409 as the error', async () => {
    const gw = fakeGateway(() => null);
    gw.engineFix = async () => ({ ok: false, error: 'restart-engine is not offered now' });
    const res = await engineFix(deps(settings(), gw), 'restart-engine');
    assert.deepEqual(fixLine(res), { tone: 'error', text: 'restart-engine is not offered now' });
  });

  it('refuses without the control token', async () => {
    const gw = { ...fakeGateway(() => null), control: false };
    const res = await engineFix(deps(settings(), gw), 'upgrade-engine');
    assert.deepEqual(res, { ok: false, error: NO_CONTROL, message: null });
    assert.deepEqual(gw.posts, []);
  });
});

describe('runDoctor handler', () => {
  it('shows findings with their fixes, the log tail and the fixes', async () => {
    const gw = fakeGateway(() => null);
    gw.doctor = async () => ({
      ok: true,
      body: {
        findings: [
          { level: 'error', message: 'strands-decider rejected --no-batch-tune', fix: 'remove it' },
          { level: 'warn', message: 'strands-decider 0.3.1 is older than 0.5.0.' },
        ],
        log: Array.from({ length: 30 }, (_, i) => `line ${String(i)}`),
        actions: [
          { id: 'remove-extra-arg:--no-batch-tune', label: 'Remove --no-batch-tune' },
          { id: 'bad id', label: 'dropped' },
        ],
      },
    });
    const result = await runDoctor(deps(settings(), gw));
    assert.equal(result.ok, true);
    assert.deepEqual(doctorLines(result), [
      { tone: 'error', text: 'strands-decider rejected --no-batch-tune. Fix: remove it' },
      { tone: 'warning', text: 'strands-decider 0.3.1 is older than 0.5.0.' },
    ]);
    assert.deepEqual(result.actions, [
      { id: 'remove-extra-arg:--no-batch-tune', label: 'Remove --no-batch-tune' },
    ]);
    const tail = logTail(result.log)?.split('\n') ?? [];
    assert.equal(tail.length, 12);
    assert.equal(tail.at(-1), 'line 29');
  });

  it('says no problems were found when there are none', async () => {
    const result = await runDoctor(
      deps(
        settings(),
        fakeGateway(() => null),
      ),
    );
    assert.deepEqual(doctorLines(result), [{ tone: 'success', text: NO_PROBLEMS }]);
    assert.equal(logTail(result.log), null);
  });

  it('tells an older gateway without /v1/doctor to use the CLI', async () => {
    const gw = fakeGateway(() => null);
    gw.doctor = async () => ({ ok: false, notFound: true, error: 'HTTP 404' });
    const result = await runDoctor(deps(settings(), gw));
    assert.equal(result.unsupported, true);
    assert.deepEqual(doctorLines(result), [{ tone: 'info', text: NO_DIAGNOSTICS }]);
  });

  it('reports other failures as errors', async () => {
    const gw = fakeGateway(() => null);
    gw.doctor = async () => ({ ok: false, notFound: false, error: 'HTTP 500' });
    assert.deepEqual(doctorLines(await runDoctor(deps(settings(), gw))), [
      { tone: 'error', text: 'HTTP 500' },
    ]);
  });
});

describe('engine actions in status', () => {
  it('passes the offered fixes and control to the client', async () => {
    const gw = fakeGateway(() => null);
    gw.health = async () =>
      ({
        status: 'down',
        engineState: 'failed',
        engineActions: [
          { id: 'upgrade-engine', label: 'Upgrade engine', description: 'Install 0.5.0.' },
          { id: 'nope!', label: 'x' },
        ],
      }) as never;
    const result = await createStatusHandler(deps(settings({ useSocket: false }), gw))();
    assert.deepEqual(result.engineActions, [
      { id: 'upgrade-engine', label: 'Upgrade engine', description: 'Install 0.5.0.' },
    ]);
    assert.equal(result.control, true);
    assert.deepEqual(statusSchema.parse(result).engineActions, result.engineActions);
  });

  it('has no fixes from an older gateway or plugin', async () => {
    const result = await createStatusHandler(
      deps(
        settings({ useSocket: false }),
        fakeGateway(() => null),
      ),
    )();
    assert.deepEqual(result.engineActions, []);
    const { engineActions: _a, control: _c, ...older } = result;
    const parsed = statusSchema.parse(older);
    assert.deepEqual(parsed.engineActions, []);
    assert.equal(parsed.control, false);
  });
});
