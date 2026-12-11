import { STOP_BUDGET_MS } from './isolated-contract.ts';

export interface LifecycleOptions {
  /** Ends the process; production passes the CLI's process end call. */
  readonly end: (code: number) => void;
  readonly log: (line: string) => void;
  /** How long the closers may take before the finals run anyway. */
  readonly budgetMs?: number;
}

type Closer = () => Promise<void>;
type Final = () => void;
type LifecycleProcess = Pick<NodeJS.Process, 'on' | 'exitCode'>;

const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Owns an isolated gateway's lifetime: one bounded, idempotent stop that closes what was
 * opened (newest first), then runs the sync finals and ends the process.
 */
export class IsolatedLifecycle {
  readonly #options: LifecycleOptions;
  readonly #controller = new AbortController();
  readonly #closers: Closer[] = [];
  readonly #finals: Final[] = [];
  #stopped: Promise<void> | undefined;
  #proc: LifecycleProcess | undefined;
  #finalsRan = false;

  constructor(options: LifecycleOptions) {
    this.#options = options;
  }

  /** Aborted as soon as stopping begins. */
  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get stopping(): boolean {
    return this.#stopped !== undefined;
  }

  /** Registers an async closer; once stopping, it starts at once and is not awaited. */
  own(closer: Closer): void {
    if (this.#stopped === undefined) {
      this.#closers.push(closer);
      return;
    }
    Promise.try(closer).catch((error: unknown) => this.#logError(error));
  }

  /** Registers a sync final; once the finals ran, it runs at once. */
  final(fn: Final): void {
    if (this.#finalsRan) {
      this.#runFinal(fn);
      return;
    }
    this.#finals.push(fn);
  }

  /** The first call starts the stop; every call returns that same run, whatever its code. */
  stop(reason: string, code: number): Promise<void> {
    if (this.#stopped === undefined) {
      const done = Promise.withResolvers<void>();
      // Set before aborting, so an abort listener that calls stop or own sees the stop.
      this.#stopped = done.promise;
      // A natural exit (pending closers, no handles left, the budget timer unref'd) still
      // reports the first stop's code.
      if (this.#proc !== undefined) {
        this.#proc.exitCode = code;
      }
      this.#controller.abort();
      this.#options.log(`local-decider: stopping (${reason})`);
      void this.#run(code).finally(done.resolve);
    }
    return this.#stopped;
  }

  /** Runs every final once, in registration order, each on its own. */
  runFinals(): void {
    if (this.#finalsRan) {
      return;
    }
    this.#finalsRan = true;
    for (const fn of this.#finals) {
      this.#runFinal(fn);
    }
  }

  /**
   * Persistent signal listeners (never `once`), so a second signal still finds a listener
   * besides the child reaper's and never falls through to its re-raise; the exit listener
   * runs the finals when the process ends without a stop. A stop sets `proc.exitCode`.
   */
  install(proc: LifecycleProcess): void {
    this.#proc = proc;
    for (const name of STOP_SIGNALS) {
      proc.on(name, () => void this.stop(name, 0));
    }
    proc.on('exit', () => this.runFinals());
  }

  async #run(code: number): Promise<void> {
    if (!(await this.#closeWithin(this.#options.budgetMs ?? STOP_BUDGET_MS))) {
      this.#options.log('local-decider: stop budget reached');
    }
    this.runFinals();
    try {
      this.#options.end(code);
    } catch (error) {
      this.#logError(error);
    }
  }

  /** Resolves true when every closer settled, false when the budget ran out first. */
  async #closeWithin(budgetMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const budget = new Promise<false>((resolve) => {
      timer = setTimeout(resolve, budgetMs, false);
      timer.unref();
    });
    try {
      return await Promise.race([this.#closeAll().then(() => true), budget]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #closeAll(): Promise<void> {
    for (const closer of this.#closers.toReversed()) {
      try {
        await closer();
      } catch (error) {
        this.#logError(error);
      }
    }
  }

  #runFinal(fn: Final): void {
    try {
      fn();
    } catch (error) {
      this.#logError(error);
    }
  }

  #logError(error: unknown): void {
    this.#options.log(`local-decider: ${messageOf(error)}`);
  }
}
