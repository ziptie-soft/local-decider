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
    { id: 'command-risk', mode: command, variants: [] },
    { id: 'routing', mode: routing, variants: [] },
    { id: 'turn-outcome', mode: turn, variants: [] },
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

const base = {
  mode: 'guard',
  askAction: 'pass',
  url: 'unix:~/.local/share/local-decider/gateway.sock',
  transport: 'socket',
  control: 'ok',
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

function answering(
  state: object,
  recentStats: object | null,
): { requests: Record<string, object | null> } {
  return {
    requests: {
      'ld.state': state,
      'ld.refresh': state,
      'ld.recent': recentStats,
    },
  };
}

export default defineCheck({
  'healthy': answering(healthy, recent(412, 9, 3)),
  'shadow': answering(shadow, recent(57, 4, 0)),
  'offline': answering(offline, null),
  'plugin tab': {
    ...answering(healthy, recent(412, 9, 3)),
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
  'decisions remote': {
    ...answering(remote, recent(412, 9, 3)),
    persisted: { plugin: { tab: 'decisions' } },
  },
});
