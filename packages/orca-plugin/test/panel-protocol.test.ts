import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isRecentInput } from '../src/panel-protocol.ts';

describe('isRecentInput', () => {
  it('accepts undefined, {} and a boolean force', () => {
    for (const x of [undefined, {}, { force: true }, { force: false }]) {
      assert.equal(isRecentInput(x), true);
    }
  });

  it('rejects anything else', () => {
    for (const x of [{ force: 'yes' }, { force: true, x: 1 }, [], null, 1]) {
      assert.equal(isRecentInput(x), false);
    }
  });
});
