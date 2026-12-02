import type { DecideRequest, DecideResponse } from '@ziptie-soft/local-decider-core';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseConfig } from '../src/config.ts';
import { withConfiguredRoutes, withRoute } from '../src/routing.ts';

const config = parseConfig({
  routing: {
    presets: {
      orca: {
        'fast': { model: 'claude/haiku', models: ['codex/gpt-6.1-mini'], thinking: 'low' },
        'codex-only': { models: ['codex/gpt-6.1-sol'] },
      },
    },
  },
});

describe('orca presets with models', () => {
  it('routeOf passes models through', () => {
    const response = { action: 'route:fast' } as unknown as DecideResponse;
    assert.deepEqual(withRoute(config, 'orca', response).route, {
      preset: 'fast',
      model: 'claude/haiku',
      models: ['codex/gpt-6.1-mini'],
      thinking: 'low',
    });
  });

  it('stats use model, then the first of models', () => {
    const request = { harness: 'orca', input: {} } as DecideRequest;
    assert.deepEqual(withConfiguredRoutes(config, request).models?.routes, {
      'route:fast': 'claude/haiku',
      'route:codex-only': 'codex/gpt-6.1-sol',
    });
  });
});

const orca = (target: object): unknown => ({ routing: { presets: { orca: { x: target } } } });

describe('preset target schema, models', () => {
  it('accepts models alone for orca', () => {
    parseConfig(orca({ models: ['claude/haiku'] }));
  });

  it('refuses an empty target and an empty models list', () => {
    assert.throws(() => parseConfig(orca({})), /invalid config/);
    assert.throws(() => parseConfig(orca({ models: [] })), /invalid config/);
    assert.throws(() => parseConfig(orca({ thinking: 'low' })), /invalid config/);
  });

  it('bounds models to 8 entries of 1-300 characters', () => {
    const nine = Array.from({ length: 9 }, (_, i) => `codex/m${i}`);
    assert.throws(() => parseConfig(orca({ models: nine })), /invalid config/);
    assert.throws(() => parseConfig(orca({ models: [''] })), /invalid config/);
    assert.throws(() => parseConfig(orca({ models: ['c'.repeat(301)] })), /invalid config/);
    parseConfig(orca({ models: nine.slice(0, 8) }));
  });

  it('refuses models for a harness other than orca', () => {
    const other = { routing: { presets: { paseo: { x: { model: 'a/b', models: ['c/d'] } } } } };
    assert.throws(() => parseConfig(other), /models.*Orca only/);
  });
});
