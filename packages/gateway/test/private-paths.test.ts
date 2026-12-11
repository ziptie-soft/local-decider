import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  ensurePrivatePaths,
  ensureStrictPrivateDirectory,
  withOwnerAccess,
} from '../src/private-paths.ts';
import { tempPaths } from './helpers.ts';

describe('private runtime paths', () => {
  it('creates data, run, logs and gateway directories with private modes', () => {
    const paths = tempPaths();
    ensurePrivatePaths(paths, true);
    for (const dir of [paths.data, paths.run, paths.logs, join(paths.data, 'gateway')]) {
      assert.equal(statSync(dir).mode & 0o777, 0o700);
    }
  });

  it('repairs a group or world writable owned runtime directory', () => {
    const data = mkdtempSync(join(tmpdir(), 'unsafe-'));
    const paths = { ...tempPaths(), data, run: join(data, 'run'), logs: join(data, 'logs') };
    mkdirSync(paths.run);
    chmodSync(paths.run, 0o770);
    ensurePrivatePaths(paths);
    assert.equal(statSync(paths.run).mode & 0o777, 0o700);
  });
});

describe('strict private directories', () => {
  it('creates a missing directory with a private mode', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'strict-')), 'a', 'b');
    ensureStrictPrivateDirectory(dir);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.doesNotThrow(() => ensureStrictPrivateDirectory(dir));
  });

  it('refuses a group or world writable directory without repairing it', () => {
    for (const mode of [0o770, 0o707]) {
      const dir = join(mkdtempSync(join(tmpdir(), 'strict-')), 'd');
      mkdirSync(dir);
      chmodSync(dir, mode);
      assert.throws(() => ensureStrictPrivateDirectory(dir), {
        message: `unsafe private directory: ${dir}`,
      });
      assert.equal(statSync(dir).mode & 0o777, mode);
    }
  });

  it('creates usable directories under a umask that masks the owner, with owner access', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'strict-')), 'a', 'b');
    const previous = process.umask(0o777);
    try {
      withOwnerAccess(() => ensureStrictPrivateDirectory(dir));
      assert.equal(process.umask(0o777), 0o777, 'the umask is restored');
    } finally {
      process.umask(previous);
    }
    for (const path of [dir, join(dir, '..')]) {
      assert.equal(statSync(path).mode & 0o777, 0o700, path);
    }
  });

  it('keeps group and other bits masked and returns what it ran', () => {
    const root = mkdtempSync(join(tmpdir(), 'strict-'));
    const previous = process.umask(0o702);
    let made: string;
    try {
      made = withOwnerAccess(() => {
        mkdirSync(join(root, 'd'), { mode: 0o777 });
        return join(root, 'd');
      });
    } finally {
      process.umask(previous);
    }
    assert.equal(statSync(made).mode & 0o777, 0o775);
  });

  it('refuses a symlink to a private directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'strict-'));
    const target = join(root, 'target');
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, join(root, 'link'));
    // ELOOP or ENOTDIR, by platform: either way the link is not followed.
    assert.throws(() => ensureStrictPrivateDirectory(join(root, 'link')), {
      code: /^(?:ELOOP|ENOTDIR)$/,
    });
  });
});
