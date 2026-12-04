import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { skipWhileInFlight } from '../src/panel/in-flight.ts';

describe('skipWhileInFlight', () => {
  it('starts no new poll while the previous request is unanswered', async () => {
    let calls = 0;
    const pending: (() => void)[] = [];
    const tick = skipWhileInFlight(
      () =>
        new Promise<void>((resolve) => {
          calls += 1;
          pending.push(resolve);
        }),
    );
    tick();
    tick();
    tick();
    assert.equal(calls, 1);
    pending.shift()?.();
    await new Promise((resolve) => setImmediate(resolve));
    tick();
    assert.equal(calls, 2);
  });

  it('polls again after a failed request', async () => {
    let calls = 0;
    const tick = skipWhileInFlight(() => {
      calls += 1;
      return Promise.reject(new Error('down'));
    });
    tick();
    await new Promise((resolve) => setImmediate(resolve));
    tick();
    assert.equal(calls, 2);
  });
});
