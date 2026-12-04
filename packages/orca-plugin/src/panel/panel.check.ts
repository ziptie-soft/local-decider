/**
 * Named states for `orca plugin check` and `orca plugin shot --scenario`, with stand-in data only:
 * no real gateway, workspace or command reaches the panel. The listing screenshots in `images/`
 * are shot from these. Orca never loads this file.
 */
import { defineCheck } from 'orca/testing';

const settings = {
  timeoutMs: 1500,
  autoStart: true,
  autoInstall: false,
  preloadModel: true,
  routing: 'on',
  turnOutcome: 'on',
  statusBar: 'problems',
  gatewayUrl: '',
};

function decisionRows(command: string, routing: string, turn: string): object[] {
  return [
    { id: 'command-risk', mode: command, variants: [], selection: null },
    { id: 'routing', mode: routing, variants: [], selection: null },
    { id: 'turn-outcome', mode: turn, variants: [], selection: null },
  ];
}

function variantRows(): object[] {
  const [command, routing, turn] = decisionRows('act', 'act', 'act') as [object, object, object];
  return [
    {
      ...command,
      variant: 'command-risk',
      variants: [
        { id: 'command-risk', description: 'Three outcomes: allow, ask, deny.' },
        { id: 'command-risk-binary', description: 'Two outcomes: allow or ask.' },
      ],
    },
    {
      ...routing,
      variant: 'routing',
      variants: [
        { id: 'routing', description: 'Picks a preset by task kind.' },
        { id: 'routing-budget', description: 'Prefers cheaper presets.' },
      ],
    },
    turn,
  ];
}

const modelsView = {
  active: {
    engine: 'strands',
    model: 'kev-0.8b',
    label: 'Kev 0.8B',
    device: 'cpu',
    state: 'ready',
    selectionMode: 'auto',
    lifecycle: 'lazy',
    idleUnloadMinutes: 15,
  },
  switchable: true,
  recommendation: {
    engine: 'strands',
    model: 'kev-0.8b',
    label: 'Kev 0.8B',
    reason: 'fits in 4 GB of memory',
  },
  models: [
    {
      engine: 'strands',
      id: 'kev-0.8b',
      label: 'Kev 0.8B',
      memoryGb: 1.5,
      installed: true,
      fits: true,
      recommended: true,
    },
    {
      engine: 'strands',
      id: 'kev-2b',
      label: 'Kev 2B',
      memoryGb: 3.2,
      installed: true,
      fits: true,
      recommended: false,
    },
    {
      engine: 'llama-cpp',
      id: 'qwen-4b',
      label: 'Qwen 4B',
      memoryGb: 5,
      installed: false,
      fits: true,
      recommended: false,
    },
    {
      engine: 'llama-cpp',
      id: 'qwen-32b',
      label: 'Qwen 32B',
      memoryGb: 40,
      installed: false,
      fits: false,
      recommended: false,
    },
  ],
  engines: [
    { id: 'strands', label: 'Strands Decider', devices: ['cpu'] },
    { id: 'llama-cpp', label: 'llama.cpp', devices: ['cpu', 'gpu'] },
  ],
  downloads: [],
};

const base = {
  mode: 'guard',
  askAction: 'pass',
  url: 'unix:~/.local/share/local-decider/gateway.sock',
  transport: 'socket',
  control: 'ok',
  cli: { command: "'/usr/bin/node' '/opt/local-decider/dist/cli.js'" },
  token: { source: 'none', storage: 'os-keyring', sent: false },
  settings,
};

const healthy = {
  ...base,
  health: 'ok',
  gatewayMode: 'act',
  routingMode: 'act',
  turnOutcomeMode: 'act',
  decisions: decisionRows('act', 'act', 'act'),
  gateway: {
    status: 'ok',
    version: '3.5.0',
    engine: 'strands-decider',
    model: 'strands-decider-2B-qwen3.5',
    engineState: 'ready',
    p50Ms: 412,
    p95Ms: 688,
  },
  lastDecision: 'ask (cr-7f3a91)',
  lastRoute: 'route:code → claude/sonnet (effort medium)',
};

const offline = {
  ...base,
  health: 'offline',
  gatewayMode: 'unknown',
  routingMode: 'unknown',
  turnOutcomeMode: 'unknown',
  decisions: decisionRows('unknown', 'unknown', 'unknown'),
  launch: 'not-installed: no local-decider gateway found on PATH',
};

const youngReleaseState = {
  ...offline,
  launch: 'too-new: the pinned gateway release is younger than 72 hours',
  settings: { ...settings, autoInstall: true },
};

const shadow = {
  ...healthy,
  gatewayMode: 'shadow',
  routingMode: 'shadow',
  turnOutcomeMode: 'shadow',
  decisions: decisionRows('shadow', 'shadow', 'shadow'),
  lastDecision: 'allow (cr-2c81d0)',
  lastRoute: 'route:docs (shadow, not applied)',
};

const remote = {
  ...healthy,
  control: 'remote',
  url: 'https://decider.example.com',
  transport: 'tcp',
  settings: { ...settings, routing: 'off' },
};

function recent(decisions: number, ask: number, deny: number): object {
  return {
    stats: { decisions, enforced: decisions, actions: { ask, deny }, errors: 0, busy: 0 },
    window: 'last-24h',
    fetchedAt: 0,
  };
}

const statsBundle = {
  commandRisk: { decisions: 412, enforced: 412, actions: { ask: 9, deny: 3 }, errors: 0, busy: 0 },
  routing: {
    decisions: 96,
    enforced: 80,
    actions: { 'route:fast': 12 },
    errors: 0,
    busy: 0,
    savedUsd: 1.5,
  },
  turnOutcome: {
    decisions: 40,
    enforced: 40,
    actions: { done: 31, blocked: 9 },
    errors: 0,
    busy: 0,
  },
};

function answering(
  state: object,
  recentStats: object | null,
  models: object | null = null,
  presets: object | null = null,
  benchmark: object | null = null,
): { requests: Record<string, object | null> } {
  return {
    requests: {
      'ld.state': state,
      'ld.refresh': state,
      'ld.recent': recentStats,
      'ld.stats': statsBundle,
      'ld.models': models,
      'ld.presets': presets,
      'ld.benchmark': benchmark,
    },
  };
}

const benchmarkIdle = {
  state: 'idle',
  total: 0,
  completed: 0,
  etaSeconds: null,
  current: null,
  targets: [],
  restoredOk: null,
  restoreError: null,
  preview: { total: 6, etaSeconds: 240 },
};

const benchmarkTargets = [
  {
    engine: 'strands',
    model: 'kev-0.8b',
    device: 'cpu',
    label: 'kev-0.8b',
    p50Ms: 180,
    error: null,
  },
  {
    engine: 'strands',
    model: 'kev-0.8b',
    device: 'gpu',
    label: 'kev-0.8b',
    p50Ms: 95,
    error: null,
  },
  {
    engine: 'llama-cpp',
    model: 'qwen-4b',
    device: null,
    label: 'qwen-4b',
    p50Ms: 410,
    error: null,
  },
];

const presetsView = {
  presets: [
    {
      preset: 'fast',
      claude: 'claude/haiku',
      codex: 'codex/gpt-6.1',
      thinking: 'low',
      editable: true,
    },
    { preset: 'balanced', claude: 'claude/sonnet', editable: true },
    { preset: 'premium', codex: 'codex/gpt-6.1', thinking: 'xhigh', editable: true },
    { preset: 'many', claude: 'claude/a', editable: false },
  ],
};

export default defineCheck({
  'healthy': answering(healthy, recent(412, 9, 3)),
  'shadow': answering(shadow, recent(57, 4, 0)),
  'offline': answering(offline, null),
  'plugin tab': {
    ...answering(healthy, recent(412, 9, 3)),
    persisted: { plugin: { tab: 'plugin' } },
  },
  'young release': answering(youngReleaseState, null),
  'cli missing': {
    ...answering({ ...healthy, cli: { missing: { version: '3.4.0' } } }, recent(412, 9, 3)),
    persisted: { plugin: { tab: 'plugin' } },
  },
  'plugin settings': {
    ...answering(
      {
        ...healthy,
        mode: 'off',
        askAction: 'deny',
        settings: {
          ...settings,
          autoInstall: true,
          statusBar: 'always',
          gatewayUrl: 'https://decider.example.com',
        },
      },
      recent(412, 9, 3),
    ),
    persisted: { plugin: { tab: 'plugin' } },
    settings: {
      mode: 'off',
      askAction: 'deny',
      statusBar: 'always',
      gatewayUrl: 'https://decider.example.com',
      timeoutMs: 1500,
      autoInstall: true,
    },
  },
  'decisions': {
    ...answering(healthy, recent(412, 9, 3)),
    persisted: { plugin: { tab: 'decisions' } },
  },
  'decisions variants': {
    ...answering({ ...healthy, decisions: variantRows() }, recent(412, 9, 3)),
    persisted: { plugin: { tab: 'decisions' } },
  },
  'decisions own model': {
    ...answering(
      {
        ...healthy,
        decisions: [
          { id: 'command-risk', mode: 'act', variants: [], selection: null },
          {
            id: 'routing',
            mode: 'act',
            variants: [],
            selection: { engine: 'llamacpp', model: 'kev-0.8b' },
            selectionStatus: 'active',
          },
          {
            id: 'turn-outcome',
            mode: 'act',
            variants: [],
            selection: { engine: 'llamacpp', model: 'kev-0.8b' },
            selectionStatus: 'unavailable',
            selectionReason: 'llamacpp is not available',
          },
        ],
      },
      recent(412, 9, 3),
      modelsView,
    ),
    persisted: { plugin: { tab: 'decisions' } },
  },
  'routing presets': {
    ...answering(healthy, recent(412, 9, 3), modelsView, presetsView),
    persisted: { plugin: { tab: 'decisions' } },
  },
  'routing presets remote': {
    ...answering(remote, recent(412, 9, 3), null, {
      unavailable: 'Needs a local gateway: run the local-decider CLI on the gateway host.',
    }),
    persisted: { plugin: { tab: 'decisions' } },
  },
  'decisions remote': {
    ...answering(remote, recent(412, 9, 3)),
    persisted: { plugin: { tab: 'decisions' } },
  },
  'models': {
    ...answering(healthy, recent(412, 9, 3), modelsView, null, benchmarkIdle),
    persisted: { plugin: { tab: 'models' } },
  },
  'models custom idle': {
    ...answering(healthy, recent(412, 9, 3), {
      ...modelsView,
      active: { ...modelsView.active, lifecycle: 'lazy', idleUnloadMinutes: 7 },
    }),
    persisted: { plugin: { tab: 'models' } },
  },
  'models default manual': {
    ...answering(healthy, recent(412, 9, 3), {
      ...modelsView,
      active: { ...modelsView.active, selectionMode: 'manual' },
    }),
    persisted: { plugin: { tab: 'models' } },
  },
  'models downloading': {
    ...answering(healthy, recent(412, 9, 3), {
      ...modelsView,
      downloads: [
        { engine: 'llama-cpp', model: 'qwen-4b', state: 'running', progress: 0.42, error: null },
      ],
    }),
    persisted: { plugin: { tab: 'models' } },
  },
  'benchmark running': {
    ...answering(healthy, recent(412, 9, 3), modelsView, null, {
      ...benchmarkIdle,
      state: 'running',
      total: 6,
      completed: 3,
      etaSeconds: 120,
      current: 'qwen-4b',
      targets: benchmarkTargets.slice(0, 2),
    }),
    persisted: { plugin: { tab: 'models' } },
  },
  'benchmark done': {
    ...answering(healthy, recent(412, 9, 3), modelsView, null, {
      ...benchmarkIdle,
      state: 'done',
      total: 3,
      completed: 3,
      targets: benchmarkTargets,
      restoredOk: false,
      restoreError: 'the model failed to load',
    }),
    persisted: { plugin: { tab: 'models' } },
  },
  'models remote': {
    ...answering(remote, recent(412, 9, 3), {
      unavailable: 'Needs a local gateway: run the local-decider CLI on the gateway host.',
    }),
    persisted: { plugin: { tab: 'models' } },
  },
});
