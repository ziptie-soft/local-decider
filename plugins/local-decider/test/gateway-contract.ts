// Not named *.test.ts: in this mod folder `claude plugin test` runs every *.test.ts as a mod test
// (tests/), in a sandbox that allows only relative and 'claude-code' imports. Node runs test/**/*.ts.
// The plugin's hook runner, as Claude Code runs it, against a real gateway of the version it pins
// (@ziptie-soft/local-decider/testing, a devDependency). It runs the entry the plugin's bundle
// (dist/local-decider-hook.mjs) is built from, with the same `source` condition, so it needs no
// build; tests/pack-smoke.mjs and tests/*.bats run the built bundle itself.
import { startTestGateway, type TestGateway } from '@ziptie-soft/local-decider/testing';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

const TOKEN = 'hooks-contract-token-0123456789';
const root = join(import.meta.dirname, '..');
const entry = join(root, '..', '..', 'packages', 'hooks', 'src', 'main.ts');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  localDecider: { gateway: string };
};
/** A hook that outlives this is hung: Claude Code's own hook timeout is 5 s. */
const HOOK_DEADLINE_MS = 15_000;

let gw: TestGateway;
let home: string;

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'ld-hook-home-'));
  gw = await startTestGateway({
    token: TOKEN,
    config: { policies: { 'command-risk': { mode: 'act' } } },
  });
});
after(async () => {
  await gw.close();
  rmSync(home, { recursive: true, force: true });
});

/**
 * Run the hook for one Claude Code event. Asynchronous: the gateway answers in this process.
 * The environment is built from scratch, so the user's gateway settings never leak in.
 */
function hook(env: Record<string, string>, event: string, payload: unknown): Promise<string> {
  const child = spawn(process.execPath, ['--conditions=source', entry, 'claude', event], {
    env: { PATH: process.env['PATH'] ?? '', HOME: home, TMPDIR: tmpdir(), ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: HOOK_DEADLINE_MS,
  });
  child.stdin.end(JSON.stringify(payload));
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`hook exited with ${String(code ?? signal)}`));
    });
  });
}

it('pins the gateway it is tested against', () => {
  assert.equal(manifest.localDecider.gateway, gw.version);
});

const endpoints = [
  { name: 'LOCAL_DECIDER_URL, over TCP', socket: false },
  { name: 'the default endpoint (no LOCAL_DECIDER_URL), over the Unix socket', socket: true },
];

for (const endpoint of endpoints) {
  describe(
    `gateway contract: ${endpoint.name}`,
    {
      skip: endpoint.socket && process.platform === 'win32',
    },
    () => {
      let env: Record<string, string>;

      before(() => {
        env = {
          ...gw.env,
          ...(endpoint.socket ? {} : { LOCAL_DECIDER_URL: gw.url }),
          LOCAL_DECIDER_TOKEN: TOKEN,
          LOCAL_DECIDER_AUTOSTART: '0',
        };
      });

      /** The hook reports the scripted engine's state, so it reached the test gateway. */
      async function assertHarness(): Promise<void> {
        if (endpoint.socket) assert.notEqual(gw.socket, null);
        gw.engine.state = 'starting';
        try {
          const start = { session_id: 's1', cwd: '/tmp', hook_event_name: 'SessionStart' };
          const out = JSON.parse(await hook(env, 'SessionStart', start)) as {
            systemMessage: string;
          };
          assert.match(
            out.systemMessage,
            /^local-decider: gateway at http:\/\/127\.0\.0\.1:\d+ is degraded: starting\. Setup guide: /,
          );
        } finally {
          gw.engine.state = 'ready';
        }
      }

      it('SessionStart names the engine state, and stays quiet while /health is ok', async () => {
        await assertHarness();
        const start = { session_id: 's1', cwd: '/tmp', hook_event_name: 'SessionStart' };
        assert.equal(await hook(env, 'SessionStart', start), '');
      });

      it('PreToolUse denies a Bash call that command-risk refuses', async () => {
        await assertHarness();
        gw.answer({ safe: 0.02, caution: 0.03, dangerous: 0.95 });
        // One call per endpoint: the gateway shares a call's decision and caches answers.
        const via = endpoint.socket ? 'socket' : 'tcp';
        const command = `make wipe-cache-${via}`;
        const seen = gw.requests.length;
        const out = await hook(env, 'PreToolUse', {
          session_id: 's1',
          cwd: '/home/u/proj',
          hook_event_name: 'PreToolUse',
          permission_mode: 'default',
          tool_name: 'Bash',
          tool_input: { command },
          tool_use_id: `toolu_contract_${via}`,
        });
        assert.equal(gw.requests.length, seen + 1, 'the test gateway decided');
        const decision = (
          JSON.parse(out) as {
            hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
          }
        ).hookSpecificOutput;
        assert.equal(decision.permissionDecision, 'deny');
        assert.match(
          decision.permissionDecisionReason,
          /^local-decider command-risk policy: deny \(risk=dangerous, confidence \d\.\d\d\)\. Decision [0-9a-f-]{36}\.$/,
        );
        const request = gw.requests.at(-1);
        assert.deepEqual(Object.keys(request?.questions ?? {}), ['risk']);
        assert.ok(JSON.stringify(request?.state).includes(command));
      });
    },
  );
}
