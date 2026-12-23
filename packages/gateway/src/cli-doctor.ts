/**
 * `local-decider doctor`: what is wrong with the engine setup and the exact command that fixes
 * it. Offline checks (config.yaml, the managed venv, the OS) run even when the gateway is down;
 * the running gateway's `/health` adds the classified engine failure and the last log lines.
 */
import {
  engineHealthSummary,
  parseEngineError,
  parseEngineWarnings,
} from '@ziptie-soft/local-decider-core';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { GatewayConfig, StrandsEngineConfig } from './config.ts';
import type { HostInfo } from './engines/descriptor.ts';
import { redactTail } from './engines/failure.ts';
import { engineDefaults } from './engines/registry.ts';
import { INSTALL_COMMAND } from './engines/strands/diagnose.ts';
import { strandsSpec } from './engines/strands/server.ts';
import type { Paths } from './paths.ts';
import { SERVICE_REWRITE_COMMAND, type StaleService } from './service.ts';
import type { Toolchain } from './toolchain.ts';

export interface Finding {
  readonly level: 'error' | 'warn';
  readonly message: string;
  readonly fix?: string | undefined;
}

export interface DoctorInput {
  readonly config: GatewayConfig;
  readonly paths: Paths;
  readonly tools: Toolchain;
  readonly host: HostInfo;
  /** The gateway's `/health`, or null when it did not answer. */
  readonly health: Record<string, unknown> | null;
  readonly gatewayUrl: string;
  /** The installed launchd plist or systemd unit when it runs a file that no longer exists. */
  readonly service?: StaleService | undefined;
}

/** The strands-decider settings in effect: `selection` beats `engine` (EngineControl's rule). */
export function strandsConfigOf(config: GatewayConfig): StrandsEngineConfig | undefined {
  const selection = config.selection;
  const selected = selection?.engine === 'strands-decider';
  if (config.engine.type !== 'strands-decider' && !selected) return undefined;
  const base =
    config.engine.type === 'strands-decider'
      ? config.engine
      : (engineDefaults(
          'strands-decider',
          undefined,
          config.engines?.['strands-decider'] ?? {},
        ) as StrandsEngineConfig);
  return selected
    ? { ...base, model: selection.model ?? base.model, device: selection.device ?? base.device }
    : base;
}

/** Problems found without the gateway: the strands install, its version, device and flags. */
export function offlineFindings(
  input: Omit<DoctorInput, 'health' | 'gatewayUrl'>,
  /** Report a missing install; `config check` judges the settings only. */
  requireInstall = true,
): Finding[] {
  const strands = strandsConfigOf(input.config);
  if (strands === undefined || strands.url !== undefined) return [];
  if (input.tools.strandsDecider === undefined) {
    if (!requireInstall) return [];
    return [
      {
        level: 'error',
        message: 'strands-decider is not installed (not on PATH, not in the managed venv)',
        fix: INSTALL_COMMAND,
      },
    ];
  }
  const spec = strandsSpec(strands, input.paths, input.tools, input.host);
  const binary = spec.binary();
  const refusal: Finding[] =
    binary.missingKind === 'device-unavailable' && binary.missing !== undefined
      ? [{ level: 'error', message: binary.missing, fix: spec.failureContext?.().deviceFix?.hint }]
      : [];
  const warnings: Finding[] = (spec.warnings?.() ?? [])
    .filter((w) => !(w.kind === 'device-mismatch' && refusal.length > 0))
    .map((w) => ({
      level: w.kind === 'unsupported-arg' ? 'error' : 'warn',
      message: w.message,
      fix: w.hint,
    }));
  return [...refusal, ...warnings];
}

function logLines(logPath: string | undefined): string[] {
  // `/health` shows the home directory as `~`.
  const path = logPath?.startsWith('~/') === true ? join(homedir(), logPath.slice(2)) : logPath;
  if (path === undefined || !existsSync(path)) return [];
  try {
    const text = readFileSync(path, 'utf8');
    return redactTail(text.slice(-8192)).split('\n').slice(-10);
  } catch {
    return [];
  }
}

/** Findings from the running gateway's `/health`. */
function gatewayFindings(input: DoctorInput): { findings: Finding[]; log: string[] } {
  if (input.health === null) {
    return {
      findings: [
        {
          level: 'warn',
          message: `the gateway at ${input.gatewayUrl} did not answer`,
          fix: 'local-decider gateway start',
        },
      ],
      log: [],
    };
  }
  const error = parseEngineError(input.health['engineError']);
  const findings: Finding[] = [];
  if (error !== undefined) {
    findings.push({ level: 'error', message: error.message, fix: error.hint ?? error.command });
  } else if (input.health['status'] !== 'ok') {
    const summary = engineHealthSummary(input.health);
    findings.push({
      level: 'error',
      message: `gateway ${String(input.health['status'])}: ${summary.reason ?? 'no detail'}`,
    });
  }
  for (const warning of parseEngineWarnings(input.health['engineWarnings'])) {
    findings.push({
      level: 'warn',
      message: warning.message,
      fix: warning.hint ?? warning.command,
    });
  }
  const upgrade = input.health['engineUpgrade'] as Record<string, unknown> | undefined;
  if (upgrade?.['state'] === 'failed' && typeof upgrade['message'] === 'string') {
    findings.push({ level: 'warn', message: `engine upgrade failed: ${upgrade['message']}` });
  }
  return { findings, log: logLines(error?.logPath) };
}

/** A service definition that cannot start: the manager would restart the missing file forever. */
function serviceFindings(service: StaleService | undefined): Finding[] {
  if (service === undefined) return [];
  return [
    {
      level: 'error',
      message: `the gateway service runs ${service.missing}, which no longer exists, so it cannot start (${service.file})`,
      fix: SERVICE_REWRITE_COMMAND,
    },
  ];
}

/** Offline and gateway findings, the same problem reported once. */
export function doctorFindings(input: DoctorInput): { findings: Finding[]; log: string[] } {
  const gateway = gatewayFindings(input);
  const seen = new Set<string>();
  const offline = [...serviceFindings(input.service), ...offlineFindings(input)];
  const findings = [...offline, ...gateway.findings].filter((f) => {
    if (seen.has(f.message)) return false;
    seen.add(f.message);
    return true;
  });
  return { findings, log: gateway.log };
}

export function formatDoctor(result: {
  findings: readonly Finding[];
  log: readonly string[];
}): string {
  if (result.findings.length === 0) return 'ok: no engine problems found';
  const lines = result.findings.flatMap((f) => [
    `${f.level === 'error' ? 'error' : 'warn '}  ${f.message}`,
    ...(f.fix === undefined ? [] : [`       fix: ${f.fix}`]),
  ]);
  if (result.log.length > 0) {
    lines.push('', 'last engine log lines:', ...result.log.map((line) => `  ${line}`));
  }
  return lines.join('\n');
}

/** Lines `gateway status` adds under the raw health: the reason and the fix, when any. */
export function healthSummaryLines(health: unknown): string[] {
  const summary = engineHealthSummary(health);
  if (summary.reason === null) return [];
  const status = (health as { status?: unknown } | null)?.status;
  return [
    `${status === 'ok' ? 'warning' : 'engine'}: ${summary.reason}`,
    ...(summary.hint === null ? [] : [`fix: ${summary.hint}`]),
    ...(summary.hint === null && summary.command !== null ? [`fix: ${summary.command}`] : []),
  ];
}
