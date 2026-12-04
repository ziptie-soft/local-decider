import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { PanelState } from '../src/panel-protocol.ts';
import {
  decisionMode,
  decisionModeOptions,
  decisionPicked,
  sendsNothing,
  variantHint,
  variantOptions,
  variantPicked,
} from '../src/panel/decisions-model.ts';

function state(over: Partial<PanelState> = {}): PanelState {
  return {
    health: 'ok',
    mode: 'guard',
    askAction: 'pass',
    gatewayMode: 'act',
    routingMode: 'shadow',
    turnOutcomeMode: 'act',
    decisions: [
      {
        id: 'command-risk',
        mode: 'act',
        variant: 'command-risk',
        variants: [
          { id: 'command-risk', description: 'Three outcomes.' },
          { id: 'command-risk-binary', description: '' },
        ],
      },
      { id: 'routing', mode: 'shadow', variants: [{ id: 'routing', description: 'One.' }] },
      { id: 'turn-outcome', mode: 'off', variants: [] },
    ],
    url: 'http://127.0.0.1:8765',
    transport: 'tcp',
    control: 'ok',
    token: { source: 'none', storage: 'unknown', sent: false },
    settings: {
      timeoutMs: 1500,
      autoStart: true,
      autoInstall: false,
      preloadModel: false,
      routing: 'on',
      turnOutcome: 'on',
      statusBar: 'problems',
      gatewayUrl: '',
    },
    ...over,
  };
}

describe('decisionModeOptions', () => {
  it('uses the exact copy for each mode', () => {
    assert.deepEqual(
      decisionModeOptions('routing').map((o) => [o.label, o.description]),
      [
        ['Off', 'Launches start on the model Orca asks for.'],
        ['Shadow', 'Picks a preset and records it; launches are unchanged.'],
        [
          'Act',
          "Launches start on the chosen preset's model and effort. Permissions never change.",
        ],
      ],
    );
    assert.deepEqual(
      decisionModeOptions('turn-outcome').map((o) => o.description),
      [
        'Turns are not classified.',
        'Classifies each turn and records it; no notification.',
        'Shows an Orca notification when a turn needs input, is stuck or failed.',
      ],
    );
  });
});

describe('decisionMode and decisionPicked', () => {
  it('reads the mode of each policy, unknown when absent', () => {
    assert.equal(decisionMode(state(), 'routing'), 'shadow');
    assert.equal(decisionMode(state({ decisions: [] }), 'routing'), 'unknown');
  });

  it('prefers the pick, then the gateway mode, and nothing without control', () => {
    assert.equal(decisionPicked(state(), 'routing', 'act'), 'act');
    assert.equal(decisionPicked(state(), 'routing', undefined), 'shadow');
    assert.equal(decisionPicked(state({ control: 'remote' }), 'routing', undefined), undefined);
    assert.equal(decisionPicked(state({ decisions: [] }), 'turn-outcome', undefined), undefined);
  });
});

describe('sendsNothing', () => {
  it('names the plugin setting that is off', () => {
    const off = state({ settings: { ...state().settings, routing: 'off', turnOutcome: 'off' } });
    assert.equal(
      sendsNothing(off, 'routing'),
      "Orca sends nothing: the plugin's Routing setting is off (Plugin tab).",
    );
    assert.equal(
      sendsNothing(off, 'turn-outcome'),
      "Orca sends nothing: the plugin's End of turn setting is off (Plugin tab).",
    );
    assert.equal(sendsNothing(state(), 'routing'), undefined);
  });
});

describe('variant helpers', () => {
  it('offers a Select only for two or more variants', () => {
    assert.deepEqual(variantOptions(state(), 'command-risk'), [
      { value: 'command-risk', label: 'command-risk' },
      { value: 'command-risk-binary', label: 'command-risk-binary' },
    ]);
    assert.deepEqual(variantOptions(state(), 'routing'), []);
  });

  it('shows the pick, else the active variant', () => {
    assert.equal(variantPicked(state(), 'command-risk', undefined), 'command-risk');
    assert.equal(
      variantPicked(state(), 'command-risk', 'command-risk-binary'),
      'command-risk-binary',
    );
    assert.equal(variantPicked(state(), 'routing', undefined), undefined);
  });

  it('hints with the description, nothing when empty or unknown', () => {
    assert.equal(variantHint(state(), 'command-risk', 'command-risk'), 'Three outcomes.');
    assert.equal(variantHint(state(), 'command-risk', 'command-risk-binary'), undefined);
    assert.equal(variantHint(state(), 'command-risk', undefined), undefined);
  });
});
