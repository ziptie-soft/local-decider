import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';

import type { Paths } from './paths.ts';
import { ensurePrivatePaths } from './private-paths.ts';
import { processStartToken } from './process-start.ts';
import { ENV_FILE_FLAG, isShimCommand, serviceEntry, type ServiceEntry } from './service-entry.ts';

const SERVICE_NAME = 'local-decider';
const LAUNCHD_LABEL = 'dev.local-decider.gateway';

function systemdQuote(arg: string): string {
  return /^[\w./:=@+-]+$/.test(arg)
    ? arg
    : `"${arg.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/**
 * A systemd user unit. A remote-mode token goes in the user-managed, optional EnvironmentFile
 * (`~/.config/local-decider/env`, mode 0600); this unit never contains one. `env` sets variables
 * such as the PATH a bin shim looks Node up on.
 */
export function systemdUnit(
  command: readonly string[],
  paths: Paths,
  env: Readonly<Record<string, string>> = {},
): string {
  const environment = Object.entries(env).map(
    ([k, v]) => `Environment=${systemdQuote(`${k}=${v}`)}`,
  );
  return [
    '[Unit]',
    'Description=local-decider gateway (local decision models)',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${command.map(systemdQuote).join(' ')}`,
    ...environment,
    `EnvironmentFile=-${join(paths.config, 'env')}`,
    'Restart=on-failure',
    'RestartSec=5',
    'NoNewPrivileges=true',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

function xmlEscape(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Variables copied from the CLI's environment into the agent. Never a token. */
const LAUNCHD_PASSTHROUGH = [
  'LOCAL_DECIDER_HOME',
  'LOCAL_DECIDER_CONFIG_DIR',
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
  'HF_HOME',
  'HF_HUB_CACHE',
] as const;

/**
 * The environment of the launchd agent, which starts with a bare PATH: node's and uv's
 * directories first, then the usual tool locations. `tools.node` is a Node path that survives
 * version bumps (a version manager's shim), so Node stays on PATH once `execPath`'s release is
 * removed. No tokens; those go in `<config>/env`.
 */
export function launchdEnv(
  env: NodeJS.ProcessEnv,
  execPath: string,
  tools: { readonly uv?: string | undefined; readonly node?: string | undefined },
): Record<string, string> {
  const home = env['HOME'] ?? homedir();
  const dirs = [
    dirname(execPath),
    ...(tools.node === undefined ? [] : [dirname(tools.node)]),
    ...(tools.uv === undefined ? [] : [dirname(tools.uv)]),
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  const out: Record<string, string> = { PATH: [...new Set(dirs)].join(':'), HOME: home };
  for (const key of LAUNCHD_PASSTHROUGH) {
    const value = env[key];
    if (value !== undefined && value !== '') {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Load `<config>/env` (tokens) if present: launchd's `EnvironmentFile=-`. Node takes the flag; a
 * bin shim cannot pass Node flags, so `gateway run` takes its own form of it.
 */
export function launchdCommand(command: readonly string[], paths: Paths): string[] {
  const flag = `${ENV_FILE_FLAG}=${join(paths.config, 'env')}`;
  if (isShimCommand(command)) return [...command, flag];
  const [node = process.execPath, ...rest] = command;
  return [node, flag, ...rest];
}

function plistEnv(env: Readonly<Record<string, string>>): string {
  const rows = Object.entries(env)
    .map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`)
    .join('\n');
  return `  <key>EnvironmentVariables</key>\n  <dict>\n${rows}\n  </dict>\n`;
}

export function launchdPlist(
  command: readonly string[],
  paths: Paths,
  env: Readonly<Record<string, string>> = {},
): string {
  const args = command.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
${plistEnv(env)}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xmlEscape(join(paths.logs, 'gateway.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(join(paths.logs, 'gateway.log'))}</string>
</dict>
</plist>
`;
}

export type ServiceManager = 'systemd' | 'launchd' | 'pidfile';

export function detectManager(): ServiceManager {
  if (process.platform === 'darwin') {
    return 'launchd';
  }
  if (process.platform === 'linux') {
    try {
      execFileSync('systemctl', ['--user', 'is-system-running'], { stdio: 'ignore' });
      return 'systemd';
    } catch (error) {
      // `degraded` exits non-zero but systemd is still usable.
      return (error as { status?: number }).status === 1 ? 'systemd' : 'pidfile';
    }
  }
  return 'pidfile';
}

function unitPath(): string {
  return join(homedir(), '.config', 'systemd', 'user', `${SERVICE_NAME}.service`);
}

function plistPath(): string {
  return join(homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
}

function run(cmd: string, args: readonly string[]): string {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function tryRun(cmd: string, args: readonly string[]): string | undefined {
  try {
    return run(cmd, args);
  } catch {
    return undefined;
  }
}

function pidFile(paths: Paths): string {
  return join(paths.run, 'gateway.pid');
}

function stoppedFile(paths: Paths): string {
  return join(paths.run, 'stopped');
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface GatewayPidfile {
  readonly pid: number;
  readonly start: string | null;
  readonly port: number;
}

function readPidfile(paths: Paths): GatewayPidfile | undefined {
  return readPidfileAt(pidFile(paths), true);
}

function parsePidfile(value: unknown): GatewayPidfile | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const row = value as Record<string, unknown>;
  const validPid = Number.isSafeInteger(row['pid']) && (row['pid'] as number) > 0;
  const validPort = Number.isInteger(row['port']) && (row['port'] as number) > 0;
  const validStart =
    row['start'] === undefined || row['start'] === null || typeof row['start'] === 'string';
  if (!validPid || !validPort || !validStart) return undefined;
  return {
    pid: row['pid'] as number,
    start: typeof row['start'] === 'string' ? row['start'] : null,
    port: row['port'] as number,
  };
}

function pidfileOwnerIsLive(pidfile: GatewayPidfile): boolean {
  if (!pidAlive(pidfile.pid)) return false;
  const current = processStartToken(pidfile.pid);
  return pidfile.start === null || current === undefined || pidfile.start === current;
}

function readPidfileAt(file: string, verifyOwner = false): GatewayPidfile | undefined {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const pidfile = parsePidfile(value);
  if (pidfile === undefined || (verifyOwner && !pidfileOwnerIsLive(pidfile))) return undefined;
  return pidfile;
}

function atomicWrite(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(12).toString('hex')}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeFileSync(fd, content, 'utf8');
  } finally {
    closeSync(fd);
  }
  // rename replaces an old pidfile atomically after the complete contents are written.
  renameSync(temp, file);
}

/** Record this gateway only after its listener is ready. */
export function writeGatewayPidfile(paths: Paths, pid: number, port: number): void {
  atomicWrite(pidFile(paths), JSON.stringify({ pid, start: processStartToken(pid) ?? null, port }));
}

/** Remove the pidfile only when it still describes this process incarnation. */
export function removeGatewayPidfile(paths: Paths, pid = process.pid): void {
  const file = pidFile(paths);
  const moved = `${file}.${randomBytes(12).toString('hex')}.remove`;
  try {
    renameSync(file, moved);
  } catch {
    return;
  }
  const saved = readPidfileAt(moved);
  if (saved?.pid === pid && saved.start === (processStartToken(pid) ?? null)) {
    unlinkSync(moved);
    return;
  }
  let restored = false;
  try {
    linkSync(moved, file);
    restored = true;
  } catch {
    // A replacement pidfile already owns the canonical path; preserve the displaced file.
  }
  if (restored) {
    try {
      unlinkSync(moved);
    } catch {
      /* canonical hard link remains valid */
    }
  }
}

export function clearGatewayStopped(paths: Paths): void {
  try {
    unlinkSync(stoppedFile(paths));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function gatewayWasStopped(paths: Paths): boolean {
  try {
    readFileSync(stoppedFile(paths));
    return true;
  } catch {
    return false;
  }
}

function markGatewayStopped(paths: Paths): void {
  atomicWrite(stoppedFile(paths), `${new Date().toISOString()}\n`);
}

function stopPidfile(
  paths: Paths,
  kill: (pid: number, signal: NodeJS.Signals) => void = (pid, signal) => process.kill(pid, signal),
): string {
  const owner = readPidfile(paths);
  if (owner === undefined) return 'not running';
  try {
    kill(owner.pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  return `stopped (pid ${String(owner.pid)})`;
}

/** Write `content` to `file` only if it differs; true when it changed. */
function writeIfChanged(file: string, content: string): boolean {
  try {
    if (readFileSync(file, 'utf8') === content) {
      return false;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  writeFileSync(file, content);
  return true;
}

function startSystemd(entry: ServiceEntry, paths: Paths, restart: boolean): string {
  mkdirSync(join(homedir(), '.config', 'systemd', 'user'), { recursive: true });
  // A shim looks Node up on PATH, which the user manager may not have; Node itself needs none.
  const env: Record<string, string> = isShimCommand(entry.command)
    ? { PATH: serviceEnv(entry)['PATH'] ?? '' }
    : {};
  const changed = writeIfChanged(unitPath(), systemdUnit(entry.command, paths, env));
  if (changed) {
    run('systemctl', ['--user', 'daemon-reload']);
  }
  const active = tryRun('systemctl', ['--user', 'is-active', SERVICE_NAME]) === 'active';
  run('systemctl', ['--user', 'enable', SERVICE_NAME]);
  if (active && !changed && !restart) {
    return `already running (${unitPath()} unchanged); use \`gateway restart\` to reload`;
  }
  run('systemctl', ['--user', active ? 'restart' : 'start', SERVICE_NAME]);
  return `systemd user unit ${unitPath()} ${active ? 'restarted' : 'started'}`;
}

/** What `startLaunchd` needs from launchctl; injected so tests never touch the real one. */
export interface LaunchctlDeps {
  readonly run: (args: readonly string[]) => string;
  readonly tryRun: (args: readonly string[]) => string | undefined;
  readonly sleep: (ms: number) => void;
  readonly uid: number;
  /** Where the plist lives; defaults to `~/Library/LaunchAgents`. */
  readonly plist?: string;
}

const defaultLaunchctl: LaunchctlDeps = {
  run: (args) => run('launchctl', args),
  tryRun: (args) => tryRun('launchctl', args),
  sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  uid: userInfo().uid,
};

const UNLOAD_POLLS = 50;
const UNLOAD_STEP_MS = 100;
const BOOTSTRAP_TRIES = 4;
const BOOTSTRAP_RETRY_MS = 500;

function waitUnloaded(target: string, deps: LaunchctlDeps): boolean {
  for (let i = 0; i < UNLOAD_POLLS; i += 1) {
    if (deps.tryRun(['print', target]) === undefined) {
      return true;
    }
    deps.sleep(UNLOAD_STEP_MS);
  }
  return deps.tryRun(['print', target]) === undefined;
}

function isBusy(error: unknown): boolean {
  const e = error as { status?: number; message?: string; stderr?: string };
  return e.status === 5 || /Input\/output error/.test(`${e.message ?? ''}${e.stderr ?? ''}`);
}

/** `bootstrap`, retried while launchd still tears the previous job down (exit 5, EIO). */
function bootstrap(domain: string, plist: string, deps: LaunchctlDeps): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      deps.run(['bootstrap', domain, plist]);
      return;
    } catch (error) {
      if (!isBusy(error) || attempt >= BOOTSTRAP_TRIES) {
        const why = error instanceof Error ? error.message : String(error);
        throw new Error(`launchctl bootstrap failed after ${String(attempt)} attempt(s): ${why}`, {
          cause: error,
        });
      }
      deps.sleep(BOOTSTRAP_RETRY_MS);
    }
  }
}

export function startLaunchd(
  command: readonly string[],
  paths: Paths,
  restart: boolean,
  deps: LaunchctlDeps = defaultLaunchctl,
  env: Readonly<Record<string, string>> = launchdEnv(process.env, process.execPath, {
    uv: tryRun('which', ['uv']),
  }),
): string {
  const domain = `gui/${String(deps.uid)}`;
  const target = `${domain}/${LAUNCHD_LABEL}`;
  const plist = deps.plist ?? plistPath();
  mkdirSync(dirname(plist), { recursive: true });
  const changed = writeIfChanged(plist, launchdPlist(launchdCommand(command, paths), paths, env));
  const loaded = deps.tryRun(['print', target]) !== undefined;
  if (loaded && !changed) {
    if (!restart) {
      return `already loaded (${plist} unchanged); use \`gateway restart\` to reload`;
    }
    deps.run(['kickstart', '-k', target]);
    return `launchd agent ${plist} restarted`;
  }
  if (loaded) {
    deps.tryRun(['bootout', target]);
    if (!waitUnloaded(target, deps)) {
      throw new Error(`launchd did not unload ${LAUNCHD_LABEL} within 5s`);
    }
  }
  bootstrap(domain, plist, deps);
  return `launchd agent ${plist} loaded`;
}

function serviceEnv(entry: ServiceEntry): Record<string, string> {
  return launchdEnv(process.env, process.execPath, {
    uv: tryRun('which', ['uv']),
    node: entry.stableNode,
  });
}

/**
 * Write (or refresh) the unit/plist and make sure it runs. Idempotent: a running service with an
 * unchanged unit is left alone, because every restart reloads the model and drops decisions
 * meanwhile. `restart` forces one (e.g. after rebuilding the gateway).
 */
export function startService(manager: ServiceManager, paths: Paths, restart = false): string {
  if (manager === 'pidfile')
    throw new Error('pidfile gateway starts must use the gateway ensure path');
  ensurePrivatePaths(paths);
  clearGatewayStopped(paths);
  const entry = serviceEntry();
  mkdirSync(paths.logs, { recursive: true });
  if (manager === 'systemd') {
    return startSystemd(entry, paths, restart);
  }
  if (manager === 'launchd') {
    return startLaunchd(entry.command, paths, restart, defaultLaunchctl, serviceEnv(entry));
  }
  throw new Error('pidfile gateway starts must use the gateway ensure path');
}

export interface ServiceRuntimeDeps {
  readonly systemdTryRun?: (args: readonly string[]) => string | undefined;
  readonly launchctl?: LaunchctlDeps;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
}

export function stopService(
  manager: ServiceManager,
  paths: Paths,
  deps: ServiceRuntimeDeps = {},
): string {
  ensurePrivatePaths(paths);
  markGatewayStopped(paths);
  if (manager === 'systemd') {
    (deps.systemdTryRun ?? ((args) => tryRun('systemctl', args)))(['--user', 'stop', SERVICE_NAME]);
  } else if (manager === 'launchd') {
    const launchctl = deps.launchctl ?? defaultLaunchctl;
    const target = `gui/${String(launchctl.uid)}/${LAUNCHD_LABEL}`;
    launchctl.tryRun(['bootout', target]);
    waitUnloaded(target, launchctl);
  }
  stopPidfile(paths, deps.kill);
  return 'stopped';
}

/** Remove the unit/plist (after stopping). */
export function uninstallService(manager: ServiceManager, paths: Paths): string {
  stopService(manager, paths);
  if (manager === 'systemd') {
    tryRun('systemctl', ['--user', 'disable', SERVICE_NAME]);
    rmSync(unitPath(), { force: true });
    tryRun('systemctl', ['--user', 'daemon-reload']);
    return `removed ${unitPath()}`;
  }
  if (manager === 'launchd') {
    rmSync(plistPath(), { force: true });
    return `removed ${plistPath()}`;
  }
  return 'nothing to remove';
}

export function serviceState(
  manager: ServiceManager,
  paths: Paths,
  deps: ServiceRuntimeDeps = {},
): string {
  ensurePrivatePaths(paths);
  const pidfile = readPidfile(paths);
  const pidfileState =
    pidfile === undefined ? undefined : `pidfile running (pid ${String(pidfile.pid)})`;
  if (manager === 'systemd') {
    const state =
      (deps.systemdTryRun ?? ((args) => tryRun('systemctl', args)))([
        '--user',
        'is-active',
        SERVICE_NAME,
      ]) ?? 'inactive';
    return pidfileState === undefined ? state : `${state}; ${pidfileState}`;
  }
  if (manager === 'launchd') {
    const launchctl = deps.launchctl ?? defaultLaunchctl;
    const out = launchctl.tryRun(['print', `gui/${String(launchctl.uid)}/${LAUNCHD_LABEL}`]);
    const state = out === undefined ? 'not loaded' : (/state = (\w+)/.exec(out)?.[1] ?? 'loaded');
    return pidfileState === undefined ? state : `${state}; ${pidfileState}`;
  }
  return pidfileState ?? 'not running';
}

/** Whether a service definition already exists; uses read errors instead of path prechecks. */
export function installedService(
  manager: ServiceManager,
  files: { unit?: string; plist?: string } = {},
): boolean {
  if (manager === 'pidfile') return false;
  const file = manager === 'systemd' ? (files.unit ?? unitPath()) : (files.plist ?? plistPath());
  try {
    readFileSync(file, 'utf8');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Start an existing service definition without writing or refreshing it. */
export function startInstalledService(
  manager: Exclude<ServiceManager, 'pidfile'>,
  deps: { readonly systemdStart?: () => void; readonly launchctl?: LaunchctlDeps } = {},
): void {
  if (manager === 'systemd') {
    if (deps.systemdStart !== undefined) deps.systemdStart();
    else run('systemctl', ['--user', 'start', SERVICE_NAME]);
    return;
  }
  const launchctl = deps.launchctl ?? defaultLaunchctl;
  const target = `gui/${String(launchctl.uid)}/${LAUNCHD_LABEL}`;
  if (launchctl.tryRun(['print', target]) !== undefined) {
    launchctl.run(['kickstart', target]);
  } else {
    bootstrap(`gui/${String(launchctl.uid)}`, launchctl.plist ?? plistPath(), launchctl);
  }
}

/** The arguments of a unit's `ExecStart=` line, unquoted; read-only. */
export function systemdExecArgs(unit: string): string[] {
  const line = /^ExecStart=(.*)$/m.exec(unit)?.[1]?.trim() ?? '';
  const args: string[] = [];
  for (const match of line.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)) {
    args.push(match[1] === undefined ? (match[2] ?? '') : match[1].replaceAll(/\\(.)/g, '$1'));
  }
  return args;
}

/** The first argument of a unit's `ExecStart=` line (the Node binary or bin shim). */
export function systemdExecBinary(unit: string): string | undefined {
  return systemdExecArgs(unit)[0];
}

/** The `ProgramArguments` of a launchd plist, unescaped. */
export function launchdProgramArguments(plist: string): string[] {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? '';
  return [...array.matchAll(/<string>([^<]*)<\/string>/g)].map((m) =>
    (m[1] ?? '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'),
  );
}

/** The first `ProgramArguments` entry of a launchd plist (the Node binary or bin shim). */
export function launchdExecBinary(plist: string): string | undefined {
  return launchdProgramArguments(plist)[0];
}

/**
 * The first file a service command needs that is missing: the program, then the script Node runs
 * (the first absolute argument that is not a flag). Undefined when both exist.
 */
export function missingServiceFile(
  args: readonly string[],
  exists: (file: string) => boolean,
): string | undefined {
  const [program, ...rest] = args;
  if (program === undefined) return undefined;
  if (!exists(program)) return program;
  const script = rest.find((arg) => arg.startsWith('/'));
  return script === undefined || exists(script) ? undefined : script;
}

export interface StaleService {
  /** The unit or plist. */
  readonly file: string;
  /** The program or script it runs that no longer exists. */
  readonly missing: string;
}

/** Fix for a stale unit or plist: `gateway restart` rewrites it from stable paths and reloads it. */
export const SERVICE_REWRITE_COMMAND = 'local-decider gateway restart';

/**
 * The installed unit or plist when it runs a Node binary or script that no longer exists
 * (typically after a Node upgrade or a package reinstall), else undefined. Read-only.
 */
export function staleService(
  manager: ServiceManager,
  files: {
    readonly unit?: string;
    readonly plist?: string;
    readonly read?: (file: string) => string;
    readonly exists?: (file: string) => boolean;
  } = {},
): StaleService | undefined {
  if (manager === 'pidfile') {
    return undefined;
  }
  const file = manager === 'systemd' ? (files.unit ?? unitPath()) : (files.plist ?? plistPath());
  let content: string;
  try {
    content = (files.read ?? ((f: string) => readFileSync(f, 'utf8')))(file);
  } catch {
    return undefined;
  }
  const args = (manager === 'systemd' ? systemdExecArgs : launchdProgramArguments)(content);
  const missing = missingServiceFile(args, files.exists ?? existsSync);
  return missing === undefined ? undefined : { file, missing };
}

/** A hint for `gateway status` when the installed unit or plist is stale, else undefined. */
export function staleServiceExec(
  manager: ServiceManager,
  files: Parameters<typeof staleService>[1] = {},
): string | undefined {
  const stale = staleService(manager, files);
  if (stale === undefined) return undefined;
  return `warning: the service runs ${stale.missing}, which no longer exists; run \`${SERVICE_REWRITE_COMMAND}\` to rewrite ${stale.file} from stable paths`;
}
