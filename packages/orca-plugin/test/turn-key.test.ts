import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { turnKeyOfPane } from '../src/turn-key.ts';

describe('turnKeyOfPane', () => {
  it('matches the core helper (same pinned output)', () => {
    assert.equal(
      turnKeyOfPane('tab-1:pane-1'),
      'orca-pane-17dabc250dec2a5f12c3d8c1ea3b24cf02b909ff',
    );
  });

  it('rejects an empty or overlong key', () => {
    assert.equal(turnKeyOfPane(''), undefined);
    assert.equal(turnKeyOfPane('x'.repeat(513)), undefined);
  });
});
