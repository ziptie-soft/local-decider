import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { PresetsView } from '../src/panel-protocol.ts';
import {
  effortValue,
  isPresetsAnswer,
  presetError,
  presetFields,
  presetPicked,
  presetReadOnlyNote,
  presetTableRows,
} from '../src/panel/presets-model.ts';

const view: PresetsView = {
  presets: [
    { preset: 'fast', claude: 'claude/haiku', thinking: 'xhigh', editable: true },
    { preset: 'many', editable: false },
  ],
};

describe('presets model', () => {
  it('draws a dash for a missing model and a label for the effort', () => {
    assert.deepEqual(
      presetTableRows(view).map((r) => r.cells),
      [
        { preset: 'fast', claude: 'claude/haiku', codex: '—', effort: 'Extra high' },
        { preset: 'many', claude: '—', codex: '—', effort: 'Agent default' },
      ],
    );
  });

  it('picks the first preset when the pick is gone', () => {
    assert.equal(presetPicked(view, 'many')?.preset, 'many');
    assert.equal(presetPicked(view, 'gone')?.preset, 'fast');
    assert.equal(presetPicked({ presets: [] }, null), undefined);
  });

  it('fields prefer the draft and map the effort back to thinking', () => {
    const row = view.presets[0]!;
    const saved = presetFields(row, { claude: null, codex: null, effort: null });
    assert.deepEqual(saved, {
      preset: 'fast',
      claude: 'claude/haiku',
      codex: '',
      thinking: 'xhigh',
      effort: 'xhigh',
    });
    const drafted = presetFields(row, { claude: '', codex: 'codex/gpt-6.1', effort: 'default' });
    assert.equal(drafted.claude, '');
    assert.equal(drafted.thinking, '');
    assert.equal(effortValue(undefined), 'default');
  });

  it('errors on a model without its agent prefix', () => {
    const ok = { preset: 'fast', claude: 'claude/sonnet', codex: '', thinking: '' };
    assert.equal(presetError(ok), undefined);
    assert.equal(
      presetError({ ...ok, codex: 'sonnet' }),
      'Write the model as claude/<model> or codex/<model>.',
    );
    assert.equal(
      presetError({ ...ok, claude: 'codex/gpt-6.1' }),
      'Write the model as claude/<model> or codex/<model>.',
    );
  });

  it('reads answers and words the read-only note', () => {
    assert.equal(isPresetsAnswer({ presets: [] }), true);
    assert.equal(isPresetsAnswer({ unavailable: 'x' }), true);
    assert.equal(isPresetsAnswer(null), false);
    assert.equal(
      presetReadOnlyNote('ld'),
      'Has more models than the panel edits; change it with ld routing map.',
    );
    assert.match(presetReadOnlyNote(undefined), /More settings on the Plugin tab/);
  });
});
