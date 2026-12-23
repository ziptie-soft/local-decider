/**
 * Runs `uv` for the engine installer. uv's stderr goes through a pipe so a failure can say why:
 * uv only logs why it threw away `uv.lock` ("Resolving despite existing lockfile: ...") at `-v`,
 * and otherwise ends on the last fetch error of a resolution nobody asked for. The `-v` debug
 * lines are dropped from what the user sees, except those reasons.
 */
import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';

export type UvStdio = 'inherit' | 'ignore' | number;

/** uv's lines saying the lockfile is not being installed as is. */
const LOCK_REASON =
  /Resolving despite existing lockfile|Ignoring existing lockfile|lockfile at .+ needs to be updated/;
/** `uv -v` log lines; their indented `Caused by:` lines follow them. */
const LOG_LINE = /^(?:DEBUG|TRACE) /;
const TAIL_LINES = 60;
const MAX_CAUSES = 3;

const isContinuation = (line: string): boolean => /^\s/.test(line) && line.trim() !== '';

/** Collects uv's stderr line by line, forwarding what the user should see to `sink`. */
export class UvOutput {
  readonly #sink: (text: string) => void;
  readonly #reasons: string[] = [];
  readonly #tail: string[] = [];
  #partial = '';
  #showing = true;

  constructor(sink: (text: string) => void) {
    this.#sink = sink;
  }

  push(chunk: string): void {
    const lines = (this.#partial + chunk).split('\n');
    this.#partial = lines.pop() ?? '';
    for (const line of lines) this.#line(line);
  }

  end(): void {
    if (this.#partial !== '') this.#line(this.#partial);
    this.#partial = '';
  }

  #line(line: string): void {
    const reason = LOCK_REASON.test(line);
    if (reason) {
      const text = line.replace(LOG_LINE, '').trim();
      if (!this.#reasons.includes(text)) this.#reasons.push(text);
    }
    // A continuation line belongs to the entry above it and is shown or hidden with it.
    if (!isContinuation(line)) this.#showing = reason || !LOG_LINE.test(line);
    if (!this.#showing) return;
    this.#sink(`${line}\n`);
    this.#tail.push(line);
    if (this.#tail.length > TAIL_LINES) this.#tail.shift();
  }

  /** `<command> <subcommand> failed (<status>)`, then uv's lockfile reasons and its last error. */
  failure(command: string, args: readonly string[], status: string): string {
    const head = `${command} ${args[0] ?? ''} failed (${status})`;
    // uv's `--locked` refusal is both a reason and the last error: say it once.
    const error = lastError(this.#tail).filter((e) => !this.#reasons.some((r) => e.startsWith(r)));
    const parts = [...this.#reasons, ...error];
    if (this.#reasons.length > 0) {
      parts.push(
        'uv did not install uv.lock as is; check the index settings in your uv.toml and UV_* variables',
      );
    }
    return parts.length === 0 ? head : `${head}: ${parts.join('; ')}`;
  }
}

/** The last `error:` line with its first and last causes; else the last line uv printed. */
function lastError(lines: readonly string[]): string[] {
  const at = lines.findLastIndex((line) => line.startsWith('error:'));
  if (at === -1) {
    const last = lines.findLast((line) => line.trim() !== '');
    return last === undefined ? [] : [last.trim()];
  }
  const causes: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (!isContinuation(line)) break;
    causes.push(line.trim());
  }
  const shown =
    causes.length > MAX_CAUSES ? [...causes.slice(0, MAX_CAUSES - 1), causes.at(-1) ?? ''] : causes;
  return [[lines[at] ?? '', ...shown].join(' / ')];
}

function sinkFor(stdio: UvStdio): (text: string) => void {
  if (stdio === 'ignore') return () => undefined;
  if (stdio === 'inherit') return (text) => process.stderr.write(text);
  return (text) => {
    writeSync(stdio, text);
  };
}

/** Runs one uv step; rejects on a non-zero exit with uv's reasons in the message. */
export function runUv(
  stdio: UvStdio,
): (command: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<void> {
  return (command, args, env) =>
    new Promise((resolve, reject) => {
      const output = new UvOutput(sinkFor(stdio));
      const child = spawn(command, args, { stdio: ['ignore', stdio, 'pipe'], env });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        output.push(chunk);
      });
      child.once('error', reject);
      // `close`, not `exit`: stderr is drained by then.
      child.once('close', (code, signal) => {
        output.end();
        if (code === 0) {
          resolve();
          return;
        }
        reject(new Error(output.failure(command, args, signal ?? `exit ${String(code)}`)));
      });
    });
}
