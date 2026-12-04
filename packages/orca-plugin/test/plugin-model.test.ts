import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  checkGatewayUrl,
  checkTimeout,
  cliRows,
  SELECT_SETTINGS,
} from '../src/panel/plugin-model.ts';

describe('plugin settings model', () => {
  it('accepts an empty URL and http(s) URLs', () => {
    assert.deepEqual(checkGatewayUrl('  '), { ok: true, value: '' });
    assert.deepEqual(checkGatewayUrl(' https://decider.example.com '), {
      ok: true,
      value: 'https://decider.example.com',
    });
    assert.deepEqual(checkGatewayUrl('http://127.0.0.1:8765'), {
      ok: true,
      value: 'http://127.0.0.1:8765',
    });
  });

  it('rejects other schemes, credentials, junk and long URLs', () => {
    for (const bad of [
      'ftp://x.example.com',
      'file:///etc/passwd',
      'http://user:pw@x.example.com',
      'http://user@x.example.com',
      'not a url',
      'http://',
      `http://x.example.com/${'a'.repeat(2048)}`,
    ]) {
      assert.deepEqual(checkGatewayUrl(bad), { ok: false }, bad);
    }
  });

  it('accepts a timeout from 200 to 1700 and nothing else', () => {
    assert.deepEqual(checkTimeout('200'), { ok: true, value: 200 });
    assert.deepEqual(checkTimeout(' 1700 '), { ok: true, value: 1700 });
    for (const bad of ['199', '1701', '', '15.5', '-300', '1e3', 'abc', '01500000']) {
      assert.deepEqual(checkTimeout(bad), { ok: false }, bad);
    }
  });

  it('lists the five selects with the manifest labels', () => {
    assert.deepEqual(
      SELECT_SETTINGS.map((s) => s.label),
      ['Mode', 'When unsure', 'Routing', 'End of turn', 'Status bar item'],
    );
  });
});

describe('cliRows', () => {
  it('puts the resolved CLI before every command', () => {
    const rows = cliRows({ command: "node '/m/cli.js'" });
    assert.ok('commands' in rows);
    assert.equal(rows.commands.length, 7);
    assert.ok(rows.commands.every((row) => row.command.startsWith("node '/m/cli.js' ")));
    assert.deepEqual(rows.commands[0], {
      label: 'Connect LM Studio or another OpenAI-compatible server',
      command: "node '/m/cli.js' engine configure",
    });
  });

  it('says how to install the pinned CLI when none is found', () => {
    assert.deepEqual(cliRows({ missing: { version: '3.4.0' } }), {
      missing: {
        install: 'npm install --global @ziptie-soft/local-decider@3.4.0',
        npx: 'Or use npx --yes @ziptie-soft/local-decider@3.4.0 in place of local-decider.',
      },
    });
  });
});
