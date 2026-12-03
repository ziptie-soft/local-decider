import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_SETTINGS, DEFAULT_URL, parseSettings } from '../src/settings.ts';

describe('parseSettings', () => {
  it('uses the defaults for missing or unusable values', () => {
    assert.deepEqual(parseSettings(undefined), DEFAULT_SETTINGS);
    assert.deepEqual(
      parseSettings({
        mode: 'approve',
        askAction: 1,
        statusBar: 'sometimes',
        timeoutMs: 5000,
        autoStart: 'no',
        autoInstall: 'yes',
        preloadModel: 'yes',
        routing: 'maybe',
        turnOutcome: 'sometimes',
      }),
      DEFAULT_SETTINGS,
    );
  });

  it('reads set values', () => {
    assert.deepEqual(
      parseSettings({
        mode: 'off',
        askAction: 'deny',
        statusBar: 'always',
        gatewayUrl: ' http://127.0.0.1:9000 ',
        timeoutMs: 800,
        autoStart: false,
        autoInstall: true,
        preloadModel: true,
        routing: 'off',
        turnOutcome: 'off',
      }),
      {
        mode: 'off',
        askAction: 'deny',
        statusBar: 'always',
        url: 'http://127.0.0.1:9000',
        defaultEndpoint: false,
        timeoutMs: 800,
        autoStart: false,
        autoInstall: true,
        preloadModel: true,
        routing: 'off',
        turnOutcome: 'off',
      },
    );
  });

  it('defaults routing to on', () => {
    assert.equal(DEFAULT_SETTINGS.routing, 'on');
    assert.equal(parseSettings({ routing: true }).routing, 'on');
  });

  it('defaults turnOutcome to on', () => {
    assert.equal(DEFAULT_SETTINGS.turnOutcome, 'on');
    assert.equal(parseSettings({ turnOutcome: false }).turnOutcome, 'on');
    assert.equal(parseSettings({ turnOutcome: 'off' }).turnOutcome, 'off');
  });

  it('defaults preloadModel to false', () => {
    assert.equal(DEFAULT_SETTINGS.preloadModel, false);
    assert.equal(parseSettings({ preloadModel: 1 }).preloadModel, false);
  });

  it('defaults autoInstall to false', () => {
    assert.equal(parseSettings({}).autoInstall, false);
  });

  it('treats an empty URL as the default endpoint', () => {
    const s = parseSettings({ gatewayUrl: '  ' });
    assert.equal(s.url, DEFAULT_URL);
    assert.equal(s.defaultEndpoint, true);
  });
});
