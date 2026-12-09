import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  cleanVersion,
  compareVersions,
  updateCommand,
  VERSION_COMMAND,
  versionRow,
} from '../shared/gateway-version.ts';

describe('cleanVersion', () => {
  it('keeps x.y.z and drops a leading v or a pre-release', () => {
    assert.equal(cleanVersion('3.6.0'), '3.6.0');
    assert.equal(cleanVersion('v3.6.0'), '3.6.0');
    assert.equal(cleanVersion('3.7.0-rc.1'), '3.7.0');
  });

  it('rejects anything else', () => {
    for (const value of [undefined, null, 3, '', 'latest', '3.6', '3.6.0; rm -rf ~', '3.6.0\n']) {
      assert.equal(cleanVersion(value), null, String(value));
    }
  });
});

describe('compareVersions', () => {
  it('orders numerically, not as text', () => {
    assert.ok(compareVersions('3.10.0', '3.9.9') > 0);
    assert.ok(compareVersions('3.5.0', '3.6.0') < 0);
    assert.equal(compareVersions('3.6.0', '3.6.0'), 0);
  });
});

describe('versionRow', () => {
  it('shows nothing without a pinned version', () => {
    assert.equal(versionRow('3.6.0', null), null);
  });

  it('says a matching or newer gateway is fine, and offers the check command only', () => {
    assert.deepEqual(versionRow('3.6.0', '3.6.0'), {
      label: 'Gateway 3.6.0',
      hint: 'Matches the version this plugin is built for.',
    });
    const newer = versionRow('3.7.0', '3.6.0');
    assert.equal(newer?.updateCommand, undefined);
    assert.match(newer?.hint ?? '', /Newer than the 3\.6\.0/);
  });

  it('offers the update command for an older gateway', () => {
    const row = versionRow('3.5.0', '3.6.0');
    const command =
      'npm install -g @ziptie-soft/local-decider@3.6.0 && local-decider gateway restart';
    assert.equal(updateCommand('3.6.0'), command);
    assert.equal(row?.updateCommand, command);
    assert.equal(row?.label, 'Gateway 3.5.0 is older than this plugin needs');
    assert.ok(row?.hint.includes(command));
    assert.ok(row?.hint.includes(VERSION_COMMAND));
  });

  it('says when the gateway did not report a version', () => {
    const row = versionRow(null, '3.6.0');
    assert.equal(row?.label, 'Gateway version unknown');
    assert.equal(row?.updateCommand, undefined);
  });
});
