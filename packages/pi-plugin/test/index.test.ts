import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createExtension, FLAG_NAME, PI_GUIDE_URL, STATUS_KEY } from '../extension/index.ts';
import type {
  PiAPI,
  PiCommandOptions,
  PiContext,
  PiFlagOptions,
  PiProviderConfig,
} from '../extension/pi-types.ts';

type AnyHandler = (event: unknown, ctx: PiContext) => unknown;

interface Fake {
  pi: PiAPI;
  handlers: Map<string, AnyHandler>;
  flags: Map<string, PiFlagOptions>;
  commands: Map<string, PiCommandOptions>;
  providers: Map<string, PiProviderConfig>;
  flagValue: { current: string | undefined };
}

function fakePi(): Fake {
  const handlers = new Map<string, AnyHandler>();
  const flags = new Map<string, PiFlagOptions>();
  const commands = new Map<string, PiCommandOptions>();
  const providers = new Map<string, PiProviderConfig>();
  const flagValue: { current: string | undefined } = { current: undefined };
  const pi: PiAPI = {
    on: ((name: string, handler: AnyHandler) => {
      handlers.set(name, handler);
      return () => {};
    }) as PiAPI['on'],
    registerFlag: (name, options) => void flags.set(name, options),
    getFlag: () => flagValue.current,
    registerCommand: (name, options) => void commands.set(name, options),
    registerProvider: (name, config) => void providers.set(name, config),
  };
  return { pi, handlers, flags, commands, providers, flagValue };
}

interface Ui {
  ctx: PiContext;
  notes: { message: string; level: string | undefined }[];
  status: (string | undefined)[];
}

function fakeCtx(): Ui {
  const notes: Ui['notes'] = [];
  const status: Ui['status'] = [];
  const ctx = {
    ui: {
      notify: (message: string, level?: string) => void notes.push({ message, level }),
      setStatus: (key: string, text: string | undefined) => {
        assert.equal(key, STATUS_KEY);
        status.push(text);
      },
      select: async () => undefined,
    },
    mode: 'tui',
    hasUI: true,
    cwd: '/tmp',
    sessionManager: {
      getSessionId: () => 's1',
      getCwd: () => '/tmp',
      buildContextEntries: () => [],
    },
  } as unknown as PiContext;
  return { ctx, notes, status };
}

/** A `/health` body to answer with, beyond plain ok/down. */
type Body = Record<string, unknown>;

/** Answers by path, e.g. `/v1/doctor`, before the `/health` body. */
type Routes = Record<string, { status: number; body: unknown }>;

interface Sent {
  path: string;
  method: string;
  control: string | null;
  body: unknown;
}

function fetchStub(
  ok: boolean | 'down' | Body,
  routes: Routes = {},
  sent: Sent[] = [],
): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const stub = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
    const path = new URL(calls.at(-1) ?? '').pathname;
    const route = routes[path];
    if (route !== undefined) {
      sent.push({
        path,
        method: init?.method ?? 'GET',
        control: new Headers(init?.headers).get('x-local-decider-control'),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return new Response(JSON.stringify(route.body), { status: route.status });
    }
    if (ok === false) throw new Error('down');
    const body = typeof ok === 'object' ? ok : { status: ok === 'down' ? 'down' : 'ok' };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return { fetch: stub, calls };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Setup {
  fake: Fake;
  net: { fetch: typeof fetch; calls: string[] };
  ui: Ui;
  launches: () => number;
}

function setup(
  env: Record<string, string> = {},
  ok: boolean | 'down' | Body = true,
  routes: Routes = {},
  sent: Sent[] = [],
): Setup {
  const fake = fakePi();
  const net = fetchStub(ok, routes, sent);
  let launches = 0;
  createExtension({
    env,
    fetch: net.fetch,
    platform: 'linux',
    now: () => 0,
    launch: async () => {
      launches++;
      return { ok: false, status: 'not-installed', message: 'gateway not installed' };
    },
  })(fake.pi);
  return { fake, net, ui: fakeCtx(), launches: () => launches };
}

async function start(s: Setup): Promise<void> {
  await s.fake.handlers.get('session_start')?.(
    { type: 'session_start', reason: 'startup' },
    s.ui.ctx,
  );
  await tick();
}

function run(s: Setup, args: string): unknown {
  return s.fake.commands.get('local-decider')?.handler(args, s.ui.ctx);
}

test('registration: flag, tool_call, command, provider, no network', () => {
  const realFetch = globalThis.fetch;
  let called = 0;
  globalThis.fetch = () => {
    called++;
    throw new Error('network');
  };
  try {
    const fake = fakePi();
    createExtension({ env: {} })(fake.pi);
    assert.equal(fake.flags.get(FLAG_NAME)?.type, 'string');
    assert.ok(fake.handlers.has('tool_call'));
    assert.ok(fake.handlers.has('session_start'));
    assert.ok(fake.handlers.has('session_shutdown'));
    assert.ok(fake.commands.has('local-decider'));
    assert.ok(fake.providers.has('local-decider'));
    assert.equal(called, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('session_start sets status and checks health in the background', async () => {
  const s = setup();
  await start(s);
  assert.deepEqual(s.ui.status, ['ld: guard']);
  assert.deepEqual(s.net.calls, ['http://127.0.0.1:8765/health']);
  assert.equal(s.ui.notes.length, 0);
});

test('invalid mode env warns and turns off', async () => {
  const s = setup({ LOCAL_DECIDER_PI_MODE: 'bogus' });
  await start(s);
  assert.equal(s.ui.notes[0]?.level, 'warning');
  assert.match(s.ui.notes[0]?.message ?? '', /invalid value/);
  assert.deepEqual(s.ui.status, ['ld: off']);
});

test('the flag is read at session_start', async () => {
  const s = setup();
  s.fake.flagValue.current = 'approve';
  await start(s);
  assert.deepEqual(s.ui.status, ['ld: approve']);
});

test('health failure sets ld: offline', async () => {
  const s = setup({}, false);
  await start(s);
  assert.deepEqual(s.ui.status, ['ld: guard', 'ld: starting', 'ld: offline']);
  assert.equal(s.launches(), 1);
  await run(s, '');
  assert.match(s.ui.notes.at(-1)?.message ?? '', /gateway offline/);
});

test('shows the setup guide once after repeated failing health checks in one session', async () => {
  const s = setup({}, false);
  await start(s);
  await start(s);
  const guideNotes = s.ui.notes.filter(
    (note) => note.level === 'warning' && note.message.includes(`Setup guide: ${PI_GUIDE_URL}`),
  );
  assert.equal(guideNotes.length, 1);
});

test('shows the setup guide again after a new session starts', async () => {
  const s = setup({}, false);
  await start(s);
  await s.fake.handlers.get('session_shutdown')?.(
    { type: 'session_shutdown', reason: 'new' },
    s.ui.ctx,
  );
  await start(s);
  const guideNotes = s.ui.notes.filter(
    (note) => note.level === 'warning' && note.message.includes(`Setup guide: ${PI_GUIDE_URL}`),
  );
  assert.equal(guideNotes.length, 2);
});

test('a reachable gateway with status down reports ld: down', async () => {
  const s = setup({}, 'down');
  await start(s);
  assert.deepEqual(s.ui.status, ['ld: guard', 'ld: starting', 'ld: down']);
  assert.equal(s.launches(), 1);
});

test('automatic launch is attempted at most once per pi process', async () => {
  const s = setup({}, false);
  await start(s);
  await s.fake.handlers.get('session_shutdown')?.(
    { type: 'session_shutdown', reason: 'new' },
    s.ui.ctx,
  );
  await start(s);
  assert.equal(s.launches(), 1);
});

test('command without args reports state and never the token', async () => {
  const s = setup({ LOCAL_DECIDER_TOKEN: 'sekret-token' });
  await start(s);
  await run(s, '');
  const message = s.ui.notes.at(-1)?.message ?? '';
  assert.equal(
    message,
    'local-decider: mode guard · http://127.0.0.1:8765 · gateway ok · last decision none',
  );
  assert.ok(!message.includes('sekret'));
});

test('describe includes the setup guide offline and omits it when the gateway is ok', async () => {
  const offline = setup({}, false);
  await start(offline);
  await run(offline, '');
  assert.ok((offline.ui.notes.at(-1)?.message ?? '').includes(`setup guide ${PI_GUIDE_URL}`));

  const healthy = setup();
  await start(healthy);
  await run(healthy, '');
  assert.ok(!(healthy.ui.notes.at(-1)?.message ?? '').includes(PI_GUIDE_URL));
});

test('command mode sets an override; invalid and unknown input notify', async () => {
  const s = setup();
  await start(s);
  await run(s, 'mode approve');
  assert.equal(s.ui.status.at(-1), 'ld: approve');
  await run(s, 'mode off');
  assert.equal(s.ui.status.at(-1), 'ld: off');
  await run(s, 'mode nope');
  assert.equal(s.ui.notes.at(-1)?.level, 'warning');
  assert.equal(s.ui.status.at(-1), 'ld: off');
  await run(s, 'frobnicate');
  assert.match(s.ui.notes.at(-1)?.message ?? '', /usage/);
});

test('/local-decider start retries the launcher and reports its result', async () => {
  const s = setup();
  await run(s, 'start');
  assert.equal(s.launches(), 1);
  assert.match(s.ui.notes.at(-1)?.message ?? '', /gateway not installed/);
});

test('session_shutdown clears the override', async () => {
  const s = setup();
  await start(s);
  await run(s, 'mode off');
  await s.fake.handlers.get('session_shutdown')?.(
    { type: 'session_shutdown', reason: 'new' },
    s.ui.ctx,
  );
  await start(s);
  assert.equal(s.ui.status.at(-1), 'ld: guard');
});

test('tool_call in off mode allows without calling the gateway', async () => {
  const s = setup({ LOCAL_DECIDER_PI_MODE: 'off' });
  const result = await s.fake.handlers.get('tool_call')?.(
    { type: 'tool_call', toolCallId: 'c1', toolName: 'bash', input: { command: 'ls' } },
    s.ui.ctx,
  );
  assert.equal(result, undefined);
  assert.equal(s.net.calls.length, 0);
});

test('UI errors never escape a handler', async () => {
  const s = setup();
  const broken = {
    ...s.ui.ctx,
    ui: {
      notify: () => {
        throw new Error('ui');
      },
      setStatus: () => {
        throw new Error('ui');
      },
    },
  } as unknown as PiContext;
  await s.fake.handlers.get('session_start')?.(
    { type: 'session_start', reason: 'startup' },
    broken,
  );
  await s.fake.commands.get('local-decider')?.handler('mode guard', broken);
});

const ENGINE_ERROR = {
  kind: 'unknown-option',
  message: 'strands-decider rejected --no-batch-tune, which engine.extraArgs in config.yaml adds',
  hint: 'remove --no-batch-tune from engine.extraArgs in /Users/x/.config/local-decider/config.yaml; or upgrade strands-decider 0.3.1.dev2 -> 0.5.0: local-decider engine install',
  command: 'local-decider engine install',
  flagSource: 'config',
};
const ISSUE =
  'strands-decider rejected --no-batch-tune, which engine.extraArgs in config.yaml adds. Fix: remove --no-batch-tune from engine.extraArgs in /Users/x/.config/local-decider/config.yaml; or upgrade strands-decider 0.3.1.dev2 -> 0.5.0: local-decider engine install';

test('a down gateway with an engine error shows why and the fix', async () => {
  const s = setup({}, { status: 'down', engineState: 'failed', engineError: ENGINE_ERROR });
  await start(s);
  assert.deepEqual(s.ui.status, ['ld: guard', 'ld: starting', 'ld: down']);
  const guide = s.ui.notes.find((note) => note.level === 'warning');
  assert.equal(
    guide?.message,
    `local-decider: gateway is down: ${ISSUE}. Setup guide: ${PI_GUIDE_URL}`,
  );
  await run(s, '');
  assert.equal(
    s.ui.notes.at(-1)?.message,
    `local-decider: mode guard · http://127.0.0.1:8765 · gateway down · engine: ${ISSUE} · last decision none · setup guide ${PI_GUIDE_URL}`,
  );
});

test('a warning on an ok gateway stays ok and appears only in the state report', async () => {
  const s = setup(
    {},
    {
      status: 'ok',
      engineWarnings: [
        {
          kind: 'outdated-engine',
          message: 'strands-decider 0.3.1 is older than 0.5.0',
          command: 'local-decider engine install',
        },
      ],
    },
  );
  await start(s);
  assert.deepEqual(s.ui.status, ['ld: guard']);
  assert.equal(s.ui.notes.length, 0);
  await run(s, '');
  assert.equal(
    s.ui.notes.at(-1)?.message,
    'local-decider: mode guard · http://127.0.0.1:8765 · gateway ok · engine: strands-decider 0.3.1 is older than 0.5.0. Fix: run local-decider engine install · last decision none',
  );
});

test('an older gateway with only a detail reports as before', async () => {
  const s = setup({}, { status: 'down', engineState: 'failed', detail: 'engine exited' });
  await start(s);
  assert.equal(
    s.ui.notes.find((note) => note.level === 'warning')?.message,
    `local-decider: gateway not installed. Setup guide: ${PI_GUIDE_URL}`,
  );
  await run(s, '');
  assert.equal(
    s.ui.notes.at(-1)?.message,
    `local-decider: mode guard · http://127.0.0.1:8765 · gateway down · last decision none · setup guide ${PI_GUIDE_URL}`,
  );
});

const CONTROL = 'c'.repeat(43);

/** A config directory holding the gateway's control token. */
function controlEnv(): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), 'ld-pi-'));
  writeFileSync(join(dir, 'control-token'), `${CONTROL}\n`);
  return { LOCAL_DECIDER_CONFIG_DIR: dir };
}

const ACTIONS = [
  {
    id: 'remove-extra-arg:--no-batch-tune',
    label: 'Remove --no-batch-tune',
    description: 'Drop it from engine.extraArgs.',
  },
  { id: 'upgrade-engine', label: 'Upgrade engine' },
];

test('a down gateway that offers fixes names them in the guide and the state report', async () => {
  const s = setup(
    {},
    { status: 'down', engineState: 'failed', engineError: ENGINE_ERROR, engineActions: ACTIONS },
  );
  await start(s);
  const fixes =
    'fix: /local-decider fix remove-extra-arg:--no-batch-tune · fix: /local-decider fix upgrade-engine';
  assert.equal(
    s.ui.notes.find((note) => note.level === 'warning')?.message,
    `local-decider: gateway is down: ${ISSUE}. Setup guide: ${PI_GUIDE_URL} · ${fixes}`,
  );
  await run(s, '');
  assert.equal(
    s.ui.notes.at(-1)?.message,
    `local-decider: mode guard · http://127.0.0.1:8765 · gateway down · engine: ${ISSUE} · ${fixes} · last decision none · setup guide ${PI_GUIDE_URL}`,
  );
});

test('/local-decider doctor prints findings, fixes, the log tail and the offered fixes', async () => {
  const sent: Sent[] = [];
  const doctor = {
    findings: [
      { level: 'error', message: 'strands-decider rejected --no-batch-tune.', fix: 'remove it' },
      { level: 'warn', message: 'strands-decider 0.3.1 is older than 0.5.0' },
    ],
    log: Array.from({ length: 20 }, (_, i) => `log ${String(i)}`),
    actions: ACTIONS,
  };
  const s = setup(controlEnv(), true, { '/v1/doctor': { status: 200, body: doctor } }, sent);
  await run(s, 'doctor');
  assert.deepEqual(sent, [
    { path: '/v1/doctor', method: 'GET', control: CONTROL, body: undefined },
  ]);
  const text = s.ui.notes.at(-1)?.message ?? '';
  assert.equal(s.ui.notes.at(-1)?.level, 'info');
  const lines = text.split('\n');
  assert.deepEqual(lines.slice(0, 4), [
    'local-decider doctor:',
    'error: strands-decider rejected --no-batch-tune. Fix: remove it',
    'warn: strands-decider 0.3.1 is older than 0.5.0.',
    'Engine log:',
  ]);
  assert.equal(lines[4], '  log 8');
  assert.equal(lines[15], '  log 19');
  assert.deepEqual(lines.slice(16), [
    'Fixes:',
    '  /local-decider fix remove-extra-arg:--no-batch-tune: Remove --no-batch-tune (Drop it from engine.extraArgs.)',
    '  /local-decider fix upgrade-engine: Upgrade engine',
  ]);
  assert.ok(!text.includes(CONTROL));
});

test('/local-decider doctor says when there are no problems', async () => {
  const empty = { findings: [], log: [], actions: [] };
  const s = setup(controlEnv(), true, { '/v1/doctor': { status: 200, body: empty } });
  await run(s, 'doctor');
  assert.equal(s.ui.notes.at(-1)?.message, 'local-decider doctor:\nNo engine problems found.');
});

test('/local-decider doctor on an older gateway points to the CLI', async () => {
  const s = setup(controlEnv(), true, { '/v1/doctor': { status: 404, body: { error: 'x' } } });
  await run(s, 'doctor');
  assert.equal(
    s.ui.notes.at(-1)?.message,
    'local-decider: this gateway version has no diagnostics; run `local-decider doctor` in a terminal',
  );
});

test('/local-decider doctor without the control token sends nothing', async () => {
  const sent: Sent[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'ld-pi-'));
  const s = setup(
    { LOCAL_DECIDER_CONFIG_DIR: dir },
    true,
    { '/v1/doctor': { status: 200, body: {} } },
    sent,
  );
  await run(s, 'doctor');
  assert.deepEqual(sent, []);
  assert.match(s.ui.notes.at(-1)?.message ?? '', /control token/);
});

test('/local-decider fix posts the id with the control token and prints the message', async () => {
  const sent: Sent[] = [];
  const s = setup(
    controlEnv(),
    true,
    {
      '/v1/engine/fix': { status: 200, body: { message: 'Removed --no-batch-tune; restarting.' } },
    },
    sent,
  );
  await run(s, 'fix remove-extra-arg:--no-batch-tune');
  assert.deepEqual(sent, [
    {
      path: '/v1/engine/fix',
      method: 'POST',
      control: CONTROL,
      body: { action: 'remove-extra-arg:--no-batch-tune' },
    },
  ]);
  const note = s.ui.notes.find((n) => n.message.includes('Removed'));
  assert.deepEqual(note, {
    message: 'local-decider: Removed --no-batch-tune; restarting.',
    level: 'info',
  });
});

test('/local-decider fix shows a 409 and refuses a malformed id without sending it', async () => {
  const sent: Sent[] = [];
  const s = setup(
    controlEnv(),
    true,
    { '/v1/engine/fix': { status: 409, body: { error: 'upgrade-engine is not offered now' } } },
    sent,
  );
  await run(s, 'fix upgrade-engine');
  assert.ok(
    s.ui.notes.some(
      (n) =>
        n.message ===
          'local-decider: fix upgrade-engine failed: upgrade-engine is not offered now' &&
        n.level === 'warning',
    ),
  );
  sent.length = 0;
  await run(s, 'fix ../etc;rm');
  assert.deepEqual(sent, []);
  assert.match(s.ui.notes.at(-1)?.message ?? '', /is not a fix id/);
  await run(s, 'fix');
  assert.match(s.ui.notes.at(-1)?.message ?? '', /usage: .*doctor\|fix <id>/);
});
