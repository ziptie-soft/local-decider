import { redactSecrets } from '@ziptie-soft/local-decider-core';
import { Transform, type TransformCallback } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

import { logStamp } from '../log-time.ts';

const MAX_LINE_LENGTH = 500;

/**
 * Drop engine output that may contain request state or unusually large payloads, and redact
 * secrets in what is kept. Redaction runs first so a secret cannot hide a marker or survive it.
 */
export function filterEngineLine(line: string): string | undefined {
  const clean = redactSecrets(line).text;
  return clean.length > MAX_LINE_LENGTH ||
    clean.includes('"state"') ||
    clean.includes('"questions"')
    ? undefined
    : clean;
}

/**
 * Convert arbitrary stdout/stderr chunks into filtered, newline terminated log lines, each
 * prefixed with an ISO timestamp.
 */
export function createEngineLogFilter(now: () => Date = () => new Date()): Transform {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let dropping = false;

  function addSegment(segment: string): void {
    if (dropping) {
      return;
    }
    if (pending.length + segment.length > MAX_LINE_LENGTH) {
      pending = '';
      dropping = true;
      return;
    }
    pending += segment;
  }

  function writeLine(stream: Transform): void {
    const line = dropping ? undefined : filterEngineLine(pending);
    if (line !== undefined) {
      stream.push(`${logStamp(now())} ${line}\n`);
    }
    pending = '';
    dropping = false;
  }

  function process(stream: Transform, text: string): void {
    for (const segment of text.split('\n').slice(0, -1)) {
      addSegment(segment);
      writeLine(stream);
    }
    const tail = text.slice(text.lastIndexOf('\n') + 1);
    addSegment(tail);
  }

  return new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      process(this, decoder.write(chunk));
      callback();
    },
    flush(callback: TransformCallback) {
      process(this, decoder.end());
      if (pending !== '' || dropping) {
        writeLine(this);
      }
      callback();
    },
  });
}
