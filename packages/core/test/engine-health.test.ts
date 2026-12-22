import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  parseDoctorReport,
  parseEngineActions,
  engineHealthSummary,
  parseEngineError,
  parseEngineWarnings,
} from '../src/engine-health.ts';

const ERROR = {
  kind: 'unknown-option',
  message: 'strands-decider rejected --no-batch-tune from engine.extraArgs',
  hint: 'remove --no-batch-tune from engine.extraArgs in /c/config.yaml',
  command: 'local-decider engine install',
  logPath: '/l/engine-strands-decider.log',
  exitCode: 2,
  restarts: 2,
  flag: '--no-batch-tune',
  flagSource: 'config',
};

describe('parseEngineError', () => {
  it('reads every field', () => {
    assert.deepEqual(parseEngineError(ERROR), ERROR);
  });

  it('drops malformed optional fields and rejects missing kind or message', () => {
    assert.deepEqual(
      parseEngineError({ kind: 'crashed', message: 'm', exitCode: 'x', flagSource: 'user' }),
      { kind: 'crashed', message: 'm' },
    );
    assert.equal(parseEngineError({ kind: 'crashed' }), undefined);
    assert.equal(parseEngineError('crashed'), undefined);
    assert.equal(parseEngineError(null), undefined);
  });

  it('bounds long text', () => {
    const parsed = parseEngineError({ kind: 'k', message: 'x'.repeat(5000) });
    assert.equal(parsed?.message.length, 400);
  });
});

describe('parseEngineWarnings', () => {
  it('keeps well-formed entries only', () => {
    assert.deepEqual(
      parseEngineWarnings([{ kind: 'redundant-arg', message: 'm', hint: 'h' }, { kind: 'x' }, 3]),
      [{ kind: 'redundant-arg', message: 'm', hint: 'h' }],
    );
    assert.deepEqual(parseEngineWarnings(undefined), []);
  });
});

describe('engineHealthSummary', () => {
  it('prefers engineError', () => {
    assert.deepEqual(
      engineHealthSummary({ status: 'down', detail: 'engine exited (code 2)', engineError: ERROR }),
      {
        reason: ERROR.message,
        hint: ERROR.hint,
        command: ERROR.command,
        kind: 'unknown-option',
      },
    );
  });

  it('falls back to detail for an older gateway', () => {
    assert.deepEqual(
      engineHealthSummary({ status: 'degraded', detail: 'engine exited (code 2); restart 2' }),
      { reason: 'engine exited (code 2); restart 2', hint: null, command: null, kind: null },
    );
  });

  it('shows a warning on a healthy gateway, and nothing without one', () => {
    const warning = {
      kind: 'outdated-engine',
      message: 'old',
      command: 'local-decider engine install',
    };
    assert.equal(
      engineHealthSummary({ status: 'ok', engineWarnings: [warning] }).kind,
      'outdated-engine',
    );
    assert.deepEqual(engineHealthSummary({ status: 'ok', detail: 'slow' }), {
      reason: null,
      hint: null,
      command: null,
      kind: null,
    });
    assert.equal(engineHealthSummary(null).reason, null);
  });
});

describe('parseEngineActions', () => {
  it('keeps well-formed actions and drops ids that are not action ids', () => {
    assert.deepEqual(
      parseEngineActions([
        { id: 'set-device:mps', label: 'Use mps', description: 'd' },
        { id: 'rm -rf /', label: 'x' },
        { id: 'upgrade-engine' },
        'x',
      ]),
      [{ id: 'set-device:mps', label: 'Use mps', description: 'd' }],
    );
  });
});

describe('parseDoctorReport', () => {
  it('reads findings, log lines and actions', () => {
    assert.deepEqual(
      parseDoctorReport({
        findings: [{ level: 'error', message: 'm', fix: 'f' }, { level: 'x', message: 'w' }, {}],
        log: ['a', 3, 'b'],
        actions: [{ id: 'restart-engine', label: 'Restart engine' }],
      }),
      {
        findings: [
          { level: 'error', message: 'm', fix: 'f' },
          { level: 'warn', message: 'w' },
        ],
        log: ['a', 'b'],
        actions: [{ id: 'restart-engine', label: 'Restart engine' }],
      },
    );
    assert.equal(parseDoctorReport({}), undefined);
  });
});
