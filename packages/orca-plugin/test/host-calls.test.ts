import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { hostCalls } from '../src/host-calls.ts';

const LISTED = [
  'workspace.list',
  'agents.list',
  'terminal.read',
  'notifications.show',
  'statusBar.update',
  'secrets.get',
  'secrets.protection',
] as const;

/** Host method → the capability it needs; null for methods every plugin may call. */
const CAPABILITY: Readonly<Record<string, string | null>> = {
  'workspace.list': 'workspace:read',
  'agents.list': 'agent:read',
  'terminal.read': 'terminal:read',
  'notifications.show': 'notifications:show',
  'statusBar.update': null,
  'secrets.get': 'secrets:own',
  'secrets.protection': 'secrets:own',
};

const SRC = join(import.meta.dirname, '..', 'src');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'core' || e.name === 'launcher' ? [] : sources(path);
    return /\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts') ? [path] : [];
  });
}

describe('host calls', () => {
  it('forwards each listed method with its params', async () => {
    const seen: [string, unknown][] = [];
    const fake = {
      host: {
        call: async (method: string, params?: unknown) => {
          seen.push([method, params]);
          return { ok: method };
        },
      },
    };

    for (const method of LISTED) {
      assert.deepEqual(await hostCalls(fake)(method, { a: 1 }), { ok: method });
    }
    assert.deepEqual(
      seen,
      LISTED.map((method) => [method, { a: 1 }]),
    );
  });

  it('refuses an unlisted method without calling Orca', async () => {
    const seen: [string, unknown][] = [];
    const fake = {
      host: {
        call: async (method: string, params?: unknown) => {
          seen.push([method, params]);
          return { ok: method };
        },
      },
    };

    await assert.rejects(hostCalls(fake)('terminal.sendText', {}), /not listed/);
    assert.deepEqual(seen, []);
  });

  it('names every host call literally, with a declared capability', () => {
    const text = sources(SRC)
      .map((path) => readFileSync(path, 'utf8'))
      .join('\n');
    assert.doesNotMatch(text, /\bhost\.call\(\s*(?!')/);
    const names = [...text.matchAll(/\borca\.host\.call\('([^']+)'/g)].map(
      (match) => match[1] ?? '',
    );
    assert.deepEqual(
      [...new Set(names)].toSorted((a, b) => a.localeCompare(b)),
      Object.keys(CAPABILITY).toSorted((a, b) => a.localeCompare(b)),
    );

    const manifest = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', 'orca-plugin.json'), 'utf8'),
    ) as {
      capabilities: { kind: string }[];
    };
    const capabilities = manifest.capabilities.map(({ kind }) => kind);
    for (const capability of Object.values(CAPABILITY)) {
      if (capability !== null)
        assert.ok(capabilities.includes(capability), `${capability} missing`);
    }
  });
});
