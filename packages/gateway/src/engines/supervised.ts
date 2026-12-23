import type { SystemOneRequest, SystemOneResponse } from '@ziptie-soft/local-decider-core';
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as timerSleep } from 'node:timers/promises';

import type { EngineCounters } from '../counters.ts';
import { logStamp } from '../log-time.ts';
import type { Paths } from '../paths.ts';
import { titleApplies } from '../process-title.ts';
import { engineChildEnv } from './child-env.ts';
import { killChild, trackChild } from './child-reaper.ts';
import {
  classifyExit,
  isDeterministic,
  isUsageFailure,
  launchFailure,
  plainContext,
  redactTail,
  type EngineFailure,
  type EngineWarning,
  type FailureContext,
} from './failure.ts';
import { getHealth, postSystemOne } from './http.ts';
import { createEngineLogFilter } from './log-filter.ts';
import { EngineError, type Engine, type EngineHealth, type EngineState } from './types.ts';

const MAX_RESTARTS = 5;
/**
 * Consecutive exits classified the same deterministic way (an unknown flag, a missing module, a
 * device the runtime lacks, ...) before the supervisor stops restarting: a restart cannot fix them.
 */
const SAME_FAILURE_LIMIT = 3;
/** Healthy this long before exiting, and the next crash starts a new restart budget. */
const STABLE_MS = 5 * 60_000;
const MAX_ENGINE_LOG_BYTES = 10 * 1024 * 1024;
/** Restart backoff is `RESTART_BASE_MS * 2 ** n` for the n-th restart, capped. */
const RESTART_BASE_MS = 1000;
const RESTART_MAX_MS = 60_000;
/** SIGTERM to SIGKILL. */
const STOP_GRACE_MS = 10_000;
/** A failed engine is not relaunched by a decision sooner than this after it failed. */
const FAILED_RETRY_COOLDOWN_MS = 60_000;
/**
 * The same for a deterministic failure, unless `launchKey` says the install changed since; it
 * doubles with every relaunch that fails the same way again, up to the cap.
 */
const DETERMINISTIC_RETRY_COOLDOWN_MS = 10 * 60_000;
const DETERMINISTIC_RETRY_MAX_MS = 6 * 60 * 60_000;
const HEALTH_POLL_MS = 500;
const HEALTH_PROBE_TIMEOUT_MS = 3000;
/** Consecutive decision timeouts before `/health` is probed for a hang. */
const HANG_TIMEOUTS = 3;
const HANG_PROBE_TIMEOUT_MS = 3000;

/** Where engine lifecycle lines go besides the engine log; the gateway sets its own log. */
let lifecycleLog: ((line: string) => void) | undefined;

export function setEngineLifecycleLog(log: ((line: string) => void) | undefined): void {
  lifecycleLog = log;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** Test seam: every side effect of the supervisor. Production uses the defaults. */
export interface SupervisorDeps {
  readonly spawn?: typeof spawn;
  readonly freePort?: () => Promise<number>;
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now?: () => number;
}

interface ResolvedDeps {
  readonly spawn: typeof spawn;
  readonly freePort: () => Promise<number>;
  readonly fetch: typeof fetch;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now: () => number;
}

function resolveDeps(deps: SupervisorDeps | undefined): ResolvedDeps {
  return {
    spawn: deps?.spawn ?? spawn,
    freePort: deps?.freePort ?? freePort,
    fetch: deps?.fetch ?? globalThis.fetch,
    sleep:
      deps?.sleep ??
      ((ms, signal) =>
        timerSleep(ms, undefined, { ref: false, ...(signal === undefined ? {} : { signal }) })),
    now: deps?.now ?? Date.now,
  };
}

/** How to launch and probe one kind of `/v1/systemone` server. */
export interface ServerSpec {
  readonly id: string;
  readonly model: string;
  /** Best-effort process title for native workers. */
  readonly title?: string | undefined;
  /** Attach here instead of spawning. */
  readonly url?: string | undefined;
  readonly startTimeoutSeconds: number;
  /** Path probed for readiness; any 2xx JSON body counts. */
  readonly healthPath: string;
  /**
   * Executable, or undefined with `missing` explaining why. `missingKind` says whether the
   * executable is absent (the default), too old for the model, or the configured device rules
   * the launch out.
   */
  binary(): {
    readonly path?: string;
    readonly missing?: string;
    readonly missingKind?: 'missing-executable' | 'outdated-engine' | 'device-unavailable';
  };
  /**
   * Awaited before every launch, restarts included, and before `binary()`: refreshes what the
   * synchronous checks read, such as the installed version. Not called for an attached server
   * (`url`); a throw is ignored, so the launch fails open.
   */
  prepare?(): Promise<void>;
  /** argv after the binary. Every element comes from validated config, never from a request. */
  args(port: number): string[];
  readonly env?: Readonly<Record<string, string>>;
  /** Device the last launch resolved, for health. */
  deviceInfo?(): {
    readonly requested: string;
    readonly resolved: string | undefined;
    readonly backend: string | undefined;
  };
  /** Requests the server answers at once (its `--max-concurrency`); unset = one. */
  readonly concurrency?: number | undefined;
  /** Context window from the readiness body, when the server reports one. */
  maxLength?(body: Record<string, unknown>): number | undefined;
  /** What classifying a failure needs beyond the output: user flags, versions, device fixes. */
  failureContext?(): FailureContext;
  /** Setup problems that do not stop the launch; read once per launch. */
  warnings?(): readonly EngineWarning[];
  /**
   * Changes when the install changes (a version, say): a deterministic failure is retried as
   * soon as it differs from the failed launch's, instead of after the long cooldown.
   */
  launchKey?(): string;
}

const OUTPUT_TAIL_CHARS = 4096;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A `/v1/systemone` server spawned on a free loopback port and supervised with restart backoff
 * (or attached to `spec.url`). Output goes to `logs/engine-<id>.log`.
 *
 * `#gen` is bumped by `stop()`, `#fail` and every launch. Exit and error handlers, health-poll
 * iterations and backoff timers each capture it and return when it moved on, so a stale one
 * never touches the current attempt.
 */
export class SupervisedEngine implements Engine {
  readonly id: string;
  readonly model: string;
  readonly #spec: ServerSpec;
  readonly #paths: Paths;
  readonly #deps: ResolvedDeps;
  #url: string | undefined;
  #child: ChildProcess | undefined;
  #state: EngineState = 'stopped';
  #detail: string | undefined;
  /** The last bit of the child's output, for classifying an exit; reset per launch. */
  #outputTail = '';
  /** Why the last launch failed; cleared once the engine is ready or stopped. */
  #error: EngineFailure | undefined;
  /** Consecutive exits that classified like `#error`. */
  #sameFailures = 0;
  /** `spec.launchKey()` when a deterministic failure ended the restarts. */
  #failedKey: string | undefined;
  /** A usage error ended the restarts: no timed relaunch until `launchKey` changes. */
  #failedUntilChanged = false;
  /** Consecutive launches that ended in a deterministic failure; a ready engine resets it. */
  #deterministicFailures = 0;
  #warnings: readonly EngineWarning[] = [];
  /** The current launch's engine log stream, for lifecycle lines. */
  #engineLog: NodeJS.WritableStream | undefined;
  #maxLength: number | undefined;
  #restarts = 0;
  /** When the engine last became ready; a long healthy run resets the restart budget. */
  #readyAt: number | undefined;
  #failedAt: number | undefined;
  #gen = 0;
  /** The attempt or scheduled restart in flight; `start()` joins it. */
  #starting: Promise<void> | undefined;
  #backoff: AbortController | undefined;
  /** Consecutive decision deadline expiries; any answer resets it. */
  #timeouts = 0;
  #probing = false;
  /** Lifetime totals for `/health`; unlike `#restarts` they never reset. */
  #totalRestarts = 0;
  #totalHangs = 0;

  constructor(spec: ServerSpec, paths: Paths, deps?: SupervisorDeps) {
    this.#spec = spec;
    this.#paths = paths;
    this.#deps = resolveDeps(deps);
    this.id = spec.id;
    this.model = spec.model;
    this.#url = spec.url;
    this.#warnings = this.#readWarnings();
  }

  #readWarnings(): readonly EngineWarning[] {
    try {
      return this.#spec.url === undefined ? (this.#spec.warnings?.() ?? []) : [];
    } catch {
      return [];
    }
  }

  #context(): FailureContext {
    return this.#spec.failureContext?.() ?? plainContext(this.id);
  }

  get #logPath(): string {
    return join(this.#paths.logs, `engine-${this.id}.log`);
  }

  get concurrency(): number | undefined {
    return this.#spec.concurrency;
  }

  /** Idempotent and never rejects; failures end in `failed` with a detail. */
  start(): Promise<void> {
    if (this.#starting !== undefined) {
      return this.#starting;
    }
    if (this.#state === 'ready' || this.#inCooldown()) {
      return Promise.resolve();
    }
    return this.#track(this.#attempt());
  }

  counters(): EngineCounters {
    return { engineRestarts: this.#totalRestarts, engineHangs: this.#totalHangs };
  }

  health(): EngineHealth {
    const device = this.#spec.deviceInfo?.();
    return {
      state: this.#state,
      model: this.model,
      ...(this.#detail === undefined ? {} : { detail: this.#detail }),
      ...(this.#maxLength === undefined ? {} : { maxLength: this.#maxLength }),
      ...(device === undefined ? {} : { requestedDevice: device.requested }),
      ...(device?.resolved === undefined ? {} : { resolvedDevice: device.resolved }),
      ...(device?.backend === undefined ? {} : { backend: device.backend }),
      ...(this.#error === undefined ? {} : { error: this.#error }),
      ...(this.#warnings.length === 0 ? {} : { warnings: this.#warnings }),
    };
  }

  async decide(request: SystemOneRequest, signal: AbortSignal): Promise<SystemOneResponse> {
    if (this.#state !== 'ready' || this.#url === undefined) {
      // A plain crash's hint only points at the log; the classified kinds name the fix.
      const hint = this.#error?.kind === 'crashed' ? undefined : this.#error?.hint;
      throw new EngineError(`engine ${this.#state}${hint === undefined ? '' : ` (${hint})`}`);
    }
    try {
      const answer = await postSystemOne(
        { baseUrl: this.#url, fetch: this.#deps.fetch },
        request,
        signal,
      );
      this.#timeouts = 0;
      return answer;
    } catch (error) {
      // Only the decision deadline counts; a caller abort, busy 503 or HTTP error is neutral.
      if (
        signal.aborted &&
        (signal.reason as { name?: string } | undefined)?.name === 'TimeoutError'
      ) {
        this.#noteTimeout();
      }
      throw error;
    }
  }

  /** Counts consecutive decision timeouts; at the threshold, probes `/health` once at a time. */
  #noteTimeout(): void {
    this.#timeouts += 1;
    if (this.#timeouts < HANG_TIMEOUTS || this.#probing) {
      return;
    }
    this.#probing = true;
    void this.#probeHang(this.#gen).finally(() => {
      this.#probing = false;
    });
  }

  async #probeHang(gen: number): Promise<void> {
    const url = this.#url;
    if (url === undefined) {
      return;
    }
    const count = this.#timeouts;
    const body = await getHealth(
      url,
      HANG_PROBE_TIMEOUT_MS,
      this.#spec.healthPath,
      this.#deps.fetch,
    );
    if (gen !== this.#gen || this.#state !== 'ready') {
      return; // stopped, failed or restarted meanwhile: the verdict is stale
    }
    if (body !== null) {
      this.#timeouts = 0;
      this.#detail = `slow: ${String(count)} consecutive decision timeouts`;
      return;
    }
    this.#timeouts = 0;
    this.#totalHangs += 1;
    this.#state = 'starting';
    this.#detail = `engine hung (${String(count)} decision timeouts, no /health); restarting`;
    if (this.#spec.url !== undefined) {
      this.#totalRestarts += 1;
      void this.#track(this.#attempt()); // attached: nothing to kill, wait for it again
      return;
    }
    // The child's exit takes the normal #onExit path: backoff and the crash budget.
    void this.#terminate(this.#child);
  }

  async stop(): Promise<void> {
    this.#gen += 1;
    this.#cancelBackoff();
    this.#starting = undefined;
    this.#state = 'stopped';
    this.#restarts = 0;
    this.#readyAt = undefined;
    this.#error = undefined;
    this.#sameFailures = 0;
    const child = this.#child;
    this.#child = undefined;
    await this.#terminate(child);
  }

  clearFailure(): void {
    if (this.#state === 'failed') {
      this.#failedAt = undefined;
      this.#failedKey = undefined;
      this.#failedUntilChanged = false;
    }
  }

  #inCooldown(): boolean {
    if (this.#state !== 'failed' || this.#failedAt === undefined) {
      return false;
    }
    const elapsed = this.#deps.now() - this.#failedAt;
    if (this.#failedKey === undefined) {
      return elapsed < FAILED_RETRY_COOLDOWN_MS;
    }
    // A deterministic failure waits until the install changed (or the long cooldown ran out).
    if (this.#launchKey() !== this.#failedKey) return false;
    if (this.#failedUntilChanged) return true;
    const cooldown = Math.min(
      DETERMINISTIC_RETRY_COOLDOWN_MS * 2 ** Math.max(0, this.#deterministicFailures - 1),
      DETERMINISTIC_RETRY_MAX_MS,
    );
    return elapsed < cooldown;
  }

  #track(promise: Promise<void>): Promise<void> {
    const tracked: Promise<void> = promise.finally(() => {
      if (this.#starting === tracked) {
        this.#starting = undefined;
      }
    });
    this.#starting = tracked;
    return tracked;
  }

  #cancelBackoff(): void {
    this.#backoff?.abort();
    this.#backoff = undefined;
  }

  /** One launch (or attach) plus the wait for health. Never rejects. */
  async #attempt(): Promise<void> {
    this.#gen += 1;
    const gen = this.#gen;
    this.#cancelBackoff();
    const stale = this.#child;
    this.#child = undefined;
    void this.#terminate(stale);
    this.#state = 'starting';
    try {
      if (this.#spec.url === undefined && !(await this.#launch(gen))) {
        return;
      }
      await this.#waitHealthy(gen);
    } catch (error) {
      if (gen === this.#gen) {
        this.#fail(`engine failed to start: ${errorMessage(error)}`);
      }
    }
  }

  /** `prepare`, then the spawn unless a stop, failure or newer attempt superseded it meanwhile. */
  async #launch(gen: number): Promise<boolean> {
    try {
      await this.#spec.prepare?.();
    } catch {
      // The checks fall back to what they knew; `binary()` still decides.
    }
    return gen === this.#gen && this.#spawn(gen);
  }

  /** Whether the launch went ahead; false when it failed or was superseded. */
  async #spawn(gen: number): Promise<boolean> {
    const binary = this.#spec.binary();
    this.#warnings = this.#readWarnings();
    if (binary.path === undefined || !existsSync(binary.path)) {
      const message = binary.missing ?? `${String(binary.path)} not found`;
      const kind = binary.missingKind ?? 'missing-executable';
      this.#error = launchFailure(kind, message, this.#context(), this.#restarts);
      this.#fail(message, true);
      return false;
    }
    const port = await this.#deps.freePort();
    if (gen !== this.#gen) {
      return false;
    }
    this.#url = `http://127.0.0.1:${String(port)}`;
    mkdirSync(this.#paths.logs, { recursive: true });
    const logPath = this.#logPath;
    rotateEngineLog(logPath);
    const log = createWriteStream(logPath, { flags: 'a' });
    this.#engineLog = log;
    this.#lifecycle(
      `starting ${binary.path} on port ${String(port)}` +
        (this.#restarts === 0
          ? ''
          : ` (restart ${String(this.#restarts)}/${String(MAX_RESTARTS)})`),
    );
    let child: ChildProcess;
    try {
      child = this.#deps.spawn(binary.path, this.#spec.args(port), {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: engineChildEnv(process.env, this.#spec.env),
        // Its own process group, so stop and the exit hook reach any grandchildren too.
        detached: process.platform !== 'win32',
        ...(this.#spec.title === undefined || !titleApplies(binary.path)
          ? {}
          : { argv0: this.#spec.title }),
      });
    } catch (error) {
      log.destroy();
      throw error;
    }
    this.#outputTail = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on('data', (chunk: Buffer | string) => this.#noteOutput(String(chunk)));
      stream?.pipe(createEngineLogFilter()).pipe(log, { end: false });
    }
    child.once('exit', (code, signal) => {
      this.#onExit(child, gen, code, signal);
      log.end();
    });
    // ENOENT or EACCES: no 'exit' follows, so fail here instead of crashing on an unhandled event.
    child.once('error', (error) => {
      log.end();
      this.#onSpawnError(child, gen, error);
    });
    trackChild(child);
    this.#child = child;
    return true;
  }

  #noteOutput(chunk: string): void {
    this.#outputTail = (this.#outputTail + chunk).slice(-OUTPUT_TAIL_CHARS);
  }

  #onSpawnError(child: ChildProcess, gen: number, error: Error): void {
    if (gen !== this.#gen || this.#child !== child) {
      return;
    }
    this.#readyAt = undefined;
    const code = (error as NodeJS.ErrnoException).code;
    const missing = code === 'ENOENT' || code === 'EACCES';
    const message = `engine failed to start: ${error.message}`;
    this.#error = launchFailure(
      missing ? 'missing-executable' : 'crashed',
      message,
      this.#context(),
      this.#restarts,
      this.#logPath,
    );
    this.#fail(message, missing);
  }

  /** Classify an exit and count how many exits in a row failed the same way. */
  #classify(code: number | null, signal: NodeJS.Signals | null): EngineFailure {
    const failure = classifyExit(
      {
        tail: redactTail(this.#outputTail),
        exitCode: code,
        signal,
        logPath: this.#logPath,
        restarts: this.#restarts,
      },
      this.#context(),
    );
    const previous = this.#error;
    const same =
      previous !== undefined && previous.kind === failure.kind && previous.flag === failure.flag;
    this.#sameFailures = same ? this.#sameFailures + 1 : 1;
    this.#error = failure;
    return failure;
  }

  #onExit(
    child: ChildProcess,
    gen: number,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (gen !== this.#gen || this.#child !== child) {
      return; // stopped, failed or replaced: this exit is an orphan's
    }
    this.#child = undefined;
    // A crash after a long healthy run is a fresh failure, not part of a crash loop.
    if (this.#readyAt !== undefined && this.#deps.now() - this.#readyAt >= STABLE_MS) {
      this.#restarts = 0;
      this.#error = undefined;
    }
    this.#readyAt = undefined;
    const failure = this.#classify(code, signal);
    const exited = `engine exited (${signal ?? `code ${String(code)}`})`;
    const reason = failure.kind === 'crashed' ? exited : `${exited}: ${failure.message}`;
    const deterministic = isDeterministic(failure.kind);
    if (isUsageFailure(failure.kind)) {
      this.#lifecycle(`${reason}; not restarting: the same argv fails the same way`);
      this.#fail(`${reason}; not restarting (a usage error): ${failure.hint}`, true, true);
      return;
    }
    if (deterministic && this.#sameFailures >= SAME_FAILURE_LIMIT) {
      this.#lifecycle(`${reason}; stopped after ${String(this.#sameFailures)} identical failures`);
      this.#fail(
        `${reason}; stopped after ${String(this.#sameFailures)} identical failures: ${failure.hint}`,
        true,
      );
      return;
    }
    if (this.#restarts >= MAX_RESTARTS) {
      this.#lifecycle(`${reason}; giving up after ${String(MAX_RESTARTS)} restarts`);
      this.#fail(`${reason}; giving up after ${String(MAX_RESTARTS)} restarts`, deterministic);
      return;
    }
    this.#restarts += 1;
    this.#totalRestarts += 1;
    this.#state = 'starting';
    this.#detail = `${reason}; restart ${String(this.#restarts)}`;
    const delay = Math.min(RESTART_BASE_MS * 2 ** this.#restarts, RESTART_MAX_MS);
    this.#lifecycle(
      `${reason}; restart ${String(this.#restarts)}/${String(MAX_RESTARTS)} in ${String(delay)} ms (${String(this.#totalRestarts)} since the gateway started)`,
    );
    this.#scheduleRestart(delay);
  }

  #scheduleRestart(delayMs: number): void {
    const gen = this.#gen;
    const controller = new AbortController();
    this.#backoff = controller;
    const restart = this.#deps
      .sleep(delayMs, controller.signal)
      .then(() => (gen === this.#gen ? this.#attempt() : undefined))
      .catch((error: unknown) => {
        if (gen === this.#gen) {
          this.#fail(`engine restart failed: ${errorMessage(error)}`);
        }
      });
    void this.#track(restart);
  }

  async #waitHealthy(gen: number): Promise<void> {
    const deadline = this.#deps.now() + this.#spec.startTimeoutSeconds * 1000;
    while (gen === this.#gen && this.#deps.now() < deadline) {
      const url = this.#url;
      const body =
        url === undefined
          ? null
          : await getHealth(url, HEALTH_PROBE_TIMEOUT_MS, this.#spec.healthPath, this.#deps.fetch);
      if (gen !== this.#gen) {
        return;
      }
      if (body !== null) {
        this.#ready(body);
        return;
      }
      if (this.#spec.url === undefined && this.#child === undefined) {
        return; // exited; #onExit owns the next step
      }
      await this.#deps.sleep(HEALTH_POLL_MS);
    }
    if (gen === this.#gen && this.#state === 'starting') {
      const message = 'engine did not become healthy in time';
      this.#error = launchFailure(
        'start-timeout',
        message,
        this.#context(),
        this.#restarts,
        this.#logPath,
      );
      this.#fail(message);
    }
  }

  #ready(body: Record<string, unknown>): void {
    this.#state = 'ready';
    this.#timeouts = 0;
    this.#readyAt = this.#deps.now();
    this.#detail = undefined;
    this.#error = undefined;
    this.#sameFailures = 0;
    this.#failedKey = undefined;
    this.#failedUntilChanged = false;
    this.#deterministicFailures = 0;
    this.#maxLength = this.#spec.maxLength?.(body);
  }

  /**
   * Marks the engine failed and kills its child; a pending restart or health wait is dropped.
   * `deterministic`: a relaunch fails the same way until the install changes (`launchKey`).
   */
  #fail(detail: string, deterministic = false, untilChanged = false): void {
    this.#gen += 1;
    this.#cancelBackoff();
    this.#state = 'failed';
    this.#detail = detail;
    this.#failedAt = this.#deps.now();
    this.#failedKey = deterministic ? this.#launchKey() : undefined;
    this.#failedUntilChanged = deterministic && untilChanged;
    this.#deterministicFailures = deterministic ? this.#deterministicFailures + 1 : 0;
    const child = this.#child;
    this.#child = undefined;
    void this.#terminate(child);
  }

  /** An engine lifecycle line: the engine log (timestamped) and the gateway log, if set. */
  #lifecycle(message: string): void {
    const line = `local-decider: ${this.id}: ${message}`;
    const log = this.#engineLog;
    if (log?.writable === true) log.write(`${logStamp(new Date(this.#deps.now()))} ${line}\n`);
    lifecycleLog?.(line);
  }

  #launchKey(): string {
    try {
      return this.#spec.launchKey?.() ?? '';
    } catch {
      return '';
    }
  }

  /** SIGTERM, then SIGKILL after the grace; resolves once the child exited or was killed. */
  async #terminate(child: ChildProcess | undefined): Promise<void> {
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    const timer = new AbortController();
    const exited = new Promise<void>((resolve) => {
      child.once('exit', () => {
        timer.abort();
        resolve();
      });
    });
    killChild(child, 'SIGTERM');
    const killed = this.#deps
      .sleep(STOP_GRACE_MS, timer.signal)
      .then(() => killChild(child, 'SIGKILL'))
      .catch(() => undefined);
    await Promise.race([exited, killed]);
  }
}

function rotateEngineLog(path: string): void {
  if (!existsSync(path) || statSync(path).size <= MAX_ENGINE_LOG_BYTES) {
    return;
  }
  const previous = `${path}.1`;
  rmSync(previous, { force: true });
  renameSync(path, previous);
}
