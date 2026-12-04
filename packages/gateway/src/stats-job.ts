import type { Scope } from '@ziptie-soft/local-decider-core';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { LogStore } from './log-store.ts';
import type { Paths } from './paths.ts';
import type { LoadedPolicy } from './policies.ts';
import type { Pricing } from './savings.ts';
import { openLogStore } from './sqlite-log.ts';
import { computeStats, type PolicyStats } from './stats.ts';

/** Everything a stats computation needs; plain data, so it crosses a worker boundary. */
export interface StatsJob {
  readonly days: number;
  /** Rolling window in hours; when set it replaces the day rule. */
  readonly hours?: number | undefined;
  readonly scope?: Scope | undefined;
  readonly pricing?: Pricing | undefined;
  readonly policies?: ReadonlyMap<string, LoadedPolicy> | undefined;
}

const DEFAULT_STATS_DAYS = 30;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function windowStart(job: StatsJob, now = Date.now()): number {
  if (job.hours !== undefined) return now - job.hours * HOUR_MS;
  return Date.parse(new Date(now - job.days * DAY_MS).toISOString().slice(0, 10));
}

/** The windowed read plus aggregation, shared by the CLI, the in-process path and the worker. */
export function runStats(log: LogStore, job: StatsJob): PolicyStats[] {
  return computeStats(
    log.iterateSince(windowStart(job), job.scope),
    job.pricing,
    job.policies,
    job.scope === undefined ? {} : { scope: job.scope },
  );
}

/** CLI read: a fresh install has no database file yet, which reads as no records. */
export function runStatsFromFile(paths: Paths, job: StatsJob): PolicyStats[] {
  if (!existsSync(join(paths.data, 'decider.db'))) {
    return runStats({ iterateSince: () => [] } as unknown as LogStore, job);
  }
  const log = openLogStore(paths, { readOnly: true });
  try {
    return runStats(log, job);
  } finally {
    log.close();
  }
}

/** `?days=` / `--days`: an integer from 1 to the retention window; absent means the default. */
export function parseDays(
  raw: string | null | undefined,
  max: number,
): { readonly days: number } | { readonly error: string } {
  if (raw === null || raw === undefined) {
    return { days: Math.min(DEFAULT_STATS_DAYS, max) };
  }
  const days = /^\d{1,6}$/.test(raw) ? Number(raw) : Number.NaN;
  return days >= 1 && days <= max
    ? { days }
    : { error: `days must be an integer from 1 to ${String(max)}` };
}

/** `?hours=`: an integer from 1 to 168; absent means no rolling window. */
export function parseHours(
  raw: string | null | undefined,
): { readonly hours: number | undefined } | { readonly error: string } {
  if (raw === null || raw === undefined) {
    return { hours: undefined };
  }
  const hours = /^\d{1,6}$/.test(raw) ? Number(raw) : Number.NaN;
  return hours >= 1 && hours <= 168
    ? { hours }
    : { error: 'hours must be an integer from 1 to 168' };
}
