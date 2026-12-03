import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { TerminalSendEvent } from '../src/orca-types.ts';
import { createSendGuard, type SendGuard } from '../src/send-guard.ts';
import { DEFAULT_SETTINGS, type Settings } from '../src/settings.ts';

const PUSH = 'git push --force origin main';

function send(over: Partial<TerminalSendEvent> = {}): TerminalSendEvent {
  return { terminalId: 'term-1', text: PUSH, enter: true, inputKind: 'driving', ...over };
}

function guard(settings: Partial<Settings> = {}, agents: readonly string[] = []): SendGuard {
  return createSendGuard({
    settings: () => ({ ...DEFAULT_SETTINGS, ...settings }),
    isAgentTerminal: async (id) => agents.includes(id),
  });
}

function counted(agents: readonly string[] = []): { guard: SendGuard; lookups: () => number } {
  let n = 0;
  const sendGuard = createSendGuard({
    settings: () => DEFAULT_SETTINGS,
    isAgentTerminal: async (id) => {
      n += 1;
      return agents.includes(id);
    },
  });
  return { guard: sendGuard, lookups: () => n };
}

describe('send guard', () => {
  it('does not look up agents for text the guard passes', async () => {
    const { guard: sendGuard, lookups } = counted();
    assert.equal(await sendGuard.check(send({ text: 'ls -la' })), undefined);
    assert.equal(lookups(), 0);
    assert.equal(await sendGuard.check(send({ enter: false })), undefined);
    assert.equal(lookups(), 0);
  });

  it('looks up agents only on a guard hit', async () => {
    const { guard: sendGuard, lookups } = counted();
    assert.match((await sendGuard.check(send()))?.deny ?? '', /force-push/);
    assert.equal(lookups(), 1);

    const { guard: agentGuard, lookups: agentLookups } = counted(['term-1']);
    assert.equal(await agentGuard.check(send()), undefined);
    assert.equal(agentLookups(), 1);
  });

  it('refuses a risky shell command typed with enter', async () => {
    const result = await guard().check(send());
    assert.match(result?.deny ?? '', /^local-decider guard: force-push to main or master\./);
  });

  it('passes the same text when it is not submitted', async () => {
    assert.equal(await guard().check(send({ enter: false })), undefined);
  });

  it('checks multi-line driving text even without enter', async () => {
    const push = send({ text: `${PUSH}\n`, enter: false });
    assert.match((await guard().check(push))?.deny ?? '', /force-push/);
    assert.notEqual(await guard().check({ ...push, text: `${PUSH}\r` }), undefined);
    assert.equal(await guard().check(send({ text: 'ls -la\n', enter: false })), undefined);
    assert.equal(await guard().check({ ...push, inputKind: 'orchestration' }), undefined);
  });

  it('passes orchestration and launch text, which go to agents', async () => {
    assert.equal(await guard().check(send({ inputKind: 'orchestration' })), undefined);
    assert.equal(await guard().check(send({ inputKind: 'launch' })), undefined);
  });

  it('passes text sent to an agent terminal', async () => {
    assert.equal(await guard(undefined, ['term-1']).check(send()), undefined);
    assert.notEqual(await guard(undefined, ['term-2']).check(send()), undefined);
  });

  it('passes a harmless command', async () => {
    assert.equal(await guard().check(send({ text: 'ls -la' })), undefined);
  });

  it('does nothing when the mode is off', async () => {
    assert.equal(await guard({ mode: 'off' }).check(send()), undefined);
  });

  it('passes a guard ask unless asks deny', async () => {
    const big = send({ text: 'x'.repeat(1024 * 1024 + 1) });
    assert.equal(await guard().check(big), undefined);
    assert.notEqual(await guard({ askAction: 'deny' }).check(big), undefined);
  });

  it('passes when the guard throws', async () => {
    const throwing = createSendGuard({
      settings: () => {
        throw new Error('boom');
      },
      isAgentTerminal: async () => false,
    });
    assert.equal(await throwing.check(send()), undefined);
    const badAgents = createSendGuard({
      settings: () => DEFAULT_SETTINGS,
      isAgentTerminal: () => {
        throw new Error('boom');
      },
    });
    assert.equal(await badAgents.check(send()), undefined);
  });
});
