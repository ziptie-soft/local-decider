import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { UvOutput, runUv } from '../src/uv-run.ts';

/** `uv sync --locked -v` against a user mirror that is down (uv 0.14, trimmed). */
const MIRROR_FAILURE = [
  'DEBUG uv 0.14.0 (5fa93ac02 2026-12-17 aarch64-apple-darwin)',
  'Using CPython 3.13.18',
  'DEBUG Resolving despite existing lockfile: The index for locked package `setproctitle==1.3.8` is no longer configured: <https://pypi.org/simple>',
  'DEBUG Solving with target Python version: >=3.11',
  'DEBUG Transient request failure for `http://127.0.0.1:4874/pypi/simple/six/`, retrying: error sending request',
  '  Caused by: client error (Connect)',
  '  Caused by: Connection refused (os error 61)',
  'Resolved 92 packages in 2.1s',
  'error: Request failed after 3 retries in 12.3s',
  '  cause: Failed to fetch: http://127.0.0.1:4874/pypi/simple/nvidia-cudnn-cu12/',
  '  cause: error sending request for url (http://127.0.0.1:4874/pypi/simple/nvidia-cudnn-cu12/)',
  '  cause: client error (Connect)',
  '  cause: HTTP status server error (502 Bad Gateway)',
  '',
].join('\n');

function collect(text: string, chunk = 17): { output: UvOutput; shown: string } {
  let shown = '';
  const output = new UvOutput((t) => {
    shown += t;
  });
  for (let i = 0; i < text.length; i += chunk) output.push(text.slice(i, i + chunk));
  output.end();
  return { output, shown };
}

describe('UvOutput', () => {
  it('names why uv re-resolved and its last error, not only the last fetch', () => {
    const { output } = collect(MIRROR_FAILURE);
    const message = output.failure('uv', ['sync'], 'exit 2');
    assert.ok(message.startsWith('uv sync failed (exit 2): Resolving despite existing lockfile: '));
    assert.match(
      message,
      /`setproctitle==1\.3\.8` is no longer configured: <https:\/\/pypi\.org\/simple>/,
    );
    assert.match(
      message,
      /error: Request failed after 3 retries in 12\.3s \/ cause: Failed to fetch: \S+nvidia-cudnn-cu12\/ \/ cause: error sending request for url \S+ \/ cause: HTTP status server error \(502 Bad Gateway\)/,
    );
    assert.match(message, /check the index settings in your uv\.toml and UV_\* variables/);
    assert.doesNotMatch(message, /\n/, 'one line, for the upgrade job view');
  });

  it('shows uv output without -v debug lines, keeping the lockfile reason', () => {
    const { shown } = collect(MIRROR_FAILURE);
    assert.doesNotMatch(shown, /Solving with|Transient request|Caused by/);
    assert.match(shown, /^DEBUG Resolving despite existing lockfile/m);
    assert.match(shown, /^Using CPython 3\.13\.18$/m);
    assert.match(shown, /^ {2}cause: client error \(Connect\)$/m);
  });

  it('reports the --locked refusal as a reason', () => {
    const { output } = collect(
      'Resolved 92 packages in 1.2s\nerror: The lockfile at `uv.lock` needs to be updated, but `--locked` was provided. To update the lockfile, run `uv lock`.\n',
    );
    const message = output.failure('/opt/uv', ['sync'], 'exit 1');
    assert.ok(
      message.startsWith('/opt/uv sync failed (exit 1): error: The lockfile at `uv.lock` needs'),
    );
    assert.equal(message.split('needs to be updated').length, 2, 'said once');
    assert.match(message, /check the index settings/);
  });

  it('falls back to the last line without an error line, and to the status alone', () => {
    assert.equal(
      collect('Using CPython 3.13.18\nKilled\n').output.failure('uv', ['sync'], 'SIGKILL'),
      'uv sync failed (SIGKILL): Killed',
    );
    assert.equal(collect('').output.failure('uv', ['venv'], 'exit 2'), 'uv venv failed (exit 2)');
  });
});

function script(body: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'ld-uv-run-')), 'uv.mjs');
  writeFileSync(file, body);
  return file;
}

describe('runUv', () => {
  it("rejects with uv's reason from stderr", async () => {
    const file = script(
      [
        "process.stderr.write('DEBUG Resolving despite existing lockfile: The index for locked package `a==1` is no longer configured: <https://pypi.org/simple>\\n');",
        "process.stderr.write('error: Failed to fetch\\n  cause: 502\\n');",
        'process.exit(2);',
      ].join('\n'),
    );
    await assert.rejects(
      runUv('ignore')(process.execPath, [file], process.env),
      (error: Error) =>
        error.message.includes('failed (exit 2): Resolving despite existing lockfile') &&
        error.message.includes('error: Failed to fetch / cause: 502'),
    );
  });

  it('resolves on exit 0', async () => {
    const file = script("process.stderr.write('Installed 1 package\\n');");
    await runUv('ignore')(process.execPath, [file], process.env);
  });
});
