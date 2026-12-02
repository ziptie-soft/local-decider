import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { WRAPPER_ENV, withWrapperEnv } from '../src/wrapper-env.ts';

describe('wrapper env', () => {
  it('lists the lig off switch', () => {
    assert.deepEqual(WRAPPER_ENV, { LIG_DISABLE: '1' });
  });

  it('adds the switches and keeps every entry', () => {
    assert.deepEqual(withWrapperEnv({ A: '1' }), { A: '1', LIG_DISABLE: '1' });
    assert.deepEqual(withWrapperEnv(undefined), { LIG_DISABLE: '1' });
  });

  it('never overwrites a value the launch sets', () => {
    assert.equal(withWrapperEnv({ LIG_DISABLE: '0' }), undefined);
    assert.equal(withWrapperEnv({ LIG_DISABLE: '' }), undefined);
  });
});
