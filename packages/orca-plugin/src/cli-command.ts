/**
 * The command that runs the local-decider CLI, as the panel prints it. Pure: the worker finds the
 * pieces, this puts them into a command that works when pasted into a terminal. No environment
 * value or token ever appears in it.
 */

/** A command to print before each CLI command, or why there is none. */
export type CliView =
  | { readonly command: string }
  | { readonly missing: { readonly version: string } };

/** The node binary and script a local gateway reports for itself in `GET /v1/config`. */
export interface GatewayCliPaths {
  readonly node: string;
  readonly script: string;
}

/** A CLI found by the launcher's finder. */
export interface FoundCli {
  readonly path: string;
  readonly source: 'env' | 'managed' | 'path';
}

/** POSIX single quotes: the only character that needs care is the quote itself. */
export function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function isPathText(x: unknown): x is string {
  return typeof x === 'string' && x.startsWith('/') && !x.includes('\0') && !x.includes('\n');
}

/** The `cli` of a `GET /v1/config` body; null when absent or not two absolute paths. */
export function gatewayCliPaths(body: unknown): GatewayCliPaths | null {
  if (typeof body !== 'object' || body === null) return null;
  const cli = (body as { cli?: unknown }).cli;
  if (typeof cli !== 'object' || cli === null) return null;
  const { node, script } = cli as { node?: unknown; script?: unknown };
  return isPathText(node) && isPathText(script) ? { node, script } : null;
}

function foundCommand(found: FoundCli): string {
  if (found.source === 'path') return 'local-decider';
  return found.path.endsWith('.js') ? `node ${shellQuote(found.path)}` : shellQuote(found.path);
}

/**
 * The CLI command: the local gateway's own node and script first, then the CLI the launcher finds,
 * else `missing` with the pinned version to install.
 */
export function cliView(input: {
  readonly gateway: GatewayCliPaths | null;
  readonly found: FoundCli | null;
  readonly version: string;
}): CliView {
  const { gateway, found, version } = input;
  if (gateway !== null)
    return { command: `${shellQuote(gateway.node)} ${shellQuote(gateway.script)}` };
  if (found !== null) return { command: foundCommand(found) };
  return { missing: { version } };
}

/**
 * The commands that restart the gateway with `cli`; with no CLI, first install the pinned one.
 * Restarting affects every client of the gateway, so the plugin only prints these.
 */
export function restartCommands(cli: CliView): readonly string[] {
  if ('command' in cli) return [`${cli.command} gateway restart`];
  return [
    `npm install --global @ziptie-soft/local-decider@${cli.missing.version}`,
    'local-decider gateway restart',
  ];
}
