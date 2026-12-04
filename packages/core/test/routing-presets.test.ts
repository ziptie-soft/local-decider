import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  isAgentModel,
  orcaPresetBody,
  PRESET_ID,
  splitAgentModels,
} from '../src/routing-presets.ts';

describe('isAgentModel', () => {
  it('takes claude/ and codex/ ids only', () => {
    assert.ok(isAgentModel('claude/sonnet'));
    assert.ok(isAgentModel('codex/gpt-6.1'));
    assert.ok(isAgentModel('claude/claude-opus-5-5[1m]'));
    assert.ok(!isAgentModel('sonnet'));
    assert.ok(!isAgentModel('gemini/pro'));
    assert.ok(!isAgentModel('claude/'));
    assert.ok(!isAgentModel('claude/-x'));
    assert.ok(!isAgentModel(`claude/a${'b'.repeat(128)}`));
    assert.ok(!isAgentModel(3));
  });
});

describe('PRESET_ID', () => {
  it('matches the gateway preset names', () => {
    assert.ok(PRESET_ID.test('fast_1.x'));
    assert.ok(!PRESET_ID.test('Fast'));
    assert.ok(!PRESET_ID.test(''));
  });
});

describe('splitAgentModels', () => {
  it('takes the first of each agent from model then models', () => {
    assert.deepEqual(splitAgentModels({ model: 'claude/sonnet', models: ['codex/gpt-6.1'] }), {
      claude: 'claude/sonnet',
      codex: 'codex/gpt-6.1',
      editable: true,
    });
  });
  it('is not editable with a second entry for one agent', () => {
    const split = splitAgentModels({ model: 'claude/a', models: ['claude/b'] });
    assert.equal(split.claude, 'claude/a');
    assert.equal(split.editable, false);
  });
  it('handles no models', () => {
    assert.deepEqual(splitAgentModels({}), { editable: true });
  });
});

describe('orcaPresetBody', () => {
  const base = { preset: 'fast', claude: '', codex: '', thinking: '' };
  it('puts the Claude model first and Codex in models', () => {
    assert.deepEqual(
      orcaPresetBody({
        ...base,
        claude: 'claude/sonnet',
        codex: 'codex/gpt-6.1',
        thinking: 'high',
      }),
      {
        ok: true,
        body: {
          harness: 'orca',
          preset: 'fast',
          model: 'claude/sonnet',
          models: ['codex/gpt-6.1'],
          thinking: 'high',
        },
      },
    );
  });
  it('uses Codex alone as model', () => {
    assert.deepEqual(orcaPresetBody({ ...base, codex: 'codex/gpt-6.1' }), {
      ok: true,
      body: { harness: 'orca', preset: 'fast', model: 'codex/gpt-6.1' },
    });
  });
  it('sends no model to remove the preset', () => {
    assert.deepEqual(orcaPresetBody(base), { ok: true, body: { harness: 'orca', preset: 'fast' } });
  });
  it('refuses a wrong agent, a bad preset and a bad effort', () => {
    const copy = 'Write the model as claude/<model> or codex/<model>.';
    assert.deepEqual(orcaPresetBody({ ...base, claude: 'codex/x' }), { ok: false, error: copy });
    assert.deepEqual(orcaPresetBody({ ...base, codex: 'gpt' }), { ok: false, error: copy });
    assert.equal(orcaPresetBody({ ...base, preset: 'Bad' }).ok, false);
    assert.equal(orcaPresetBody({ ...base, claude: 'claude/a', thinking: 'max' }).ok, false);
  });
});
