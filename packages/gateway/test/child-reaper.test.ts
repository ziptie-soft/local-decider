import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { describe, it } from 'node:test';

import {
  reapChildren,
  sealChildren,
  trackChild,
  trackedChildCount,
} from '../src/engines/child-reaper.ts';

const skip = process.platform === 'win32';

/** A group leader that ignores SIGTERM, so only SIGKILL ends it. */
function stubborn(): ChildProcess {
  return spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], {
    detached: true,
    stdio: 'ignore',
  });
}

async function exitsWithin(child: ChildProcess, ms: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await once(child, 'exit', { signal: AbortSignal.timeout(ms) });
}

describe('child reaper', () => {
  it('reaps tracked groups on demand', { skip }, async () => {
    const child = stubborn();
    trackChild(child);
    reapChildren('SIGKILL');
    await exitsWithin(child, 500);
    assert.equal(child.signalCode, 'SIGKILL');
  });

  // Sealing is process-wide: keep this case last.
  it('kills a child tracked after sealing without tracking it', { skip }, async () => {
    sealChildren();
    const before = trackedChildCount();
    const child = stubborn();
    trackChild(child);
    assert.equal(trackedChildCount(), before);
    await exitsWithin(child, 500);
    assert.equal(child.signalCode, 'SIGKILL');
  });
});
