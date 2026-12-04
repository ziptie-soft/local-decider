import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { modeOf, parsePolicyList } from '../src/policy-list.ts';

describe('parsePolicyList', () => {
  it('reads description, variant and variants when present', () => {
    const rows = parsePolicyList([
      {
        id: 'routing',
        mode: 'act',
        description: 'd',
        variant: 'b',
        variants: ['routing', 'b', 3],
      },
    ]);
    assert.deepEqual(rows, [
      {
        id: 'routing',
        mode: 'act',
        description: 'd',
        variant: 'b',
        variants: ['routing', 'b'],
      },
    ]);
  });

  it('reads the model of its own, its status and reason', () => {
    const rows = parsePolicyList([
      {
        id: 'routing',
        mode: 'act',
        selection: { engine: 'e', model: 'm', fallback: 'default' },
        selectionStatus: 'unavailable',
        selectionReason: 'r',
      },
      {
        id: 'turn-outcome',
        mode: 'act',
        selection: null,
        selectionStatus: 'default',
      },
      { id: 'command-risk', mode: 'act', selection: { engine: 3 } },
    ]);
    assert.deepEqual(rows, [
      {
        id: 'routing',
        mode: 'act',
        selection: { engine: 'e', model: 'm' },
        selectionStatus: 'unavailable',
        selectionReason: 'r',
      },
      {
        id: 'turn-outcome',
        mode: 'act',
        selection: null,
        selectionStatus: 'default',
      },
      { id: 'command-risk', mode: 'act' },
    ]);
  });

  it('reads ids and modes and ignores other fields', () => {
    const rows = parsePolicyList([
      { id: 'command-risk', mode: 'act', model: 'x' },
      { id: 'routing', mode: 'shadow' },
    ]);
    assert.deepEqual(rows, [
      { id: 'command-risk', mode: 'act' },
      { id: 'routing', mode: 'shadow' },
    ]);
  });

  it('skips bad rows and maps an unknown mode to unknown', () => {
    const rows = parsePolicyList([
      null,
      'text',
      { mode: 'act' },
      { id: 7, mode: 'act' },
      { id: 'a', mode: 'bogus' },
      { id: 'b' },
      { id: 'c', mode: 'off' },
    ]);
    assert.deepEqual(rows, [
      { id: 'a', mode: 'unknown' },
      { id: 'b', mode: 'unknown' },
      { id: 'c', mode: 'off' },
    ]);
  });

  it('gives no rows for a body that is not a list', () => {
    assert.deepEqual(parsePolicyList({ id: 'command-risk', mode: 'act' }), []);
    assert.deepEqual(parsePolicyList(undefined), []);
  });
});

describe('modeOf', () => {
  it('finds a mode and falls back to unknown', () => {
    const rows = parsePolicyList([{ id: 'routing', mode: 'act' }]);
    assert.equal(modeOf(rows, 'routing'), 'act');
    assert.equal(modeOf(rows, 'turn-outcome'), 'unknown');
  });
});

describe('parsePolicyList routes', () => {
  it('keeps the string routes of a row', () => {
    const [row] = parsePolicyList([{ id: 'routing', mode: 'act', routes: ['fast', 3, 'deep'] }]);
    assert.deepEqual(row?.routes, ['fast', 'deep']);
  });
});
