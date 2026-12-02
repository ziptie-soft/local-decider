import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { readControlToken } from '../src/local-token.ts';

describe('readControlToken', () => {
  it('reads a valid token from LOCAL_DECIDER_CONFIG_DIR and rejects a malformed one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ld-token-'));
    const good = 'a'.repeat(43);
    writeFileSync(join(dir, 'control-token'), `${good}\n`);
    assert.equal(readControlToken({ LOCAL_DECIDER_CONFIG_DIR: dir }), good);
    writeFileSync(join(dir, 'control-token'), 'short');
    assert.equal(readControlToken({ LOCAL_DECIDER_CONFIG_DIR: dir }), undefined);
    assert.equal(readControlToken({ LOCAL_DECIDER_CONFIG_DIR: join(dir, 'missing') }), undefined);
  });

  it('falls back to XDG_CONFIG_HOME when LOCAL_DECIDER_CONFIG_DIR is empty', () => {
    const xdg = mkdtempSync(join(tmpdir(), 'ld-xdg-'));
    const good = 'B'.repeat(43);
    const dir = join(xdg, 'local-decider');
    mkdirSync(dir);
    writeFileSync(join(dir, 'control-token'), good);
    assert.equal(readControlToken({ LOCAL_DECIDER_CONFIG_DIR: '', XDG_CONFIG_HOME: xdg }), good);
  });
});
