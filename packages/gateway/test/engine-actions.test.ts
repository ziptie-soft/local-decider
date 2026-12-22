import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { describeAction, offeredActions, withoutFlag } from '../src/engine-actions.ts';

describe('engine actions', () => {
  it('describes known ids only', () => {
    assert.equal(describeAction('set-device:mps')?.label, 'Use mps');
    assert.equal(
      describeAction('remove-extra-arg:--no-batch-tune')?.label,
      'Remove --no-batch-tune',
    );
    assert.equal(describeAction('upgrade-engine')?.label, 'Upgrade engine');
    for (const id of ['set-device:gpu0', 'remove-extra-arg:rm -rf', 'run:sh', '']) {
      assert.equal(describeAction(id), undefined, id);
    }
  });

  it('collects error and warning actions once, hiding the upgrade while one runs', () => {
    const health = {
      state: 'failed' as const,
      model: 'm',
      error: {
        kind: 'outdated-engine' as const,
        message: 'm',
        hint: 'h',
        restarts: 0,
        actions: ['upgrade-engine'],
      },
      warnings: [
        { kind: 'outdated-engine' as const, message: 'w', hint: 'h', actions: ['upgrade-engine'] },
        { kind: 'device-mismatch' as const, message: 'd', hint: 'h', actions: ['set-device:mps'] },
      ],
    };
    assert.deepEqual(
      offeredActions(health, false).map((a) => a.id),
      ['upgrade-engine', 'restart-engine', 'set-device:mps'],
    );
    assert.deepEqual(
      offeredActions(health, true).map((a) => a.id),
      ['restart-engine', 'set-device:mps'],
    );
    assert.deepEqual(offeredActions({ state: 'ready', model: 'm' }, false), []);
  });

  it('removes a flag, its = form and its value', () => {
    assert.deepEqual(withoutFlag(['--a', '--no-batch-tune', '--b'], '--no-batch-tune'), [
      '--a',
      '--b',
    ]);
    assert.deepEqual(withoutFlag(['--x=1', '--y'], '--x'), ['--y']);
    assert.deepEqual(withoutFlag(['--x', '3', '--y', '4'], '--x'), ['--y', '4']);
  });
});
