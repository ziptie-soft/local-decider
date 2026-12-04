import type { LogRecord } from '@ziptie-soft/local-decider-core';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { runStats, parseHours } from '../src/stats-job.ts';
import { tempLog } from './helpers.ts';
import { makeShadowRecord } from './records.ts';

const HOUR = 3_600_000;

function aged(id: string, hours: number): LogRecord {
  return makeShadowRecord(id, { ts: new Date(Date.now() - hours * HOUR).toISOString() });
}

function total(job: { days: number; hours?: number }, ids: [string, number][]): number {
  const log = tempLog();
  try {
    for (const [id, h] of ids) log.append(aged(id, h));
    return runStats(log, job).reduce((sum, p) => sum + p.decisions, 0);
  } finally {
    log.close();
  }
}

describe('parseHours', () => {
  it('accepts 1..168 and absent', () => {
    assert.deepEqual(parseHours('1'), { hours: 1 });
    assert.deepEqual(parseHours('24'), { hours: 24 });
    assert.deepEqual(parseHours('168'), { hours: 168 });
    assert.deepEqual(parseHours(undefined), { hours: undefined });
    assert.deepEqual(parseHours(null), { hours: undefined });
  });

  it('rejects everything else', () => {
    for (const bad of ['0', '169', '1.5', 'x', '-1', '']) {
      assert.deepEqual(parseHours(bad), { error: 'hours must be an integer from 1 to 168' }, bad);
    }
  });
});

describe('rolling hours window', () => {
  // Pinned to noon UTC so the day-aligned rule is not flaky around midnight.
  beforeEach(() => {
    const noon = Date.parse(new Date().toISOString().slice(0, 10)) + 12 * HOUR;
    mock.method(Date, 'now', () => noon);
  });
  afterEach(() => mock.restoreAll());

  it('hours: 24 excludes a 25 h record and keeps a 23 h one', () => {
    assert.equal(
      total({ days: 30, hours: 24 }, [
        ['old', 25],
        ['new', 23],
      ]),
      1,
    );
  });

  it('days: 1 alone still includes the 25 h record', () => {
    assert.equal(
      total({ days: 1 }, [
        ['old', 25],
        ['new', 23],
      ]),
      2,
    );
  });
});
