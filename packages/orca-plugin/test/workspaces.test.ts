import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createWorkspacePaths, pathInId, pathsOf } from '../src/workspaces.ts';

describe('workspace paths', () => {
  it('reads the path from a worktree id', () => {
    assert.equal(pathInId('repo::/home/u/proj'), '/home/u/proj');
    assert.equal(pathInId('repo::C:\\src\\proj'), 'C:\\src\\proj');
    assert.equal(pathInId('repo::relative'), undefined);
    assert.equal(pathInId('plain-id'), undefined);
  });

  it('keeps only local, non-WSL rows', () => {
    const paths = pathsOf({
      workspaces: [
        { id: 'a', path: '/home/u/a', hostId: 'local' },
        { id: 'b', path: '/srv/b', hostId: 'ssh:box' },
        { id: 'c', path: '\\\\wsl.localhost\\Ubuntu\\c', hostId: null },
        { id: 'd', path: '/home/u/d', hostId: null },
      ],
    });
    assert.deepEqual(
      [...paths],
      [
        ['a', '/home/u/a'],
        ['d', '/home/u/d'],
      ],
    );
    assert.equal(pathsOf(null).size, 0);
  });

  it('looks ids up in workspace.list, cached, and never waits past the timeout', async () => {
    let calls = 0;
    const ws = createWorkspacePaths(async () => {
      calls += 1;
      return { workspaces: [{ id: 'a', path: '/home/u/a', hostId: 'local' }] };
    });
    assert.equal(await ws.cwdFor('repo::/home/u/x', 10), '/home/u/x');
    assert.equal(calls, 0);
    assert.equal(await ws.cwdFor('a', 100), '/home/u/a');
    assert.equal(await ws.cwdFor('a', 100), '/home/u/a');
    assert.equal(calls, 1);
    assert.equal(await ws.cwdFor(null, 100), undefined);

    const slow = createWorkspacePaths(() => new Promise(() => {}));
    const started = Date.now();
    assert.equal(await slow.cwdFor('a', 20), undefined);
    assert.ok(Date.now() - started < 500);
  });
});
