/**
 * ISO timestamps on gateway log lines. Under launchd or systemd the gateway's stdout and stderr
 * are the log file, so each line is prefixed where it is written.
 */

export function logStamp(now: Date = new Date()): string {
  return now.toISOString();
}

interface Writable {
  write: (chunk: string | Uint8Array, ...rest: never[]) => boolean;
}

const WRAPPED = Symbol('local-decider.timestamped');

/**
 * Prefix every line written to `stream` with an ISO timestamp. A write that does not end in a
 * newline leaves the next write mid-line, so a line written in parts gets one prefix. Idempotent.
 */
export function timestampStream(stream: Writable, now: () => Date = () => new Date()): void {
  const tagged = stream as Writable & { [WRAPPED]?: true };
  if (tagged[WRAPPED] === true) return;
  tagged[WRAPPED] = true;
  const write: Writable['write'] = stream.write.bind(stream);
  let lineStart = true;
  stream.write = (chunk: string | Uint8Array, ...rest: never[]): boolean => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    if (text === '') return write(chunk, ...rest);
    const stamp = `${logStamp(now())} `;
    const lines = text.split('\n');
    const last = lines.length - 1;
    const out = lines
      .map((line, i) => {
        const starts = i === 0 ? lineStart : true;
        return starts && (i < last || line !== '') ? stamp + line : line;
      })
      .join('\n');
    lineStart = text.endsWith('\n');
    return write(out, ...rest);
  };
}
