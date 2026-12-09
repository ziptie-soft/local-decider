import assert from 'node:assert/strict';
import { test } from 'node:test';

import { launchEnv } from '../server/launch-env.ts';

test('launchEnv drops LOCAL_DECIDER_AUTOINSTALL and keeps the rest', () => {
  const env = { LOCAL_DECIDER_AUTOINSTALL: '1', PATH: '/usr/bin', LOCAL_DECIDER_BIN: '/x' };
  assert.deepEqual(launchEnv(env), { PATH: '/usr/bin', LOCAL_DECIDER_BIN: '/x' });
  assert.equal(env.LOCAL_DECIDER_AUTOINSTALL, '1');
});
