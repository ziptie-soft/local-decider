import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { after, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { parseIsolatedMcpArgs } from '../src/cli-isolated.ts';
import { UsageError } from '../src/cli-support.ts';
import { GGUF, ggufPath } from '../src/engines/llama/models.ts';
import { writeRecord } from '../src/engines/llama/verified.ts';
import { resolvePaths } from '../src/paths.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const FAKE = fileURLToPath(new URL('./fixtures/fake-llama-server.mjs', import.meta.url));
const NANO = 'd3-nano-q8_0';
const LITE = 'd3-lite-q8_0';
/** The shape of test/mcp.test.ts's; options in sorted order, as the wire request may sort them. */
const CLASSIFY_ARGS = {
  question: 'Which mood does this review have?',
  options: ['angry', 'calm', 'happy'],
  text: 'The keyboard is great.',
};
/** What the fake answers for CLASSIFY_ARGS: nano picks the first option, other models the last. */
const MARKER: Readonly<Record<string, string>> = { [NANO]: 'angry', [LITE]: 'happy' };

function refusal(args: readonly string[]): string {
  let message: string | undefined;
  assert.throws(
    () => parseIsolatedMcpArgs(args),
    (error: unknown) => {
      assert.ok(error instanceof UsageError, `not a UsageError: ${String(error)}`);
      message = error.message;
      return true;
    },
  );
  return message ?? '';
}

describe('parseIsolatedMcpArgs', () => {
  it('accepts --isolated alone and with every flag', () => {
    assert.deepEqual(parseIsolatedMcpArgs(['--isolated']), {
      engine: undefined,
      model: undefined,
      device: undefined,
      classify: false,
    });
    assert.deepEqual(
      parseIsolatedMcpArgs([
        '--isolated',
        '--classify',
        '--engine',
        'strands-decider',
        '--model',
        'd3-mini',
        '--device',
        'cpu',
      ]),
      { engine: 'strands-decider', model: 'd3-mini', device: 'cpu', classify: true },
    );
  });

  it('refuses bad flags with fixed messages', () => {
    assert.match(refusal(['--isolated', '--port', '1']), /Unknown option '--port'/);
    assert.equal(
      refusal(['--isolated', '--engine', 'fastflowlm', '--model', 'x']),
      '--engine must be strands-decider or llama-vulkan',
    );
    assert.equal(
      refusal(['--isolated', '--device', 'tpu', '--model', 'x']),
      '--device must be one of auto, cpu, mlx, mps, cuda',
    );
    assert.equal(
      refusal(['--isolated', '--engine', 'llama-vulkan']),
      '--engine and --device need --model',
    );
    assert.equal(refusal(['--isolated', '--device', 'cpu']), '--engine and --device need --model');
    assert.equal(
      refusal(['--isolated', '--engine', 'llama-vulkan', '--model', NANO, '--device', 'cpu']),
      '--device is not supported with llama-vulkan',
    );
    assert.equal(refusal(['--isolated', '--model', 'a b']), '--model is not a model id');
    assert.equal(refusal(['--isolated', '--model', 'x'.repeat(301)]), '--model is not a model id');
    assert.match(refusal(['--isolated', 'extra']), /Unexpected argument 'extra'/);
  });

  it('refuses a device for a model the llama-vulkan catalogue has, without --engine', () => {
    assert.equal(
      refusal(['--isolated', '--model', NANO, '--device', 'cpu']),
      '--device is not supported with llama-vulkan',
    );
    assert.equal(parseIsolatedMcpArgs(['--isolated', '--model', NANO]).model, NANO);
  });

  it('leaves a model id no catalogue has to the startup admission', () => {
    assert.deepEqual(
      parseIsolatedMcpArgs(['--isolated', '--engine', 'llama-vulkan', '--model', 'd3-missing']),
      { engine: 'llama-vulkan', model: 'd3-missing', device: undefined, classify: false },
    );
    assert.equal(refusal(['--isolated', '--model', 'bad\nid "x"']), '--model is not a model id');
  });
});

interface Setup {
  readonly home: string;
  readonly xdg: string;
  readonly fakeDir: string;
  readonly env: Record<string, string>;
}

function setup(extra: Readonly<Record<string, string>> = {}): Setup {
  const home = mkdtempSync(join(tmpdir(), 'ld-isolated-cli-'));
  const paths = resolvePaths({
    LOCAL_DECIDER_HOME: home,
    LOCAL_DECIDER_CONFIG_DIR: join(home, 'config'),
  });
  for (const id of [NANO, LITE]) {
    const path = ggufPath(paths, id);
    const pin = GGUF[id];
    assert.ok(path !== undefined && pin !== undefined);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'stub');
    writeRecord(path, pin.sha256, ['']);
  }
  const wrapper = join(home, 'bin', 'llama-server');
  mkdirSync(dirname(wrapper), { recursive: true });
  writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${FAKE}' "$@"\n`, {
    mode: 0o755,
  });
  mkdirSync(join(home, 'config'), { recursive: true });
  writeFileSync(
    join(home, 'config', 'config.yaml'),
    JSON.stringify({ engine: { type: 'llama-vulkan', model: LITE, binary: wrapper } }),
  );
  const xdg = mkdtempSync(join(tmpdir(), 'ld-isolated-xdg-'));
  const fakeDir = mkdtempSync(join(tmpdir(), 'ld-isolated-fake-'));
  return {
    home,
    xdg,
    fakeDir,
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: home,
      LOCAL_DECIDER_HOME: home,
      LOCAL_DECIDER_CONFIG_DIR: join(home, 'config'),
      XDG_RUNTIME_DIR: xdg,
      LLAMA_FAKE_DIR: fakeDir,
      HF_TOKEN: 'sentinel-hf',
      ...extra,
    },
  };
}

function cliArgs(model: string, extra: readonly string[] = []): string[] {
  return [
    '--conditions=source',
    CLI,
    'mcp',
    '--isolated',
    '--classify',
    '--engine',
    'llama-vulkan',
    '--model',
    model,
    ...extra,
  ];
}

/** Raw children a failed test may leave running; killed when the file ends. */
const spawned = new Set<ChildProcess>();
after(() => {
  for (const child of spawned) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

function rawSpawn(s: Setup, args: readonly string[]): ChildProcess & { stderrText: () => string } {
  const child = spawn(process.execPath, args, { env: s.env, stdio: ['pipe', 'pipe', 'pipe'] });
  spawned.add(child);
  let stderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  return Object.assign(child, { stderrText: () => stderr });
}

async function exitWithin(
  child: ChildProcess,
  ms: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  const exited = once(child, 'exit').then(([code, signal]) => ({
    code: code as number | null,
    signal: signal as NodeJS.Signals | null,
  }));
  const timeout = AbortSignal.timeout(ms);
  const timedOut = once(timeout, 'abort').then(() => {
    throw new Error(`child still running after ${String(ms)} ms`);
  });
  return Promise.race([exited, timedOut]);
}

function isolatedEntries(xdg: string): string[] {
  try {
    return readdirSync(join(xdg, 'local-decider')).filter((name) => name.startsWith('isolated-'));
  } catch {
    return [];
  }
}

interface FakeRecord {
  readonly pid: number;
  readonly alias: string;
  readonly env: Record<string, string | undefined>;
}

function fakeRecords(fakeDir: string): FakeRecord[] {
  return readdirSync(fakeDir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(join(fakeDir, name), 'utf8')) as FakeRecord);
}

function text(result: unknown): string {
  return (result as { content: { text: string }[] }).content[0]?.text ?? '';
}

async function connect(s: Setup, model: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: cliArgs(model),
    env: s.env,
    stderr: 'pipe',
  });
  (transport.stderr as Readable | null)?.resume();
  const client = new Client({ name: 'cli-isolated-test', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

async function classify(client: Client): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name: 'classify', arguments: CLASSIFY_ARGS });
  assert.notEqual(result['isError'], true, text(result));
  return JSON.parse(text(result)) as Record<string, unknown>;
}

async function assertAnswers(client: Client, model: string): Promise<void> {
  const view = await classify(client);
  assert.equal(view['failedOpen'], false);
  assert.equal(view['answer'], MARKER[model], JSON.stringify(view));
}

function frame(id: number | undefined, method: string, params: object = {}): string {
  return `${JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params })}\n`;
}

interface RawSession {
  /** Every non-empty stdout line so far. */
  readonly lines: string[];
  request(id: number, method: string, params?: object): Promise<Record<string, unknown>>;
  notify(method: string): void;
}

/** A line-based JSON-RPC client on a raw child's stdio. */
function rawSession(child: ChildProcess): RawSession {
  const lines: string[] = [];
  const waiting = new Map<unknown, (message: Record<string, unknown>) => void>();
  let buffered = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    buffered += chunk;
    const parts = buffered.split('\n');
    buffered = parts.pop() ?? '';
    for (const line of parts.filter((part) => part.trim() !== '')) {
      lines.push(line);
      const message = JSON.parse(line) as Record<string, unknown>;
      waiting.get(message['id'])?.(message);
    }
  });
  return {
    lines,
    request: async (id, method, params = {}) => {
      const answered = new Promise<Record<string, unknown>>((resolve) => waiting.set(id, resolve));
      child.stdin?.write(frame(id, method, params));
      return answered;
    },
    notify: (method) => void child.stdin?.write(frame(undefined, method)),
  };
}

async function initialize(session: RawSession): Promise<void> {
  await session.request(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'raw', version: '1.0.0' },
  });
  session.notify('notifications/initialized');
}

async function refused(
  args: readonly string[],
  expected = 2,
  options: { readonly closeStdin?: boolean } = {},
): Promise<{ stderr: string; stdout: string; s: Setup }> {
  const s = setup();
  const child = rawSpawn(s, ['--conditions=source', CLI, 'mcp', '--isolated', ...args]);
  if (options.closeStdin === true) child.stdin?.end();
  let stdout = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk;
  });
  const { code } = await exitWithin(child, 15_000);
  assert.equal(code, expected, child.stderrText());
  return { stderr: child.stderrText(), stdout, s };
}

describe(
  'mcp --isolated refuses before starting anything',
  { skip: process.platform === 'win32' },
  () => {
    it('an engine outside the isolated set, with exit 2', { timeout: 30_000 }, async () => {
      const { stderr, stdout, s } = await refused(['--engine', 'fastflowlm', '--model', 'x']);
      assert.equal(stderr, 'local-decider: --engine must be strands-decider or llama-vulkan\n');
      assert.equal(stdout, '');
      assert.deepEqual(isolatedEntries(s.xdg), []);
      assert.deepEqual(fakeRecords(s.fakeDir), []);
    });

    it(
      'a model the catalogue lacks, as an admission refusal with exit 1 and fixed text',
      { timeout: 30_000 },
      async () => {
        for (const engine of ['llama-vulkan', 'strands-decider']) {
          const { stderr, s } = await refused(['--engine', engine, '--model', 'd3-missing'], 1);
          assert.equal(stderr.split('\n', 1)[0], `local-decider: unknown ${engine} model`);
          assert.doesNotMatch(stderr, /invalid config/);
          assert.deepEqual(isolatedEntries(s.xdg), []);
          assert.deepEqual(fakeRecords(s.fakeDir), []);
        }
      },
    );

    it(
      'a device for an inferred llama-vulkan model, with exit 2',
      { timeout: 30_000 },
      async () => {
        const { stderr } = await refused(['--model', NANO, '--device', 'cpu']);
        assert.equal(stderr, 'local-decider: --device is not supported with llama-vulkan\n');
      },
    );

    it(
      'a refused model stops cleanly when stdin has already ended',
      { timeout: 30_000 },
      async () => {
        // d3-mini-q8_0 is in the catalogue but not installed in the setup.
        const args = ['--engine', 'llama-vulkan', '--model', 'd3-mini-q8_0'];
        const open = await refused(args, 1);
        assert.match(open.stderr, /^local-decider: /);
        const closed = await refused(args, 0, { closeStdin: true });
        assert.equal(closed.stdout, '');
        assert.deepEqual(isolatedEntries(closed.s.xdg), []);
        assert.deepEqual(fakeRecords(closed.s.fakeDir), []);
      },
    );

    it(
      'a refused model keeps exit 1 when the client closes on hearing of the failure',
      { timeout: 30_000 },
      async () => {
        const s = setup();
        const child = rawSpawn(s, [
          '--conditions=source',
          CLI,
          'mcp',
          '--isolated',
          '--engine',
          'llama-vulkan',
          '--model',
          'd3-mini-q8_0',
        ]);
        const session = rawSession(child);
        await initialize(session);
        // The answer (or the session ending first) is the failure; the client leaves at once.
        const exited = once(child, 'exit');
        await Promise.race([session.request(2, 'tools/call', { name: 'models' }), exited]);
        child.stdin?.end();
        const { code } = await exitWithin(child, 15_000);
        assert.equal(code, 1, child.stderrText());
        assert.match(child.stderrText(), /^local-decider: /);
        assert.deepEqual(isolatedEntries(s.xdg), []);
      },
    );
  },
);

const runnable = process.platform === 'linux' && process.arch === 'x64' && totalmem() >= 10e9;

describe('mcp --isolated over stdio', { skip: !runnable }, () => {
  it(
    'writes only MCP frames on stdout and lists the isolated tools',
    { timeout: 30_000 },
    async () => {
      const s = setup();
      const child = rawSpawn(s, cliArgs(NANO));
      const session = rawSession(child);
      await initialize(session);
      const list = (await session.request(2, 'tools/list')) as {
        result: { tools: { name: string }[] };
      };
      child.stdin?.end();
      for (const line of session.lines) {
        assert.equal((JSON.parse(line) as Record<string, unknown>)['jsonrpc'], '2.0');
      }
      const names = list.result.tools.map((tool) => tool.name);
      for (const name of ['decide', 'policies', 'classify', 'models', 'select_model']) {
        assert.ok(names.includes(name), `missing tool ${name} in ${names.join(', ')}`);
      }
      const { code } = await exitWithin(child, 10_000);
      assert.equal(code, 0, child.stderrText());
    },
  );

  it('answers with the selected model and switches it', { timeout: 30_000 }, async () => {
    const s = setup();
    const client = await connect(s, NANO);
    try {
      await assertAnswers(client, NANO);
      const listed = JSON.parse(text(await client.callTool({ name: 'models', arguments: {} }))) as {
        models: { model: string }[];
      };
      const ids = listed.models.map((entry) => entry.model);
      assert.ok(ids.includes(NANO) && ids.includes(LITE), ids.join(', '));
      const switched = await client.callTool({
        name: 'select_model',
        arguments: { engine: 'llama-vulkan', model: LITE },
      });
      assert.notEqual(switched['isError'], true, text(switched));
      const selected = JSON.parse(text(switched)) as { selected: { model: string } };
      assert.equal(selected.selected.model, LITE);
      await assertAnswers(client, LITE);
    } finally {
      await client.close();
    }
    for (const record of fakeRecords(s.fakeDir)) {
      assert.equal(record.env['HF_TOKEN'], undefined);
      assert.equal(record.env['LOCAL_DECIDER_HOME'], undefined);
      assert.equal(record.env['HF_HUB_OFFLINE'], '1');
    }
    assert.ok(fakeRecords(s.fakeDir).length >= 2);
  });

  it('keeps two sessions apart', { timeout: 30_000 }, async () => {
    const s = setup();
    const [client1, client2] = await Promise.all([connect(s, NANO), connect(s, LITE)]);
    try {
      await Promise.all([assertAnswers(client1, NANO), assertAnswers(client2, LITE)]);
      await client1.close();
      await assertAnswers(client2, LITE);
    } finally {
      await client1.close();
      await client2.close();
    }
  });

  it('stops cleanly when stdin ends before startup', { timeout: 30_000 }, async () => {
    const s = setup();
    const child = rawSpawn(s, cliArgs(NANO));
    child.stdin?.end();
    const { code } = await exitWithin(child, 5000);
    assert.equal(code, 0, child.stderrText());
    assert.deepEqual(isolatedEntries(s.xdg), []);
  });

  it('kills an engine that ignores SIGTERM when signalled', { timeout: 30_000 }, async () => {
    const s = setup({ LLAMA_FAKE_IGNORE_TERM: '1' });
    const child = rawSpawn(s, cliArgs(NANO));
    const session = rawSession(child);
    await initialize(session);
    const answer = (await session.request(3, 'tools/call', {
      name: 'classify',
      arguments: CLASSIFY_ARGS,
    })) as { result: unknown };
    const view = JSON.parse(text(answer.result)) as Record<string, unknown>;
    assert.equal(view['answer'], MARKER[NANO], child.stderrText());
    const [fake] = fakeRecords(s.fakeDir);
    assert.ok(fake !== undefined);
    child.kill('SIGTERM');
    await exitWithin(child, 2000);
    await sleep(500);
    assert.throws(() => process.kill(fake.pid, 0), { code: 'ESRCH' });
    assert.deepEqual(isolatedEntries(s.xdg), []);
  });
});
