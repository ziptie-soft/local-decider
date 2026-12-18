/**
 * A real gateway for client contract tests, exported as `@ziptie-soft/local-decider/testing`:
 * `startGateway` on loopback port 0 with a scripted engine, the bundled default policies, and a
 * temp data and config directory (so a temp SQLite log and control token). The gateway never
 * imports this module.
 */
import type { SystemOneRequest, SystemOneResponse } from '@ziptie-soft/local-decider-core';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfig } from './config.ts';
import type { EngineCounters } from './counters.ts';
import type { Engine, EngineHealth, EngineState } from './engines/types.ts';
import { resolvePaths, type Paths } from './paths.ts';
import { startGateway } from './runtime.ts';
import { gatewaySocketPath } from './socket-path.ts';
import { GATEWAY_VERSION } from './version.ts';

type Responder = (
  request: SystemOneRequest,
  signal: AbortSignal,
) => Promise<SystemOneResponse> | SystemOneResponse;

/** Answers every choice question with the option of highest `probs` (0 for unlisted options). */
function choiceResponse(
  request: SystemOneRequest,
  probs: Readonly<Record<string, number>>,
): SystemOneResponse {
  const answers: Record<string, SystemOneResponse['answers'][string]> = {};
  for (const [id, q] of Object.entries(request.questions)) {
    if (q.type === 'choice') {
      const options = Object.keys(q.criteria);
      const p = Object.fromEntries(options.map((o) => [o, probs[o] ?? 0]));
      const choice = options.reduce((a, b) => ((p[b] ?? 0) > (p[a] ?? 0) ? b : a));
      answers[id] = { type: 'choice', choice, probabilities: p };
    }
  }
  return { model: 'fake-model', answers };
}

/** Scripted engine: answers every choice question with `probs` (or a custom responder). */
export class FakeEngine implements Engine {
  id: string = 'fake';
  model: string = 'fake-model';
  state: EngineState = 'ready';
  readonly requests: SystemOneRequest[] = [];
  inFlight = 0;
  maxInFlight = 0;
  /** Requests answered at once, as an engine with `--max-concurrency` reports. */
  concurrency: number | undefined = undefined;
  respond: Responder;
  /** Replaced in tests that need restart and hang totals. */
  counters: () => EngineCounters = () => ({ engineRestarts: 0, engineHangs: 0 });

  constructor(probs: Record<string, number> = {}) {
    this.respond = (request) => choiceResponse(request, probs);
  }

  /** Answer later requests with these choice probabilities. */
  answer(probs: Readonly<Record<string, number>>): void {
    this.respond = (request) => choiceResponse(request, probs);
  }

  async start(): Promise<void> {}

  health(): EngineHealth {
    return { state: this.state, model: this.model };
  }

  async decide(request: SystemOneRequest, signal: AbortSignal): Promise<SystemOneResponse> {
    this.requests.push(request);
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      return await this.respond(request, signal);
    } finally {
      this.inFlight -= 1;
    }
  }

  async stop(): Promise<void> {
    this.state = 'stopped';
  }
}

export interface TestGatewayOptions {
  /**
   * Settings over the defaults, as config.yaml holds them, e.g.
   * `{ policies: { 'command-risk': { mode: 'act' } } }`. Host and port are always loopback and 0.
   */
  readonly config?: Readonly<Record<string, unknown>>;
  /** Require this bearer token, as `LOCAL_DECIDER_TOKEN` does for a real gateway. */
  readonly token?: string;
  /** The engine's first choice probabilities (see `TestGateway.answer`). */
  readonly answer?: Readonly<Record<string, number>>;
}

export interface TestGateway {
  /** `http://127.0.0.1:<port>`. */
  readonly url: string;
  /**
   * The Unix socket a default-endpoint client finds from `env` (`<LOCAL_DECIDER_HOME>/run/gateway.sock`);
   * null when the gateway fell back to TCP only (Windows).
   */
  readonly socket: string | null;
  /** The version `/health` reports. */
  readonly version: string;
  /** The data and config directories, under one temp directory that `close` removes. */
  readonly paths: Paths;
  /**
   * Environment that points a client at these directories (`LOCAL_DECIDER_HOME`,
   * `LOCAL_DECIDER_CONFIG_DIR`), where it finds the control token and the Unix socket.
   */
  readonly env: Readonly<Record<string, string>>;
  /** The scripted engine; set `engine.state` to change what `/health` reports. */
  readonly engine: FakeEngine;
  /** What the engine received, oldest first. */
  readonly requests: readonly SystemOneRequest[];
  /** Answer later requests with these choice probabilities. */
  answer(probs: Readonly<Record<string, number>>): void;
  /** Stop the gateway and remove its directories. */
  close(): Promise<void>;
}

/**
 * A temp directory whose `data/run/gateway.sock` fits a socket path (100 bytes): under the temp
 * directory, or under /tmp when that is too deep (macOS's per-user TMPDIR).
 */
function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ld-gw-'));
  if (process.platform === 'win32' || gatewaySocketPath(join(root, 'data', 'run')) !== null) {
    return root;
  }
  rmSync(root, { recursive: true, force: true });
  return mkdtempSync('/tmp/ld-gw-');
}

/** Start a gateway for a contract test. Close it in `after`. */
export async function startTestGateway(options: TestGatewayOptions = {}): Promise<TestGateway> {
  const root = tempRoot();
  const env = {
    LOCAL_DECIDER_HOME: join(root, 'data'),
    LOCAL_DECIDER_CONFIG_DIR: join(root, 'config'),
  };
  const paths = resolvePaths(env);
  const engine = new FakeEngine(options.answer);
  try {
    const gateway = await startGateway({
      config: parseConfig({ ...options.config, host: '127.0.0.1', port: 0 }),
      paths,
      engine,
      env: options.token === undefined ? {} : { LOCAL_DECIDER_TOKEN: options.token },
    });
    return {
      url: gateway.url,
      socket: gateway.socketServer === undefined ? null : gatewaySocketPath(paths.run),
      version: GATEWAY_VERSION,
      paths,
      env,
      engine,
      requests: engine.requests,
      answer: (probs) => engine.answer(probs),
      async close() {
        try {
          await gateway.close();
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
