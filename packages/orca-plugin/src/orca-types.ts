/**
 * The parts of Orca's worker API (`orca/worker`) this plugin uses, written out as structural types
 * so the package typechecks without the generated `.orca/types` (which `orca plugin types` writes
 * and git ignores). Orca passes the real object to `activate(orca)`.
 */

export interface Disposable {
  dispose(): void;
}

/** `agent.tool.before`: an agent in an Orca terminal is about to run a tool. */
export interface ToolBeforeEvent {
  readonly agent: string;
  readonly workspaceId: string | null;
  readonly terminalId?: string;
  readonly tool: string;
  readonly input: unknown;
  readonly callId?: string;
}

/** Returning nothing passes the call on unchanged; `{ deny }` refuses it. */
export type ToolBeforeResult = { readonly deny: string } | undefined;

/** `agent.launch.before`: Orca is about to start an agent CLI in a terminal. */
export interface LaunchBeforeEvent {
  readonly agent: string;
  readonly workspaceId: string | null;
  readonly workspaceKind: 'worktree' | 'folder' | null;
  readonly terminalId?: string;
  readonly command: string;
  readonly env: Readonly<Record<string, string>>;
}

/** What `next(event)` returns: returning it launches with the (changed) event. */
export interface HookContinue {
  readonly __hookContinue: true;
}

export type LaunchBeforeResult = HookContinue | { readonly deny: string } | undefined;

/** `terminal.send`: Orca, its CLI or a plugin is about to type text into a terminal. */
export interface TerminalSendEvent {
  readonly terminalId: string;
  readonly text: string;
  readonly enter: boolean;
  readonly inputKind: 'driving' | 'orchestration' | 'launch';
}

/** `agent.status.changed`: an agent's status changed; `terminalId` names its terminal, if any. */
export interface AgentStatusEvent {
  readonly workspaceId?: string | null;
  /** Host API 1.7+: the id `workspace.list` gives, which `agents.list` takes. */
  readonly workspaceListId?: string;
  readonly paneKey?: string;
  readonly terminalId?: string;
  readonly title?: string;
  readonly state?: 'working' | 'blocked' | 'waiting' | 'done';
  readonly receivedAt?: number;
  /** `outcome` says why the main agent stopped; a person's stop is `cancellation` or the like. */
  readonly mainAgent?: { readonly state?: string; readonly outcome?: string };
  readonly sessionId?: string;
}

export interface OrcaWorker {
  readonly hooks: {
    on(
      hook: 'agent.tool.before',
      handler: (event: ToolBeforeEvent) => ToolBeforeResult | Promise<ToolBeforeResult>,
    ): Disposable;
    on(
      hook: 'agent.launch.before',
      handler: (
        event: LaunchBeforeEvent,
        next: (event?: LaunchBeforeEvent) => HookContinue,
      ) => LaunchBeforeResult | Promise<LaunchBeforeResult>,
    ): Disposable;
    on(
      hook: 'terminal.send',
      handler: (
        event: TerminalSendEvent,
      ) => { readonly deny: string } | undefined | Promise<{ readonly deny: string } | undefined>,
    ): Disposable;
  };
  /** Absent in a host without worker events (and in the test fakes that do not need them). */
  readonly events?: {
    on(event: 'agent.status.changed', handler: (event: AgentStatusEvent) => void): Disposable;
  };
  readonly commands: {
    register(commandId: string, handler: (args: unknown) => unknown): Disposable;
  };
  readonly settings: {
    get(): Promise<Record<string, unknown>>;
    onDidChange(listener: (change: { readonly key?: string }) => void): Disposable;
  };
  readonly host: {
    call(method: string, params?: unknown): Promise<unknown>;
  };
  /** Absent in a host without panels (and in the test fakes that do not need them). */
  readonly panels?: {
    handle(
      name: string,
      handler: (input: unknown, context: { readonly signal: AbortSignal }) => unknown,
    ): Disposable;
    post(event: string, payload?: unknown): void;
  };
  log(message: string): void;
}
