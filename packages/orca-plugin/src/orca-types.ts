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

export interface OrcaWorker {
  readonly hooks: {
    on(
      hook: 'agent.tool.before',
      handler: (event: ToolBeforeEvent) => ToolBeforeResult | Promise<ToolBeforeResult>,
    ): Disposable;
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
