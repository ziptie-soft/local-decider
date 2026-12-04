import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { RecentStats } from '../src/panel-protocol.ts';
import {
  modeSummary,
  recentEmpty,
  recentTitle,
  shortModel,
  statCells,
} from '../src/panel/popup-model.ts';

function recent(
  decisions: number,
  actions: Record<string, number>,
  window: RecentStats['window'] = 'last-24h',
): RecentStats {
  return {
    stats: { decisions, enforced: 0, actions, errors: 0, busy: 0 },
    window,
    fetchedAt: 0,
  };
}

describe('popup model', () => {
  it('words every mode meaning verbatim', () => {
    assert.equal(
      modeSummary('act'),
      'Asks before risky calls, blocks dangerous ones. Applies to every client.',
    );
    assert.equal(
      modeSummary('shadow'),
      'Records verdicts only; asks and blocks nothing. Applies to every client.',
    );
    assert.equal(
      modeSummary('off'),
      'The model rates nothing; the built-in guard still runs. Applies to every client.',
    );
    assert.equal(modeSummary('unknown'), 'The gateway did not report its mode.');
  });

  it('counts decisions, asked and refused', () => {
    assert.deepEqual(statCells(recent(412, { ask: 9, deny: 3 }), 'act'), [
      { value: '412', label: 'decisions' },
      { value: '9', label: 'asked' },
      { value: '3', label: 'refused' },
    ]);
  });

  it('uses the would labels in shadow', () => {
    assert.deepEqual(statCells(recent(57, { ask: 4, deny: 0 }), 'shadow'), [
      { value: '57', label: 'decisions' },
      { value: '4', label: 'would ask' },
      { value: '0', label: 'would refuse' },
    ]);
  });

  it('counts a missing ask or deny key as 0', () => {
    const cells = statCells(recent(5, {}), 'act');
    assert.equal(cells[1]?.value, '0');
    assert.equal(cells[2]?.value, '0');
  });

  it('has no cells without stats', () => {
    assert.deepEqual(statCells(null, 'act'), []);
  });

  it('titles both windows', () => {
    assert.equal(recentTitle('last-24h'), 'Last 24 hours');
    assert.equal(recentTitle('since-yesterday'), 'Since yesterday');
  });

  it('words the empty and unavailable states', () => {
    assert.equal(recentEmpty(recent(0, {})), 'No decisions in the last 24 hours.');
    assert.equal(recentEmpty(recent(0, {}, 'since-yesterday')), 'No decisions since yesterday.');
    assert.equal(recentEmpty(null), 'Stats unavailable.');
    assert.equal(recentEmpty(recent(3, {})), undefined);
  });
});

describe('shortModel', () => {
  it('drops directories and the .gguf suffix', () => {
    assert.equal(shortModel('/models/qwen3-4b.gguf'), 'qwen3-4b');
    assert.equal(shortModel('C:\\models\\Qwen.GGUF'), 'Qwen');
    assert.equal(shortModel('qwen'), 'qwen');
    assert.equal(shortModel('.gguf'), '.gguf');
  });
});
