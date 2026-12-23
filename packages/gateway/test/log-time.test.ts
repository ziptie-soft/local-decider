import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { timestampStream } from '../src/log-time.ts';

const STAMP = '2026-12-22T10:00:00.000Z';

function capture(): { stream: { write: (chunk: string | Uint8Array) => boolean }; out: string[] } {
  const out: string[] = [];
  return {
    out,
    stream: {
      write: (chunk) => {
        out.push(String(chunk));
        return true;
      },
    },
  };
}

describe('timestampStream', () => {
  it('prefixes each line once, across partial writes', () => {
    const { stream, out } = capture();
    timestampStream(stream, () => new Date(STAMP));
    stream.write('gateway on http://127.0.0.1:8765\npolicies: ');
    stream.write('permission=act\n');
    stream.write(Buffer.from('engine exited (code 2)\n'));
    assert.equal(
      out.join(''),
      `${STAMP} gateway on http://127.0.0.1:8765\n${STAMP} policies: permission=act\n` +
        `${STAMP} engine exited (code 2)\n`,
    );
  });

  it('wraps a stream only once', () => {
    const { stream, out } = capture();
    timestampStream(stream, () => new Date(STAMP));
    timestampStream(stream, () => new Date(STAMP));
    stream.write('x\n');
    assert.equal(out.join(''), `${STAMP} x\n`);
  });
});
