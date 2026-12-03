import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { configDir } from '../src/launcher/local-token.ts';
import { gatewaySocketPathForEnv } from '../src/launcher/socket-path.ts';

// Orca gives a worker only PATH, HOME, locale, tmp and a few session variables. Without
// LOCAL_DECIDER_HOME, XDG_DATA_HOME, LOCAL_DECIDER_CONFIG_DIR or XDG_CONFIG_HOME the plugin must
// land on the gateway's own defaults. Keep these in step with packages/gateway/src/paths.ts
// resolvePaths (the plugin cannot import the gateway package).
const ORCA_ENV = { PATH: '/usr/bin:/bin', HOME: '/home/u', LANG: 'C.UTF-8', TMPDIR: '/tmp' };

describe('default gateway paths in Orca', () => {
  it('finds the gateway socket under ~/.local/share/local-decider', () => {
    assert.equal(
      gatewaySocketPathForEnv(ORCA_ENV, '/home/u', 'linux'),
      '/home/u/.local/share/local-decider/run/gateway.sock',
    );
  });

  it('reads the control token from ~/.config/local-decider', () => {
    assert.equal(configDir(ORCA_ENV), join(homedir(), '.config', 'local-decider'));
  });
});
