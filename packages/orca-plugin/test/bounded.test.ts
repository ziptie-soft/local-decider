import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { addBounded, MAX_TRACKED, setBounded } from '../src/bounded.ts';

describe('bounded per-terminal state', () => {
  it('keeps the newest MAX_TRACKED map entries and drops the oldest insertion', () => {
    const map = new Map<string, number>();
    for (let i = 0; i < MAX_TRACKED + 3; i += 1) setBounded(map, `k${String(i)}`, i);
    assert.equal(map.size, MAX_TRACKED);
    assert.equal(map.has('k0'), false);
    assert.equal(map.has('k2'), false);
    assert.equal(map.get('k3'), 3);
    assert.equal(map.get(`k${String(MAX_TRACKED + 2)}`), MAX_TRACKED + 2);
  });

  it('counts an updated map key as the newest insertion', () => {
    const map = new Map<string, number>();
    setBounded(map, 'first', 0);
    for (let i = 0; i < MAX_TRACKED - 1; i += 1) setBounded(map, `k${String(i)}`, i);
    setBounded(map, 'first', 1);
    setBounded(map, 'extra', 1);
    assert.equal(map.get('first'), 1);
    assert.equal(map.has('k0'), false);
  });

  it('keeps the newest MAX_TRACKED set members and drops the oldest insertion', () => {
    const set = new Set<string>();
    for (let i = 0; i < MAX_TRACKED + 1; i += 1) addBounded(set, `t${String(i)}`);
    assert.equal(set.size, MAX_TRACKED);
    assert.equal(set.has('t0'), false);
    assert.equal(set.has('t1'), true);
    addBounded(set, 't1');
    addBounded(set, 'new');
    assert.equal(set.has('t1'), true);
    assert.equal(set.has('t2'), false);
  });
});
