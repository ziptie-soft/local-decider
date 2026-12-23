import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  doctorFindings,
  formatDoctor,
  healthSummaryLines,
  offlineFindings,
  strandsConfigOf,
} from '../src/cli-doctor.ts';
import type { GatewayConfig } from '../src/config.ts';
import { strandsBinary } from '../src/engines/strands/server.ts';
import type { Paths } from '../src/paths.ts';
import type { Toolchain } from '../src/toolchain.ts';
import { tempPaths, testConfig } from './helpers.ts';

const V2 = 'StrandsAgents/strands-decider-2B-qwen3.5-v2-2611';
const MAC = { platform: 'darwin', arch: 'arm64', totalMemoryBytes: 32 * 2 ** 30 } as const;

function venv(version: string, torch: string): Paths {
  const paths = tempPaths();
  const site = join(paths.venvs, 'strands-decider', 'lib', 'python3.12', 'site-packages');
  mkdirSync(site, { recursive: true });
  mkdirSync(join(site, `strands_decider-${version}.dist-info`));
  mkdirSync(join(site, `torch-${torch}.dist-info`));
  return paths;
}

/** The incident: a 0.3.1 venv, a stale extraArg and `device: cuda` on a Mac. */
function incident(): {
  paths: Paths;
  config: GatewayConfig;
  tools: Toolchain;
  host: typeof MAC;
} {
  const paths = venv('0.3.1.dev2', '2.15.0');
  const config = testConfig({
    engine: { type: 'strands-decider', model: V2, extraArgs: ['--no-batch-tune'] },
    selection: { engine: 'strands-decider', model: V2, device: 'cuda' },
  });
  const tools = { flm: undefined, strandsDecider: strandsBinary(paths), uv: undefined, env: {} };
  return { paths, config, tools, host: MAC };
}

describe('doctor', () => {
  it('finds every problem of the incident offline, with fixes that never say cuda', () => {
    const findings = offlineFindings(incident());
    const text = findings.map((f) => `${f.level} ${f.message} | ${f.fix ?? ''}`);
    assert.equal(findings.length, 3, text.join('\n'));
    assert.match(text[0] ?? '', /^error device cuda .*macOS \| set the device to mps \(or cpu\)/);
    assert.match(text[0] ?? '', /local-decider engine use strands-decider .* --device mps/);
    assert.match(text[1] ?? '', /^warn strands-decider 0\.3\.1\.dev2 .* older than the 0\.5\.0/);
    assert.match(text[1] ?? '', /local-decider engine install/);
    assert.match(
      text[2] ?? '',
      /^error engine\.extraArgs has --no-batch-tune.*remove --no-batch-tune/,
    );
    for (const finding of findings) {
      assert.doesNotMatch(finding.fix ?? '', /--flavor cuda|--device cuda/);
    }
  });

  it('reads the selection over the engine settings', () => {
    const { config } = incident();
    assert.equal(strandsConfigOf(config)?.device, 'cuda');
    assert.equal(strandsConfigOf(testConfig({ engine: { type: 'llama-vulkan' } })), undefined);
  });

  it('adds the gateway failure and the last log lines, redacted', () => {
    const input = incident();
    mkdirSync(input.paths.logs, { recursive: true });
    const logPath = join(input.paths.logs, 'engine-strands-decider.log');
    writeFileSync(
      logPath,
      'Usage: x\nNo such option: --no-batch-tune\napi_key=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\n',
    );
    const result = doctorFindings({
      ...input,
      gatewayUrl: 'http://127.0.0.1:8765',
      health: {
        status: 'down',
        engineError: {
          kind: 'unknown-option',
          message: 'strands-decider rejected --no-batch-tune',
          hint: 'remove it',
          logPath,
        },
      },
    });
    assert.ok(
      result.findings.some((f) => f.message === 'strands-decider rejected --no-batch-tune'),
    );
    assert.match(result.log.join('\n'), /No such option/);
    assert.doesNotMatch(result.log.join('\n'), /sk-ant-api03/);
    assert.match(formatDoctor(result), /last engine log lines:/);
  });

  it('reads a log path that /health shortened to ~', () => {
    const input = incident();
    const home = process.env['HOME'];
    process.env['HOME'] = input.paths.data;
    try {
      mkdirSync(join(input.paths.data, 'logs'), { recursive: true });
      writeFileSync(join(input.paths.data, 'logs', 'e.log'), 'No such option: --x\n');
      const result = doctorFindings({
        ...input,
        gatewayUrl: 'u',
        health: {
          status: 'down',
          engineError: { kind: 'unknown-option', message: 'm', logPath: '~/logs/e.log' },
        },
      });
      assert.match(result.log.join('\n'), /No such option/);
    } finally {
      process.env['HOME'] = home;
    }
  });

  it('says the gateway is down, and ok when nothing is wrong', () => {
    const paths = venv('0.5.0', '2.15.0');
    const config = testConfig({ engine: { type: 'strands-decider', device: 'mps' } });
    const tools = { flm: undefined, strandsDecider: strandsBinary(paths), uv: undefined, env: {} };
    const down = doctorFindings({ config, paths, tools, host: MAC, health: null, gatewayUrl: 'u' });
    assert.deepEqual(
      down.findings.map((f) => f.fix),
      ['local-decider gateway start'],
    );
    const ok = doctorFindings({
      config,
      paths,
      tools,
      host: MAC,
      health: { status: 'ok' },
      gatewayUrl: 'u',
    });
    assert.equal(formatDoctor(ok), 'ok: no engine problems found');
  });

  it('reports a service that runs a missing file first, with the rewrite command', () => {
    const paths = venv('0.5.0', '2.15.0');
    const config = testConfig({ engine: { type: 'strands-decider', device: 'mps' } });
    const tools = { flm: undefined, strandsDecider: strandsBinary(paths), uv: undefined, env: {} };
    const result = doctorFindings({
      config,
      paths,
      tools,
      host: MAC,
      health: null,
      gatewayUrl: 'u',
      service: { file: '/L/dev.local-decider.gateway.plist', missing: '/gone/dist/cli.js' },
    });
    assert.equal(result.findings[0]?.level, 'error');
    assert.match(
      result.findings[0]?.message ?? '',
      /runs \/gone\/dist\/cli\.js, which no longer exists/,
    );
    assert.equal(result.findings[0]?.fix, 'local-decider gateway restart');
    assert.match(formatDoctor(result), /fix: local-decider gateway restart/);
  });
});

describe('healthSummaryLines', () => {
  it('prints the reason and the fix, or nothing for a healthy old gateway', () => {
    assert.deepEqual(
      healthSummaryLines({
        status: 'down',
        engineError: { kind: 'k', message: 'm', hint: 'h' },
      }),
      ['engine: m', 'fix: h'],
    );
    assert.deepEqual(healthSummaryLines({ status: 'degraded', detail: 'engine exited (code 2)' }), [
      'engine: engine exited (code 2)',
    ]);
    assert.deepEqual(healthSummaryLines({ status: 'ok' }), []);
    assert.deepEqual(healthSummaryLines(null), []);
  });
});
