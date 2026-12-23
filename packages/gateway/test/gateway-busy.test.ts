import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { busyGatewayOutcome, healthUrl, type BusyDeps } from '../src/gateway-busy.ts';
import { OwnerLockBusyError } from '../src/owner-lock.ts';

const CONFIG = { host: '127.0.0.1', port: 8765 };
const BUSY = new OwnerLockBusyError('/data/run/db.lock');

function deps(over: Partial<BusyDeps> & { answers?: BusyDeps['answers'] }): BusyDeps & {
  urls: string[];
} {
  const urls: string[] = [];
  return {
    holder: () => ({ pid: 4242, live: true }),
    answers: async (url) => (urls.push(url), true),
    sleep: async () => undefined,
    waitMs: 1500,
    ...over,
    urls,
  };
}

describe('gateway run with the database lock held', () => {
  it('yields to a live holder that answers /health, naming its pid', async () => {
    const d = deps({});
    const outcome = await busyGatewayOutcome(BUSY, CONFIG, d);
    assert.equal(outcome?.kind, 'yield');
    assert.match(
      outcome?.kind === 'yield' ? outcome.message : '',
      /another gateway \(pid 4242\) holds \/data\/run\/db\.lock and answers http:\/\/127\.0\.0\.1:8765\/health/,
    );
    assert.deepEqual(d.urls, ['http://127.0.0.1:8765/health']);
  });

  it('waits for a holder still starting, then fails naming it when it never answers', async () => {
    let calls = 0;
    const late = await busyGatewayOutcome(
      BUSY,
      CONFIG,
      deps({ answers: async () => ++calls >= 3 }),
    );
    assert.equal(late?.kind, 'yield');
    const silent = await busyGatewayOutcome(BUSY, CONFIG, deps({ answers: async () => false }));
    assert.equal(silent?.kind, 'fail');
    assert.match(
      silent?.kind === 'fail' ? silent.error.message : '',
      /locked by another writer.*held by pid 4242, which does not answer/,
    );
  });

  it('leaves other errors, other locks and a dead holder to the caller', async () => {
    assert.equal(await busyGatewayOutcome(new Error('boom'), CONFIG, deps({})), undefined);
    const other = new OwnerLockBusyError('/data/run/launch.lock');
    assert.equal(await busyGatewayOutcome(other, CONFIG, deps({})), undefined);
    const dead = deps({ holder: () => ({ pid: 1, live: false }) });
    assert.equal(await busyGatewayOutcome(BUSY, CONFIG, dead), undefined);
    assert.equal(
      await busyGatewayOutcome(BUSY, CONFIG, deps({ holder: () => undefined })),
      undefined,
    );
  });

  it('reaches a wildcard bind through loopback', () => {
    assert.equal(healthUrl({ host: '0.0.0.0', port: 1 }), 'http://127.0.0.1:1/health');
    assert.equal(healthUrl({ host: '::1', port: 2 }), 'http://[::1]:2/health');
  });
});
