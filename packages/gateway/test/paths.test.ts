import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ggufDir } from '../src/engines/llama/models.ts';
import { resolvePaths } from '../src/paths.ts';

describe('resolvePaths', () => {
  it('places the models directory under the data home', () => {
    const paths = resolvePaths({ LOCAL_DECIDER_HOME: '/x', LOCAL_DECIDER_CONFIG_DIR: '/c' });
    assert.equal(paths.models, '/x/models');
  });

  it('places GGUF files under the models directory', () => {
    const paths = resolvePaths({ LOCAL_DECIDER_HOME: '/x', LOCAL_DECIDER_CONFIG_DIR: '/c' });
    assert.equal(ggufDir(paths), '/x/models/gguf');
  });
});
