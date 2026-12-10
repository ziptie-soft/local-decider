import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';

import { parseClassifyArgs, readStdin, STDIN_LIMIT_BYTES } from '../src/cli-classify.ts';
import { UsageError } from '../src/cli-support.ts';

const BASE = ['--question', 'What is the sentiment?', '--option', 'positive=Praise. = good'];
const noStdin = async (): Promise<string | undefined> => undefined;

describe('parseClassifyArgs', () => {
  it('maps --option id=desc on the first =, and a bare id to no description', async () => {
    const request = await parseClassifyArgs(
      [...BASE, '--option', 'negative', '--text', 'Great keyboard.'],
      noStdin,
    );
    assert.equal(request.harness, 'cli');
    assert.deepEqual(request.options, ['positive', 'negative']);
    assert.deepEqual(request.criteria, { positive: 'Praise. = good' });
    assert.equal(request.text, 'Great keyboard.');
  });

  it('reads the text from stdin when --text is absent', async () => {
    const request = await parseClassifyArgs(
      [...BASE, '--option', 'negative', '--context', 'A review.'],
      async () => 'From stdin.',
    );
    assert.equal(request.text, 'From stdin.');
    assert.equal(request.context, 'A review.');
  });

  it('names only a known flag that misses its value', async () => {
    await assert.rejects(
      parseClassifyArgs(['--option', 'a', '--question'], noStdin),
      (e) => e instanceof UsageError && e.message.startsWith('--question needs a value'),
    );
  });

  it('is a usage error for an unknown flag, a missing text or an invalid request', async () => {
    await assert.rejects(parseClassifyArgs([...BASE, '--bogus'], noStdin), UsageError);
    await assert.rejects(parseClassifyArgs([...BASE, '--option', 'negative'], noStdin), UsageError);
    await assert.rejects(
      parseClassifyArgs([...BASE, '--text', 'one option only'], noStdin),
      (e) => e instanceof UsageError && e.message.startsWith('options: '),
    );
  });
});

describe('readStdin', () => {
  it('returns undefined for a terminal, so a missing --text is a usage error', async () => {
    const tty = Object.assign(Readable.from([]), { isTTY: true });
    assert.equal(await readStdin(STDIN_LIMIT_BYTES, tty), undefined);
    await assert.rejects(
      parseClassifyArgs([...BASE, '--option', 'negative'], () => readStdin(STDIN_LIMIT_BYTES, tty)),
      UsageError,
    );
  });

  it('reads piped text and refuses more than 128 KiB', async () => {
    assert.equal(await readStdin(STDIN_LIMIT_BYTES, Readable.from([Buffer.from('abc')])), 'abc');
    const full = Readable.from([Buffer.alloc(STDIN_LIMIT_BYTES, 'a')]);
    assert.equal((await readStdin(STDIN_LIMIT_BYTES, full))?.length, STDIN_LIMIT_BYTES);
    const over = Readable.from([Buffer.alloc(STDIN_LIMIT_BYTES), Buffer.alloc(1)]);
    await assert.rejects(readStdin(STDIN_LIMIT_BYTES, over), UsageError);
    assert.equal(STDIN_LIMIT_BYTES, 128 * 1024);
  });
});

describe('local-decider classify exit status', () => {
  const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');

  function runCli(args: string[]): Promise<{ code: number | null; stderr: string }> {
    const home = mkdtempSync(join(tmpdir(), 'ld-cli-'));
    return new Promise((resolve) => {
      const child = execFile(
        process.execPath,
        ['--conditions=source', cli, 'classify', ...args],
        {
          env: {
            PATH: process.env['PATH'] ?? '',
            LOCAL_DECIDER_HOME: home,
            LOCAL_DECIDER_CONFIG_DIR: join(home, 'config'),
            LOCAL_DECIDER_URL: 'http://127.0.0.1:1',
          },
        },
        (error, _stdout, stderr) => {
          rmSync(home, { recursive: true, force: true });
          const code = error === null ? 0 : typeof error.code === 'number' ? error.code : null;
          resolve({ code, stderr });
        },
      );
      child.stdin?.end();
    });
  }

  it('exits 2 for an unknown flag, without naming it', async () => {
    const result = await runCli([...BASE, '--bogus-sk-live-1234']);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /unknown option \(run local-decider classify --help\)/);
    assert.doesNotMatch(result.stderr, /bogus|1234/);
  });

  it('exits 2 for a positional text without printing it', async () => {
    const secret = 'my password is hunter2-SYNTHETIC';
    const result = await runCli([...BASE, '--option', 'negative', secret]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /takes no positional arguments/);
    assert.equal(result.stderr.includes('hunter2'), false);
  });

  it('exits 1 when the gateway is unreachable', async () => {
    const result = await runCli([...BASE, '--option', 'negative', '--text', 'Great keyboard.']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /gateway unreachable/);
  });
});
