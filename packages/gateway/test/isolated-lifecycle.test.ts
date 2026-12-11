import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { reapChildren, sealChildren, trackChild } from '../src/engines/child-reaper.ts';
import { IsolatedLifecycle, type LifecycleOptions } from '../src/isolated-lifecycle.ts';

interface Harness {
  readonly lifecycle: IsolatedLifecycle;
  readonly lines: string[];
  readonly codes: number[];
  /** Resolves with the end code the first time `end` is called. */
  readonly ended: Promise<number>;
}

function harness(options: Partial<Pick<LifecycleOptions, 'budgetMs'>> = {}): Harness {
  const lines: string[] = [];
  const codes: number[] = [];
  const ended = Promise.withResolvers<number>();
  const lifecycle = new IsolatedLifecycle({
    ...options,
    log: (line) => lines.push(line),
    end: (code) => {
      codes.push(code);
      ended.resolve(code);
    },
  });
  return { lifecycle, lines, codes, ended: ended.promise };
}

/** A ref'd deadline: the lifecycle's own timer is unref'd and cannot hold the test open. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  const deadline = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(ms, undefined, { signal: deadline.signal }).then(() => {
        throw new Error(`not settled within ${ms} ms`);
      }),
    ]);
  } finally {
    deadline.abort();
  }
}

type FakeProcess = EventEmitter & Pick<NodeJS.Process, 'on' | 'exitCode'>;

function fakeProcess(): FakeProcess {
  return new EventEmitter() as FakeProcess;
}

const FIXTURES = {
  naturalExit: fileURLToPath(new URL('./fixtures/lifecycle-natural-exit.mjs', import.meta.url)),
  signals: fileURLToPath(new URL('./fixtures/lifecycle-signals.mjs', import.meta.url)),
} as const;

interface Run {
  readonly proc: ChildProcess;
  readonly out: { text: string };
  readonly err: { text: string };
  readonly exit: Promise<[number | null, NodeJS.Signals | null]>;
}

function runFixture(script: string): Run {
  const proc = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { text: '' };
  const err = { text: '' };
  proc.stdout?.setEncoding('utf8').on('data', (chunk: string) => (out.text += chunk));
  proc.stderr?.setEncoding('utf8').on('data', (chunk: string) => (err.text += chunk));
  const exit = once(proc, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
  return { proc, out, err, exit };
}

async function waitFor<T>(probe: () => T | undefined, ms: number): Promise<T> {
  const deadline = performance.now() + ms;
  for (;;) {
    const found = probe();
    if (found !== undefined) {
      return found;
    }
    if (performance.now() > deadline) {
      throw new Error(`not seen within ${ms} ms`);
    }
    await delay(10);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function count(text: string, line: string): number {
  return text.split('\n').filter((found) => found === line).length;
}

/** A group leader that ignores SIGTERM, so only SIGKILL ends it. */
function stubborn(): ChildProcess {
  return spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], {
    detached: true,
    stdio: 'ignore',
  });
}

const never = (): Promise<void> => new Promise<void>(() => {});

describe('isolated lifecycle', () => {
  it('runs one stop however many times it is asked', async () => {
    const { lifecycle, lines, codes } = harness();
    const proc = fakeProcess();
    lifecycle.install(proc);
    let closed = 0;
    lifecycle.own(async () => {
      closed += 1;
    });
    proc.emit('SIGTERM', 'SIGTERM');
    proc.emit('SIGTERM', 'SIGTERM');
    await within(lifecycle.stop('x', 1), 1000);
    assert.equal(closed, 1);
    assert.deepEqual(codes, [0]);
    assert.equal(proc.exitCode, 0);
    assert.deepEqual(
      lines.filter((line) => line.includes('stopping')),
      ['local-decider: stopping (SIGTERM)'],
    );
  });

  it('closes newest first', async () => {
    const { lifecycle } = harness();
    const order: string[] = [];
    for (const name of ['a', 'b', 'c']) {
      lifecycle.own(async () => {
        order.push(name);
      });
    }
    await within(lifecycle.stop('test', 0), 1000);
    assert.deepEqual(order, ['c', 'b', 'a']);
  });

  it('logs a failing closer and keeps closing', async () => {
    const { lifecycle, lines } = harness();
    let closed = false;
    lifecycle.own(async () => {
      closed = true;
    });
    lifecycle.own(async () => {
      throw new Error('boom');
    });
    await within(lifecycle.stop('test', 0), 1000);
    assert.ok(closed);
    assert.ok(lines.includes('local-decider: boom'));
  });

  it('cuts hanging closers at the budget and still runs the finals', async () => {
    const { lifecycle, lines, ended } = harness({ budgetMs: 50 });
    const finals: string[] = [];
    lifecycle.own(never);
    lifecycle.final(() => finals.push('first'));
    lifecycle.final(() => {
      throw new Error('final failed');
    });
    lifecycle.final(() => finals.push('third'));
    const started = performance.now();
    void lifecycle.stop('test', 3);
    assert.equal(await within(ended, 200), 3);
    assert.ok(performance.now() - started < 200);
    assert.deepEqual(finals, ['first', 'third']);
    assert.ok(lines.includes('local-decider: stop budget reached'));
    assert.ok(lines.includes('local-decider: final failed'));
  });

  it('starts late closers and late finals at once', async () => {
    const { lifecycle, lines } = harness();
    const stopped = lifecycle.stop('test', 0);
    let late = false;
    lifecycle.own(async () => {
      late = true;
      throw new Error('late failure');
    });
    assert.ok(late);
    await within(stopped, 1000);
    assert.ok(lines.includes('local-decider: late failure'));
    let final = false;
    lifecycle.final(() => {
      final = true;
    });
    assert.ok(final);
  });

  it('runs the finals once on process end without a stop', () => {
    const { lifecycle, codes } = harness();
    const proc = fakeProcess();
    lifecycle.install(proc);
    let finals = 0;
    lifecycle.final(() => {
      finals += 1;
    });
    proc.emit('exit', 0);
    assert.equal(finals, 1);
    lifecycle.runFinals();
    assert.equal(finals, 1);
    assert.equal(lifecycle.stopping, false);
    assert.deepEqual(codes, []);
  });

  it('aborts the signal as soon as stop is called', async () => {
    const { lifecycle } = harness();
    const closing = Promise.withResolvers<void>();
    lifecycle.own(() => closing.promise);
    assert.equal(lifecycle.signal.aborted, false);
    const stopped = lifecycle.stop('test', 0);
    assert.equal(lifecycle.signal.aborted, true);
    assert.equal(lifecycle.stopping, true);
    closing.resolve();
    await within(stopped, 1000);
  });

  it('keeps the stop code when the process exits on its own', async () => {
    const run = runFixture(FIXTURES.naturalExit);
    const [code, signal] = await within(run.exit, 5000);
    assert.equal(signal, null);
    assert.equal(code, 1);
    assert.equal(count(run.out.text, 'final'), 1);
  });

  it(
    'stops once on repeated signals during a hanging closer and kills the child',
    { skip: process.platform === 'win32' },
    async () => {
      const run = runFixture(FIXTURES.signals);
      let pid: number | undefined;
      try {
        pid = await waitFor(() => {
          const match = /^ready (\d+)$/m.exec(run.out.text);
          return match === null ? undefined : Number(match[1]);
        }, 5000);
        run.proc.kill('SIGTERM');
        await delay(50);
        run.proc.kill('SIGTERM');
        run.proc.kill('SIGINT');
        const [code, signal] = await within(run.exit, 3000);
        assert.equal(signal, null);
        assert.equal(code, 0);
        assert.equal(count(run.out.text, 'final'), 1);
        assert.equal(count(run.err.text, 'local-decider: stopping (SIGTERM)'), 1);
        assert.ok(run.err.text.includes('local-decider: stop budget reached'));
        const child = pid;
        await waitFor(() => (alive(child) ? undefined : true), 2000);
      } finally {
        run.proc.kill('SIGKILL');
        if (pid !== undefined && alive(pid)) {
          process.kill(-pid, 'SIGKILL');
        }
      }
    },
  );

  // Sealing is process-wide: keep this case last.
  it(
    'kills an owned group that ignores SIGTERM within the bound',
    { skip: process.platform === 'win32' },
    async () => {
      const { lifecycle, ended } = harness({ budgetMs: 300 });
      const child = stubborn();
      const exited = once(child, 'exit');
      trackChild(child);
      lifecycle.own(never);
      lifecycle.final(() => {
        sealChildren();
        reapChildren('SIGKILL');
      });
      void lifecycle.stop('test', 0);
      await within(ended, 1000);
      await within(exited, 1000);
      assert.equal(child.signalCode, 'SIGKILL');
    },
  );
});
