/**
 * Classify why a supervised engine stopped, from its exit and the redacted tail of its output,
 * into an `EngineFailure` with a one-line fix. Engine-specific knowledge (which flags the user
 * added, whether the managed venv is older than the pin, the device) comes in as `FailureContext`.
 */
import { redactSecrets } from '@ziptie-soft/local-decider-core';
import { homedir } from 'node:os';

export type EngineFailureKind =
  | 'outdated-engine'
  | 'unknown-option'
  | 'missing-executable'
  | 'missing-module'
  | 'device-unavailable'
  | 'model-not-found'
  | 'port-in-use'
  | 'out-of-memory'
  | 'start-timeout'
  | 'crashed';

export interface EngineFailure {
  readonly kind: EngineFailureKind;
  readonly message: string;
  readonly hint: string;
  /** The exact command that fixes it, when one does. */
  readonly command?: string;
  readonly logPath?: string;
  readonly exitCode?: number | null;
  readonly signal?: string;
  /** Restarts in the current crash loop when this failure was recorded. */
  readonly restarts: number;
  readonly flag?: string;
  readonly flagSource?: 'config' | 'gateway';
  /** Fixes the gateway can apply itself (`POST /v1/engine/fix`); see `engine-actions.ts`. */
  readonly actions?: readonly string[];
  /** The last lines of output, secrets redacted and the home directory shortened to `~`. */
  readonly tail?: string;
}

export type EngineWarningKind =
  | 'outdated-engine'
  | 'redundant-arg'
  | 'unsupported-arg'
  | 'device-mismatch';

export interface EngineWarning {
  readonly kind: EngineWarningKind;
  readonly message: string;
  readonly hint: string;
  readonly command?: string;
  /** Fixes the gateway can apply itself (`POST /v1/engine/fix`). */
  readonly actions?: readonly string[];
}

/** What the engine's spec knows that the output alone does not. */
export interface FailureContext {
  /** Engine name for messages, e.g. `strands-decider`. */
  readonly engine: string;
  /** `engine.extraArgs` from config.yaml: a rejected flag in here is the user's. */
  readonly userArgs: readonly string[];
  readonly configFile?: string;
  /** Set when the managed install is older than the version the gateway pins. */
  readonly outdated?: { readonly installed: string; readonly pinned: string };
  /** Reinstall or upgrade command for this engine. */
  readonly installCommand?: string;
  /** Downloads the configured model. */
  readonly downloadCommand?: string;
  /** Fix for a runtime too old for the configured model, when it is not `installCommand`. */
  readonly upgradeHint?: string;
  /** Fix for a device the installed runtime or the OS cannot serve. */
  readonly deviceFix?: {
    readonly hint: string;
    readonly command?: string;
    /** The action that applies it, e.g. `set-device:mps`. */
    readonly action?: string;
  };
}

export interface ExitInfo {
  readonly tail: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly logPath?: string;
  readonly restarts: number;
}

/** Kinds a restart cannot fix: the same launch fails the same way until something changes. */
const DETERMINISTIC: ReadonlySet<EngineFailureKind> = new Set([
  'outdated-engine',
  'unknown-option',
  'missing-executable',
  'missing-module',
  'device-unavailable',
  'model-not-found',
]);

export function isDeterministic(kind: EngineFailureKind): boolean {
  return DETERMINISTIC.has(kind);
}

/**
 * Kinds classified from a usage error (click's exit 2, `No such option`): the argv itself is
 * wrong, so the supervisor stops at the first one and waits for the config or install to change.
 */
export function isUsageFailure(kind: EngineFailureKind): boolean {
  return kind === 'unknown-option' || kind === 'outdated-engine';
}

const TAIL_LINES = 20;
const TAIL_CHARS = 2000;

/** The last lines of `output`, bounded, secrets redacted and `$HOME` shown as `~`. */
export function redactTail(output: string, home: string = homedir()): string {
  const lines = output.replaceAll('\r', '').split('\n');
  const kept = lines
    .filter((line) => line.trim() !== '')
    .slice(-TAIL_LINES)
    .join('\n');
  const bounded = kept.length > TAIL_CHARS ? kept.slice(-TAIL_CHARS) : kept;
  const shortened = home.length > 1 ? bounded.replaceAll(home, '~') : bounded;
  return redactSecrets(shortened).text;
}

type Classified = Pick<
  EngineFailure,
  'kind' | 'message' | 'hint' | 'command' | 'flag' | 'flagSource' | 'actions'
>;

/** `upgrade-engine` when the gateway can upgrade the outdated managed install. */
function upgradeAction(ctx: FailureContext): string[] {
  return ctx.outdated === undefined ? [] : ['upgrade-engine'];
}

function deviceActions(ctx: FailureContext): { actions?: string[] } {
  return ctx.deviceFix?.action === undefined ? {} : { actions: [ctx.deviceFix.action] };
}

function flagName(arg: string): string {
  return arg.split('=', 1)[0] ?? arg;
}

const REJECTED_FLAG = [
  /No such option:\s*(--?[\w-]+)/i,
  /unrecognized arguments?:\s*(--?[\w-]+)/i,
  /unknown option:?\s*['"]?(--?[\w-]+)/i,
];

function rejectedFlag(tail: string): string | undefined {
  for (const pattern of REJECTED_FLAG) {
    const flag = pattern.exec(tail)?.[1];
    if (flag !== undefined) return flag;
  }
  return undefined;
}

function isUsageError(exit: ExitInfo): boolean {
  return exit.exitCode === 2 && /^\s*Usage:/m.test(exit.tail);
}

function upgradeHint(ctx: FailureContext): string {
  return ctx.outdated === undefined
    ? ''
    : `; or upgrade ${ctx.engine} ${ctx.outdated.installed} -> ${ctx.outdated.pinned}: ${ctx.installCommand ?? 'reinstall it'}`;
}

function configRejected(flag: string, ctx: FailureContext): Classified {
  const where = ctx.configFile === undefined ? 'config.yaml' : ctx.configFile;
  return {
    kind: 'unknown-option',
    message: `${ctx.engine} rejected ${flag}, which engine.extraArgs in config.yaml adds`,
    hint: `remove ${flag} from engine.extraArgs in ${where}${upgradeHint(ctx)}`,
    ...(ctx.outdated === undefined || ctx.installCommand === undefined
      ? {}
      : { command: ctx.installCommand }),
    flag,
    flagSource: 'config',
    actions: [`remove-extra-arg:${flag}`, ...upgradeAction(ctx)],
  };
}

function gatewayRejected(flag: string | undefined, ctx: FailureContext): Classified {
  const what = flag === undefined ? 'its command line' : flag;
  const source = flag === undefined ? {} : { flag, flagSource: 'gateway' as const };
  const command = ctx.installCommand === undefined ? {} : { command: ctx.installCommand };
  if (ctx.outdated !== undefined) {
    return {
      kind: 'outdated-engine',
      message: `${ctx.engine} ${ctx.outdated.installed} is older than the ${ctx.outdated.pinned} this gateway pins and rejected ${what}`,
      hint: `upgrade the engine: ${ctx.installCommand ?? `reinstall ${ctx.engine}`}`,
      ...command,
      ...source,
      actions: upgradeAction(ctx),
    };
  }
  return {
    kind: 'unknown-option',
    message: `${ctx.engine} rejected ${what}${flag === undefined ? '' : ', which the gateway passes'}: the installed engine does not match this gateway`,
    hint: `reinstall the engine the gateway expects: ${ctx.installCommand ?? `update ${ctx.engine}`}`,
    ...command,
    ...source,
  };
}

function usageFailure(exit: ExitInfo, ctx: FailureContext): Classified | undefined {
  const flag = rejectedFlag(exit.tail);
  if (flag === undefined && !isUsageError(exit)) return undefined;
  if (flag !== undefined && ctx.userArgs.some((arg) => flagName(arg) === flag)) {
    return configRejected(flag, ctx);
  }
  return gatewayRejected(flag, ctx);
}

function missingModule(exit: ExitInfo, ctx: FailureContext): Classified | undefined {
  const match = /(?:ModuleNotFoundError|ImportError): (.*)/.exec(exit.tail);
  if (match === null) return undefined;
  return {
    kind: 'missing-module',
    message: `${ctx.engine} cannot import a module: ${(match[1] ?? '').slice(0, 200)}`,
    hint: `the engine install is incomplete or stale; reinstall it: ${ctx.installCommand ?? `reinstall ${ctx.engine}`}`,
    ...(ctx.installCommand === undefined ? {} : { command: ctx.installCommand }),
  };
}

const DEVICE_PATTERNS = [
  /Torch not compiled with CUDA enabled/,
  /No CUDA GPUs are available/,
  /Found no NVIDIA driver/,
  /CUDA driver version is insufficient/,
  /hipErrorNoDevice|No HIP GPUs are available/,
  /MPS backend is not available|MPS not available/i,
  /Invalid device string|Expected one of cpu, cuda/,
];

function deviceFailure(exit: ExitInfo, ctx: FailureContext): Classified | undefined {
  const line = DEVICE_PATTERNS.map((p) => p.exec(exit.tail)?.[0]).find((m) => m !== undefined);
  if (line === undefined) return undefined;
  const fix = ctx.deviceFix ?? { hint: 'set the engine device to cpu or auto' };
  return {
    kind: 'device-unavailable',
    message: `${ctx.engine} cannot use the configured device: ${line}`,
    hint: fix.hint,
    ...(fix.command === undefined ? {} : { command: fix.command }),
    ...deviceActions(ctx),
  };
}

const MODEL_PATTERNS = [
  /RepositoryNotFoundError/,
  /Repository Not Found/i,
  /LocalEntryNotFoundError/,
  /is not a local folder and is not a valid model identifier/,
  /Cannot find the requested files in the (?:disk|local) cache/,
  /does not appear to have a file named/,
];

function modelFailure(exit: ExitInfo, ctx: FailureContext): Classified | undefined {
  if (!MODEL_PATTERNS.some((p) => p.test(exit.tail))) return undefined;
  return {
    kind: 'model-not-found',
    message: `${ctx.engine} could not find the model or its weights`,
    hint: `download the model${ctx.downloadCommand === undefined ? '' : `: ${ctx.downloadCommand}`}, or check engine.model in config.yaml`,
    ...(ctx.downloadCommand === undefined ? {} : { command: ctx.downloadCommand }),
  };
}

function portFailure(exit: ExitInfo, ctx: FailureContext): Classified | undefined {
  if (!/Address already in use|EADDRINUSE|address in use/i.test(exit.tail)) return undefined;
  return {
    kind: 'port-in-use',
    message: `${ctx.engine} could not bind its port: another process took it`,
    hint: 'the gateway picks a new free port on every restart; if this repeats, look for a stray engine process',
  };
}

function memoryFailure(exit: ExitInfo, ctx: FailureContext): Classified | undefined {
  const oom =
    /out of memory|OutOfMemoryError|MemoryError|Cannot allocate memory/i.test(exit.tail) ||
    exit.exitCode === 137 ||
    (exit.signal === 'SIGKILL' && /Killed/.test(exit.tail));
  if (!oom) return undefined;
  return {
    kind: 'out-of-memory',
    message: `${ctx.engine} ran out of memory`,
    hint: 'pick a smaller model (local-decider engine list), lower engine.maxBatch, or free memory',
  };
}

function exitLabel(exit: ExitInfo): string {
  return exit.signal ?? `code ${String(exit.exitCode)}`;
}

function crashed(exit: ExitInfo, ctx: FailureContext): Classified {
  const last = exit.tail.split('\n').at(-1)?.trim() ?? '';
  return {
    kind: 'crashed',
    message: `${ctx.engine} exited (${exitLabel(exit)})${last === '' ? '' : `: ${last.slice(0, 200)}`}`,
    hint: `see ${exit.logPath ?? 'the engine log'}`,
  };
}

const CLASSIFIERS = [
  usageFailure,
  missingModule,
  deviceFailure,
  modelFailure,
  portFailure,
  memoryFailure,
] as const;

/** The failure an engine exit stands for; always returns one (`crashed` when nothing matches). */
export function classifyExit(exit: ExitInfo, ctx: FailureContext): EngineFailure {
  const classified =
    CLASSIFIERS.map((classify) => classify(exit, ctx)).find((c) => c !== undefined) ??
    crashed(exit, ctx);
  return {
    ...classified,
    exitCode: exit.exitCode,
    ...(exit.signal === null ? {} : { signal: exit.signal }),
    ...(exit.logPath === undefined ? {} : { logPath: exit.logPath }),
    restarts: exit.restarts,
    ...(exit.tail === '' ? {} : { tail: exit.tail }),
  };
}

/**
 * A launch that never got going: no executable, a runtime too old for the model, a refused spawn,
 * or no health in time.
 */
export function launchFailure(
  kind:
    | 'missing-executable'
    | 'outdated-engine'
    | 'device-unavailable'
    | 'start-timeout'
    | 'crashed',
  message: string,
  ctx: FailureContext,
  restarts: number,
  logPath?: string,
): EngineFailure {
  const command = kind === 'missing-executable' ? ctx.installCommand : undefined;
  const hints: Record<typeof kind, string> = {
    'missing-executable': `install the engine: ${ctx.installCommand ?? `install ${ctx.engine}`}`,
    'outdated-engine':
      ctx.upgradeHint ?? `upgrade the engine: ${ctx.installCommand ?? `upgrade ${ctx.engine}`}`,
    'device-unavailable': ctx.deviceFix?.hint ?? 'set the engine device to auto',
    'start-timeout': `the engine did not answer its health check in time; raise engine.startTimeoutSeconds or see ${logPath ?? 'the engine log'}`,
    'crashed': `see ${logPath ?? 'the engine log'}`,
  };
  const fixCommand = kind === 'device-unavailable' ? ctx.deviceFix?.command : command;
  return {
    kind,
    message,
    hint: hints[kind],
    ...(fixCommand === undefined ? {} : { command: fixCommand }),
    ...(kind === 'device-unavailable' ? deviceActions(ctx) : {}),
    ...(logPath === undefined ? {} : { logPath }),
    restarts,
  };
}

/** The generic context for an engine whose spec adds nothing. */
export function plainContext(engine: string): FailureContext {
  return { engine, userArgs: [] };
}
