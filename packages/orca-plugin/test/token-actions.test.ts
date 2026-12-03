import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { TOKEN_NOT_STORED, TOKEN_REMOVED, TOKEN_SAVED, TOKEN_RULE } from '../src/panel/model.ts';
import { removeToken, saveToken, type TokenDeps } from '../src/panel/token-actions.ts';

interface Recorded {
  readonly sets: [string, string][];
  readonly deletes: string[];
  readonly requests: unknown[][];
}

function deps(over: Partial<TokenDeps['secrets']> = {}): { deps: TokenDeps; rec: Recorded } {
  const rec: Recorded = { sets: [], deletes: [], requests: [] };
  const state = { token: { source: 'secret', storage: 'os-keyring', sent: true } };
  return {
    rec,
    deps: {
      secrets: {
        set: async (key, value) => {
          rec.sets.push([key, value]);
        },
        delete: async (key) => {
          rec.deletes.push(key);
        },
        ...over,
      },
      request: async (...args: unknown[]) => {
        rec.requests.push(args);
        return state;
      },
    },
  };
}

const SECRET = 'secret-bearer-0123456789';

describe('token actions', () => {
  it('stores a valid token and tells the worker with a bare ld.token request', async () => {
    const { deps: dependencies, rec } = deps();
    const out = await saveToken(dependencies, `  ${SECRET}  `);
    assert.deepEqual(rec.sets, [['gatewayToken', SECRET]]);
    assert.deepEqual(rec.requests, [['ld.token']]);
    assert.deepEqual(out.notice, { ok: true, message: TOKEN_SAVED });
    assert.equal(out.state?.token.source, 'secret');
    assert.equal(JSON.stringify(rec.requests).includes(SECRET), false);
    assert.equal(JSON.stringify(out).includes(SECRET), false);
  });

  it('sends nothing for an invalid token', async () => {
    for (const draft of ['short', 'has a space 0123456789']) {
      const { deps: dependencies, rec } = deps();
      assert.deepEqual(await saveToken(dependencies, draft), {
        notice: { ok: false, message: TOKEN_RULE },
      });
      assert.deepEqual(rec.sets, []);
      assert.deepEqual(rec.requests, []);
    }
  });

  it('reports a store failure with fixed text', async () => {
    const { deps: dependencies, rec } = deps({
      set: async () => {
        throw new Error(`keyring said store-error-marker-7f3 ${SECRET}`);
      },
    });
    const out = await saveToken(dependencies, SECRET);
    assert.deepEqual(out.notice, { ok: false, message: TOKEN_NOT_STORED });
    assert.equal(JSON.stringify(out.notice).includes('keyring'), false);
    assert.equal(JSON.stringify(out).includes('store-error-marker-7f3'), false);
    assert.equal(JSON.stringify(out).includes(SECRET), false);
    assert.deepEqual(rec.requests, [['ld.token']]);
  });

  it('removes the stored token', async () => {
    const { deps: dependencies, rec } = deps();
    const out = await removeToken(dependencies);
    assert.deepEqual(rec.deletes, ['gatewayToken']);
    assert.deepEqual(rec.requests, [['ld.token']]);
    assert.deepEqual(out.notice, { ok: true, message: TOKEN_REMOVED });
  });

  it('reports a failed remove with fixed text', async () => {
    const { deps: dependencies } = deps({
      delete: async () => {
        throw new Error('x');
      },
    });
    const out = await removeToken(dependencies);
    assert.equal(out.notice.message, TOKEN_NOT_STORED);
  });
});
