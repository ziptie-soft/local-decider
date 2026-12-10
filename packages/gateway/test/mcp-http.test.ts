import type { ShadowRecord, SystemOneResponse } from '@ziptie-soft/local-decider-core';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';

import { classifyArgumentsError } from '../src/mcp.ts';
import { startGateway, type Gateway } from '../src/runtime.ts';
import { FakeEngine, readLog, tempPaths, testConfig } from './helpers.ts';

const ARGS = {
  question: 'What is the sentiment of this review?',
  options: ['positive', 'negative', 'neutral'],
  text: 'The keyboard is great.',
};

interface Rig {
  readonly gw: Gateway;
  readonly engine: FakeEngine;
  readonly paths: ReturnType<typeof tempPaths>;
}

async function withGateway(run: (rig: Rig) => Promise<void>): Promise<void> {
  const paths = tempPaths();
  const engine = new FakeEngine({ positive: 0.8, negative: 0.15, neutral: 0.05 });
  const gw = await startGateway({
    config: testConfig({ mcp: { classify: true } }),
    paths,
    engine,
    env: {},
  });
  try {
    await run({ gw, engine, paths });
  } finally {
    await gw.close();
  }
}

/** POST raw JSON text to /mcp, as a client would, with an optional session id. */
function post(gw: Gateway, body: string, session?: string): Promise<Response> {
  return fetch(`${gw.url}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'accept': 'application/json, text/event-stream',
      ...(session === undefined ? {} : { 'mcp-session-id': session }),
    },
    body,
  });
}

function call(id: number, args: string): string {
  return `{"jsonrpc":"2.0","id":${String(id)},"method":"tools/call","params":{"name":"classify","arguments":${args}}}`;
}

async function toolText(res: Response): Promise<{ isError: boolean; text: string }> {
  const body = (await res.json()) as {
    result?: { isError?: boolean; content: { text: string }[] };
    error?: { message: string };
  };
  return {
    isError: body.result?.isError === true || body.error !== undefined,
    text: body.result?.content[0]?.text ?? body.error?.message ?? '',
  };
}

function classifyRows(rig: Rig): ShadowRecord[] {
  return readLog(rig.paths, rig.gw).filter(
    (r): r is ShadowRecord => r.kind === 'decision' && r.policy === '@classify',
  );
}

const valid = JSON.stringify(ARGS).slice(0, -1);

describe('classify over /mcp HTTP: raw arguments', () => {
  it('refuses a __proto__ key at the top level or under criteria, which the SDK would drop', async () => {
    await withGateway(async (rig) => {
      const top = await toolText(await post(rig.gw, call(1, `${valid},"__proto__":{"x":1}}`)));
      assert.equal(top.isError, true);
      assert.match(top.text, /^invalid classify request: arguments: only question, options/);
      const nested = await toolText(
        await post(rig.gw, call(2, `${valid},"criteria":{"__proto__":"Praise."}}`)),
      );
      assert.equal(nested.isError, true);
      assert.match(nested.text, /^invalid classify request: criteria: /);
      assert.equal(classifyRows(rig).length, 0);
    });
  });

  it('refuses the fields only HTTP takes, harness and budgetMs', async () => {
    await withGateway(async (rig) => {
      for (const extra of ['"harness":"cli"', '"budgetMs":5']) {
        const result = await toolText(await post(rig.gw, call(1, `${valid},${extra}}`)));
        assert.equal(result.isError, true, extra);
        assert.match(result.text, /arguments: only question, options, criteria, text, context/);
      }
      assert.equal(classifyRows(rig).length, 0);
    });
  });

  it('answers an oversized wrong-type array with at most three fixed lines', async () => {
    await withGateway(async (rig) => {
      const options = JSON.stringify(Array.from({ length: 12 }, (_, i) => i));
      const result = await toolText(
        await post(rig.gw, call(1, `{"question":"q?","options":${options},"text":"t"}`)),
      );
      assert.equal(result.isError, true);
      assert.doesNotMatch(result.text, /Input validation error/);
      assert.ok(result.text.split('\n').length <= 3, result.text);
      assert.match(result.text, /options: /);
    });
  });

  it('still answers a valid call', async () => {
    await withGateway(async (rig) => {
      const result = await toolText(await post(rig.gw, call(1, JSON.stringify(ARGS))));
      assert.equal(result.isError, false);
      assert.equal((JSON.parse(result.text) as { answer: string }).answer, 'positive');
    });
  });

  it('checks the MCP argument contract on its own', () => {
    assert.equal(classifyArgumentsError(ARGS), undefined);
    assert.match(classifyArgumentsError([]) ?? '', /must be an object/);
    assert.match(classifyArgumentsError({ ...ARGS, harness: 'mcp' }) ?? '', /only question/);
    assert.match(classifyArgumentsError(undefined) ?? '', /question: /);
  });
});

describe('classify over /mcp HTTP: cancellation', () => {
  it('aborts the engine call on a cancellation POST of the same session, writing no row', async () => {
    await withGateway(async (rig) => {
      const entered = Promise.withResolvers<AbortSignal>();
      const inner = rig.engine.respond;
      let first = true;
      rig.engine.respond = (request, signal) => {
        if (!first) {
          return inner(request, signal);
        }
        first = false;
        entered.resolve(signal);
        return new Promise<SystemOneResponse>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
        });
      };
      const init = await post(
        rig.gw,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 0,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '0' },
          },
        }),
      );
      const session = init.headers.get('mcp-session-id');
      assert.ok(session !== null && /^[0-9a-f-]{36}$/.test(session));
      await init.json();

      const running = post(rig.gw, call(7, JSON.stringify(ARGS)), session);
      const engineSignal = await entered.promise;
      const cancel = (from: string): Promise<Response> =>
        post(
          rig.gw,
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/cancelled',
            params: { requestId: 7 },
          }),
          from,
        );

      assert.equal((await cancel(randomUUID())).status, 202);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(engineSignal.aborted, false, 'another session cannot cancel the call');

      assert.equal((await cancel(session)).status, 202);
      const result = await toolText(await running);
      assert.equal(engineSignal.aborted, true);
      assert.equal(result.isError, true);
      assert.match(result.text, /cancelled/);
      assert.equal(rig.gw.decider.queueDepth, 0);
      assert.equal(classifyRows(rig).length, 0);

      const next = await toolText(await post(rig.gw, call(8, JSON.stringify(ARGS)), session));
      assert.equal(next.isError, false);
      assert.equal(classifyRows(rig).length, 1);
    });
  });
});
